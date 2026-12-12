'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { lstat, readFile, realpath, writeFile } = require('node:fs/promises');
const { basename, dirname, join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// The original run and Work are supplied by the operator, never embedded in tracked code.
const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const wireId = value => typeof value === 'string' && /^[!-~]{1,256}$/.test(value);
const followup = '那明天呢';

async function fileBytes(file, optional = false) {
    let info;
    try { info = await lstat(file); }
    catch (error) {
        if (optional && error.code === 'ENOENT') return null;
        throw error;
    }
    assert.ok(info.isFile() && await realpath(file) === file);
    return readFile(file);
}

async function sourceFiles(paths) {
    return Promise.all(paths.map((path, index) => fileBytes(path, index % 2 === 1)));
}

async function snapshotFirstTurn(fixture, target, requireClaim) {
    const { root, run, ledger, filename, jso, heldLedger, heldJso } = fixture;
    const runs = dirname(run);
    const source = join(runs, target.run);
    assert.ok(/^coffer-reply-[A-Za-z0-9]+$/.test(basename(source)) && dirname(source) === runs &&
        await realpath(source) === source);
    if (requireClaim) assert.equal(JSON.parse(await fileBytes(join(root, 'jso-agent-live.json'))).run, source);
    const sourceLedger = join(source, 'core/core.sqlite');
    const sourceJso = join(source, jso.database);
    const paths = [sourceLedger, sourceLedger + '-wal', sourceJso, sourceJso + '-wal',
        heldLedger, heldLedger + '-wal', heldJso, heldJso + '-wal'];
    const before = await sourceFiles(paths);
    const [coreBytes, coreWal, jsoBytes, jsoWal, seedBytes, seedWal, heldJsoBytes, heldJsoWal] = before;
    assert.ok(!seedWal?.length && !heldJsoWal?.length && !jsoWal?.length && jsoBytes.equals(heldJsoBytes));
    // The stopped source is read as files only. SQLite rebuilds the WAL index on the private copy.
    await writeFile(ledger, coreBytes, { flag: 'wx' });
    if (coreWal?.length) await writeFile(ledger + '-wal', coreWal, { flag: 'wx' });
    await writeFile(filename, jsoBytes, { flag: 'wx' });
    const seedCopy = join(run, 'held-seed.sqlite');
    await writeFile(seedCopy, seedBytes, { flag: 'wx' });
    assert.deepEqual(await sourceFiles(paths), before, 'Stopped source changed during snapshot');

    using db = new DatabaseSync(ledger);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    using held = new DatabaseSync(seedCopy, { readOnly: true });
    return verifyFirstTurn(db, held, fixture, target.workId);
}

function verifyFirstTurn(db, held, { core, jso }, workId) {
    const metadata = (database, key) => database.prepare('SELECT value FROM core_metadata WHERE key=?').get(key)?.value;
    for (const database of [held, db]) {
        assert.equal(metadata(database, 'storage_id'), core.storageId);
        assert.equal(metadata(database, 'local_workspace'), core.workspace);
        assert.equal(metadata(database, 'authority'), 'local');
    }
    const works = db.prepare('SELECT * FROM works').all();
    assert.equal(works.length, 1);
    const [work] = works;
    assert.equal(work.id, workId);
    assert.equal(work.status, 'completed');
    assert.equal(work.pending_final_json, null);
    assert.equal(work.error_code, null);
    assert.match(work.request_id, /^dt_[a-f0-9]{64}$/);
    const source = JSON.parse(work.external_source_json);
    assert.equal(source.kind, 'jso-dingtalk');
    assert.match(source.fingerprint, /^[a-f0-9]{64}$/);
    const delivery = JSON.parse(work.external_delivery_json);
    assert.ok(delivery?.state === 'accepted' && wireId(delivery.receiptId));
    const firstReceipt = { ...receipt(db, work), replyMessageId: work.reply_message_id };
    assert.equal(firstReceipt.committed, true);

    const topics = db.prepare('SELECT * FROM core_topics ORDER BY id').all();
    const heldTopics = held.prepare('SELECT * FROM core_topics').all();
    assert.equal(topics.length, 2);
    assert.deepEqual(heldTopics, topics.filter(row => row.id === core.seed));
    assert.equal(heldTopics.length, 1);
    const [seed] = heldTopics;
    const topic = topics.find(row => row.id !== core.seed);
    assert.ok([seed, topic].every(row => row.owner_type === 'agent' && row.owner_id === core.owner && row.deleted === 0));
    assert.equal(seed.origin_source, 'personal');
    assert.match(work.principal, /^jso-dingtalk:[a-f0-9]{64}$/);
    assert.equal(topic.origin_source, work.principal);
    assert.equal(topic.native_topic, 'ding_' + work.principal.split(':')[1]);
    assert.equal(topic.id, 'local_' + hash(['agent', core.owner, topic.native_topic]));
    assert.equal(work.conversation_id, topic.id);
    const conversations = db.prepare('SELECT * FROM conversations').all();
    assert.equal(conversations.length, 1);
    assert.deepEqual({ ...conversations[0] }, { id: topic.id, workspace: core.workspace, owner_id: core.owner });
    assert.equal(db.prepare('SELECT count(*) AS n FROM work_invocations').get().n, 0);

    const history = db.prepare('SELECT * FROM messages ORDER BY ordinal').all();
    assert.deepEqual(history.map(row => [row.id, row.role, row.conversation_id, row.deleted, row.rev, row.attachments_json]), [
        [work.user_message_id, 'user', topic.id, 0, 1, '[]'],
        [work.reply_message_id, 'assistant', topic.id, 0, 1, '[]']
    ]);
    assert.equal(history[0].source_work_id, null);
    assert.equal(history[0].created_seq, work.admitted_seq);
    assert.ok(history[1].created_seq > work.admitted_seq && history[1].content.trim());
    const question = `按隔离演练日期 ${jso.scheduledDate} 算作今天，今天有什么安排？【JSO回包-`;
    assert.ok(history[0].content.startsWith(question) && /^[a-f0-9]{10}】$/.test(history[0].content.slice(question.length)));
    const owners = db.prepare('SELECT * FROM core_owners').all();
    assert.equal(owners.length, 1);
    assert.ok(owners[0].owner_type === 'agent' && owners[0].id === core.owner && owners[0].deleted === 0);
    const model = JSON.parse(work.frozen_config_json).model;
    assert.ok(wireId(model) && model !== 'synthetic');
    for (const config of [JSON.parse(owners[0].configuration), JSON.parse(topic.configuration).config, JSON.parse(work.frozen_config_json)]) {
        assert.deepEqual([config.model, config.agentAlias, config.promptPolicy], [model, 'JSOBoard', 'native-alias-snapshot']);
    }
    return { work, history, model, receipt: firstReceipt };
}

function requestId(config, messageId) {
    return 'dt_' + hash(['jso-dingtalk', config.app.VCP_JSO_DINGTALK_CORP_ID, config.app.VCP_JSO_DINGTALK_ROBOT_CODE, messageId]);
}

function receipt(db, work) {
    return { workId: work.id, work: work.status,
        committed: !!db.prepare("SELECT 1 FROM messages WHERE id=? AND source_work_id=? AND role='assistant' AND deleted=0")
            .get(work.reply_message_id, work.id),
        delivery: JSON.parse(work.external_delivery_json ?? 'null')?.state ?? 'missing' };
}

module.exports = { followup, snapshotFirstTurn, requestId, receipt };
