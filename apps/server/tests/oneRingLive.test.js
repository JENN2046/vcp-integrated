'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const execution = require('../modules/requestExecutionContext');

test('Core Live records only admitted text and final replies across topics, including on cold start', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ring-live-'));
    const old = process.env.ONERING_NATIVE_STATE_DIR;
    process.env.ONERING_NATIVE_STATE_DIR = root;
    const ring = require('../Plugin/OneRing/OneRing');
    const db = require('../Plugin/OneRing/OneRingDB');
    t.after(() => {
        ring.shutdown();
        if (old == null) delete process.env.ONERING_NATIVE_STATE_DIR;
        else process.env.ONERING_NATIVE_STATE_DIR = old;
        fs.rmSync(root, { force: true, recursive: true });
    });
    const agent = 'Nova';
    const prompt = '[[OneRing::Nova::VCPChat::Live]]\n[[OneRingMemo::Nova]]';
    const turn = (id, text, history, reply, patch = '') => execution.runCoreTurn({
        privateOwnerTurn: true, workId: id, agentAlias: agent, agentPrompt: prompt
    }, async () => {
        execution.bindCurrentOwnerInput('unrelated', 'other input');
        assert.equal(execution.currentOwnerInput(), null);
        execution.bindCurrentOwnerInput(id, text);
        const messages = [{ role: 'system', content: prompt }, ...history];
        const packet = require('../Plugin/NativeSync/mobile/nativePacket').nativePacket(messages.map((m, i) =>
            i ? { ...m, __vcpchatTimestampMeta: { messageId: id+i, timestamp: Date.now() + (id === 'A' ? -5000 : 1000) + i } } : m
        ), null, id, {});
        const result = await ring.processMessages(packet.messages, {
            vcpchatExtensions: packet.vcpchatExtensions,
            ONERING_ALLOW_CONTEXT_PATCH: patch, ONERING_RECORD_ONLY: 'false', ONERING_USER_NAME: 'Tester'
        });
        await new Promise(resolve => setImmediate(resolve));
        const meta = ring.extractMetaFromMessages(result);
        assert.ok(meta.turnId);
        await ring.recordAIResponseWithMeta(meta, reply, { completed: true });
        return JSON.stringify(result);
    });
    const oldPair = [{role:'user', content:'PREVIOUS question'}, {role:'assistant', content:'PREVIOUS answer'}];
    const first = await turn('A', 'fresh apple', [...oldPair, {role:'user',content:'fresh apple + INJECTED'}], 'bright orchard');
    assert.match(first, /PREVIOUS/);
    assert.equal(first.split("fresh apple").length, 2);
    assert.equal(db.getRecentMessages(agent, 10).length, 2);
    const second = await turn('B', 'next turn', [{role:'user',content:'next turn'}], 'done');
    assert.match(second, /fresh apple/);
    assert.match(second, /bright orchard/);
    assert.doesNotMatch(second, /PREVIOUS|INJECTED/);
    await turn('redo', null, oldPair, 'new answer');
    const conn = db.getDb(agent);
    assert.equal(conn.prepare("SELECT count(*) n FROM messages WHERE role='user'").get().n, 2);
    assert.equal(conn.prepare("SELECT count(*) n FROM postTurns WHERE status='pending'").get().n, 0);
    const off = await turn('off', 'new only', [{role:'user',content:'new only'}], 'ok', false);
    assert.doesNotMatch(off, /fresh apple|bright orchard/);
    for (const {name} of conn.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
        assert.doesNotMatch(JSON.stringify(conn.prepare('SELECT * FROM "' + name + '"').all()), /PREVIOUS|INJECTED/);
    }
});
