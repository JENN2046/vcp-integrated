'use strict';

const { mkdirSync } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const Database = require('better-sqlite3');
const { pluginDir } = require('../../modules/pluginData');

function openCache() {
    const dir = pluginDir('ImageProcessor');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new Database(path.join(dir, 'multimodal_cache.sqlite'));
    try {
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = NORMAL');
        db.exec(`
            CREATE TABLE IF NOT EXISTS multimodal_cache (
                hash TEXT PRIMARY KEY,
                base64 TEXT NOT NULL,
                description TEXT,
                mime_type TEXT,
                timestamp TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_cache_description ON multimodal_cache(description);
        `);
        // Opening an existing database may silently fall back to read-only.
        db.transaction(() => {
            const key = randomUUID();
            db.prepare('INSERT INTO multimodal_cache(hash, base64) VALUES (?, ?)').run(key, '');
            if (!db.prepare('SELECT hash FROM multimodal_cache WHERE hash = ?').get(key)) {
                throw Error('Cache readback failed');
            }
            db.prepare('DELETE FROM multimodal_cache WHERE hash = ?').run(key);
        })();
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

module.exports = { openCache };
