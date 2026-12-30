'use strict';
// OneRingDB.js — SQLite 操作层
// 表结构：messages(id, agentName, role, senderName, frontendSource, content, timestamp, postContextHash)

const path = require('path');
const nativeStatePath = require('./nativeState');
let Database;
try { Database = require('better-sqlite3'); } catch (e) {console.error('[OneRingDB] better-sqlite3 not available:', e.message);
}

const dbCache = new Map(); // database path -> db instance

function agentPath(agentName, projectBasePath) {
    if (typeof agentName !== 'string' || !agentName.trim() || agentName === '.' || agentName === '..' ||
        /[<>:"/\\|?*\x00-\x1f]/.test(agentName)) throw Error('Invalid OneRing agent name');
    return path.join(nativeStatePath(projectBasePath, 'data'), `${agentName}.db`);
}

function getDb(agentName, projectBasePath) {
    const file = agentPath(agentName, projectBasePath);
    const dir = path.dirname(file);
    if (dbCache.has(file)) return dbCache.get(file);
    if (!Database) throw new Error('better-sqlite3 unavailable');

    const fs = require('fs');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agentName TEXT NOT NULL,
        role TEXT NOT NULL,
        senderName TEXT,
        frontendSource TEXT,
        content TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        postContextHash TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_ts ON messages(agentName, timestamp);

    CREATE TABLE IF NOT EXISTS postTurns (
        turnId TEXT PRIMARY KEY,
        agentName TEXT NOT NULL,
        frontendSource TEXT NOT NULL,
        requestHash TEXT NOT NULL,
        requestBlockCount INTEGER NOT NULL,
        requestTotalBlockCount INTEGER,
        status TEXT NOT NULL,
        responseMessageId INTEGER,
        responseContentHash TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        completedAt TEXT,
        abortedAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_post_turns_agent_frontend_updated
        ON postTurns(agentName, frontendSource, updatedAt);
    CREATE INDEX IF NOT EXISTS idx_post_turns_request_hash
        ON postTurns(agentName, frontendSource, requestHash);`);

    const postTurnColumns = db.prepare('PRAGMA table_info(postTurns)').all().map(column => column.name);
    if (!postTurnColumns.includes('requestTotalBlockCount')) {
        db.prepare('ALTER TABLE postTurns ADD COLUMN requestTotalBlockCount INTEGER').run();
    }
    dbCache.set(file, db);
    return db;
}

/**
 * 修剪指定 agent 的旧消息，仅保留最近 maxRecords 条。
 * maxRecords <= 0 表示不限制。
 */
function pruneAgentMessages(agentName, maxRecords = 100, projectBasePath) {
    const limit = parseInt(maxRecords, 10);
    if (!Number.isFinite(limit) || limit <= 0) return;

    const db = getDb(agentName, projectBasePath);
    db.prepare(
        `DELETE FROM messages
         WHERE agentName=?
           AND id NOT IN (
               SELECT id FROM messages
               WHERE agentName=?
               ORDER BY timestamp DESC, id DESC
               LIMIT ?
           )`
    ).run(agentName, agentName, limit);
}

/**
 * 插入一条消息记录。
 * 默认每个 agent 最多保留 100 条消息，避免 SQLite 无限增长。
 */
function insertMessage(agentName, { role, senderName, frontendSource, content, timestamp, postContextHash, maxRecords = 100 }, projectBasePath) {
    const db = getDb(agentName, projectBasePath);
    const insert = () => {
        const result = db.prepare(
            'INSERT INTO messages (agentName, role, senderName, frontendSource, content, timestamp, postContextHash) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(agentName, role, senderName || null, frontendSource || null, content, timestamp, postContextHash || null);
        pruneAgentMessages(agentName, maxRecords, projectBasePath);
        return result;
    };
    if (!/^core:[a-f0-9]{64}$/.test(postContextHash)) return insert();
    // Replays reference the existing event without changing its original time.
    // No unique-index migration or reconciliation of ambiguous historical rows.
    return db.transaction(() => {
        const prior = db.prepare('SELECT id FROM messages WHERE agentName=? AND role=? AND postContextHash=? ORDER BY id LIMIT 1')
            .get(agentName, role, postContextHash);
        return prior ? {changes:0,lastInsertRowid:prior.id} : insert();
    }).immediate();
}

/**
 * 更新一条已有消息的 content（用于 retry/编辑场景）
 */
function updateMessageContent(id, content) {
    // db 实例由调用方传入，避免重复查 agentName
    // 实际调用时通过 getDb(agentName) 拿到 db 再操作
    throw new Error('Use updateMessageById(agentName, id, content, projectBasePath)');
}

function updateMessageById(agentName, id, content, projectBasePath, postContextHash = null) {
    const db = getDb(agentName, projectBasePath);
    if (!postContextHash) return db.prepare(`UPDATE messages SET content=? WHERE agentName=? AND id=?`).run(content, agentName, id);
    return db.prepare(`UPDATE messages SET content=?, postContextHash=? WHERE agentName=? AND id=?`).run(content, postContextHash, agentName, id);
}

function updateMessageTimestampById(agentName, id, timestamp, projectBasePath) {
    const db = getDb(agentName, projectBasePath);
    return db.prepare(`UPDATE messages SET timestamp=? WHERE agentName=? AND id=?`).run(timestamp, agentName, id);
}

function insertPostTurn(agentName, { turnId, frontendSource, requestHash, requestBlockCount, requestTotalBlockCount = null, status = 'pending', responseMessageId = null, responseContentHash = null, createdAt, updatedAt }, projectBasePath) {
    const db = getDb(agentName, projectBasePath);
    db.prepare(
        `INSERT INTO postTurns
         (turnId, agentName, frontendSource, requestHash, requestBlockCount, requestTotalBlockCount, status, responseMessageId, responseContentHash, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(turnId) DO UPDATE SET
             requestHash=excluded.requestHash,
             requestBlockCount=excluded.requestBlockCount,
             requestTotalBlockCount=excluded.requestTotalBlockCount,
             status=excluded.status,
             responseMessageId=COALESCE(excluded.responseMessageId, postTurns.responseMessageId),
             responseContentHash=COALESCE(excluded.responseContentHash, postTurns.responseContentHash),
             updatedAt=excluded.updatedAt`
    ).run(
        turnId,
        agentName,
        frontendSource,
        requestHash,
        requestBlockCount,
        requestTotalBlockCount,
        status,
        responseMessageId,
        responseContentHash,
        createdAt,
        updatedAt
    );
}

function getPostTurn(agentName, turnId, projectBasePath) {
    const db = getDb(agentName, projectBasePath);
    return db.prepare(
        `SELECT * FROM postTurns WHERE agentName=? AND turnId=? LIMIT 1`
    ).get(agentName, turnId);
}

function getRecentCompletedPostTurn(agentName, frontendSource, limit = 20, projectBasePath) {
    const db = getDb(agentName, projectBasePath);
    return db.prepare(
        `SELECT * FROM postTurns
         WHERE agentName=? AND frontendSource=? AND status='completed' AND responseMessageId IS NOT NULL
         ORDER BY updatedAt DESC
         LIMIT ?`
    ).all(agentName, frontendSource, limit);
}

function completePostTurn(agentName, turnId, responseMessageId, responseContentHash, completedAt, projectBasePath) {
    const db = getDb(agentName, projectBasePath);
    return db.prepare(
        `UPDATE postTurns
         SET status='completed', responseMessageId=?, responseContentHash=?, completedAt=?, updatedAt=?
         WHERE agentName=? AND turnId=?`
    ).run(responseMessageId, responseContentHash || null, completedAt, completedAt, agentName, turnId);
}

function markPostTurnAborted(agentName, turnId, abortedAt, projectBasePath) {
    const db = getDb(agentName, projectBasePath);
    db.prepare(
        `UPDATE postTurns
         SET status='aborted', abortedAt=?, updatedAt=?
         WHERE agentName=? AND turnId=? AND status='pending'`
    ).run(abortedAt, abortedAt, agentName, turnId);
}

/**
 * 查询指定 agent 的最近 N 条消息（按时间戳升序）
 */
function getRecentMessages(agentName, limit, projectBasePath, { readOnly = false } = {}) {
    // A wake must not create a new agent database, migrate it or start a post turn.
    const file = agentPath(agentName, projectBasePath);
    if (readOnly && !require('node:fs').lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
    const db = readOnly ? new Database(file, { readonly: true, fileMustExist: true }) : getDb(agentName, projectBasePath);
    try {
        return db.prepare(
            `SELECT * FROM (SELECT * FROM messages WHERE agentName=? ORDER BY timestamp DESC, id DESC LIMIT ?)
             ORDER BY timestamp ASC, id ASC`
        ).all(agentName, limit);
    } finally {
        if (readOnly) db.close();
    }
}

/**
 * 查询指定 agent、指定前端来源的最近 N 条消息
 */
function getRecentMessagesByFrontend(agentName, frontendSource, limit, projectBasePath) {
    const db = getDb(agentName, projectBasePath);
    return db.prepare(
        `SELECT * FROM (SELECT * FROM messages WHERE agentName=? AND frontendSource=? ORDER BY timestamp DESC LIMIT ?)
         ORDER BY timestamp ASC`
    ).all(agentName, frontendSource, limit);
}

/**
 * 查询两个时间戳之间其他前端来源的消息（用于跨端补充）
 */
function getMessagesBetweenTimestamps(agentName, tsStart, tsEnd, excludeFrontend, projectBasePath) {
    const db = getDb(agentName, projectBasePath);
    return db.prepare(
        `SELECT * FROM messages WHERE agentName=? AND timestamp > ? AND timestamp < ?
         AND (frontendSource != ? OR frontendSource IS NULL)
         ORDER BY timestamp ASC`
    ).all(agentName, tsStart, tsEnd, excludeFrontend);
}

/**
 * 关闭所有 db 连接（shutdown 时调用）
 */
function closeAll() {
    for (const db of dbCache.values()) {
        try { db.close(); } catch (e) { /* ignore */ }
    }
    dbCache.clear();
}

module.exports = {
    getDb,
    insertMessage,
    updateMessageById,
    updateMessageTimestampById,
    insertPostTurn,
    getPostTurn,
    getRecentCompletedPostTurn,
    completePostTurn,
    markPostTurnAborted,
    getRecentMessages,
    getRecentMessagesByFrontend,
    getMessagesBetweenTimestamps,
    pruneAgentMessages,
    closeAll
};