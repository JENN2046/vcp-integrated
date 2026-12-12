'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { copyFile, mkdir, rm, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { BOX, host, localProvider } = require('./coreSingleHarness.cjs');

async function exerciseSeededHost(t, { root, plannerUrl, planner, resourceId, clock, expectedFacts, listen, request }) {
    const provider = await localProvider(t);
    const exercise = join(root, 'exercise');
    await mkdir(exercise);
    process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = join(exercise, 'tool-records.json');
    process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = join(exercise, 'tool-records.sqlite');
    await writeFile(process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH, '{"enabled":false}\n');
    const { chat, pluginManager } = host(provider);
    const records = require(BOX + '/modules/toolCallRecordStore');
    const agentManager = require(BOX + '/modules/agentManager');
    agentManager.setAgentDir(resolve(__dirname, '../../../docs/examples'));
    agentManager.agentMap.set('JSOBoard', 'JSOBoardDingTalk.txt');

    const { localTopicKey } = require(BOX + '/core/localWorkspace');
    const { startServerCoreHost } = require(BOX + '/core/host');
    const express = require(require.resolve('express', { paths: [BOX] }));
    const workspace = 'personal', owner = 'jso-coffer-synthetic', topicId = 'seed', model = 'synthetic';
    const seed = localTopicKey('agent', owner, topicId);
    const member = { senderStaffId: 'synthetic-staff', senderId: 'synthetic-sender', conversationId: 'synthetic-private' };
    const corp = 'synthetic-corp', robot = 'synthetic-robot', bot = 'synthetic-bot';
    const coreDir = join(root, 'core');
    const serverKey = randomBytes(32).toString('hex');
    const env = { VCP_CORE_MODE: 'local', VCP_CORE_DATA_DIR: coreDir, VCP_CORE_WORKSPACE: workspace,
        VCP_JSO_DINGTALK_OWNER: owner, VCP_JSO_DINGTALK_SEED: seed, VCP_JSO_DINGTALK_CORP_ID: corp,
        VCP_JSO_DINGTALK_ROBOT_CODE: robot, VCP_JSO_DINGTALK_CHATBOT_USER_ID: bot,
        VCP_JSO_DINGTALK_CLIENT_ID: 'synthetic-app', VCP_JSO_DINGTALK_CLIENT_SECRET: 'synthetic-placeholder',
        VCP_JSO_DINGTALK_PLANNER_URL: plannerUrl,
        VCP_JSO_DINGTALK_MEMBERS: JSON.stringify([{ ...member, resourceId, plannerToken: planner }]) };

    const topic = '/v1.0/im/bot/messages/get';
    const acks = [], outbound = [];
    let core, listener, client;
    class FakeStream {
        constructor() { assert.equal(client, undefined); client = this; }
        registerCallbackListener(key, receive) { assert.equal(key, topic); this.receive = receive; }
        async connect() { this.connected = true; }
        disconnect() { this.connected = false; }
        socketCallBackResponse(id, result) {
            using reader = new DatabaseSync(join(exercise, 'core.sqlite'), { readOnly: true });
            const rows = reader.prepare('SELECT request_id FROM works').all();
            assert.equal(rows.length, 1);
            assert.match(rows[0].request_id, /^dt_/);
            assert.deepEqual(result, { success: true });
            if (!acks.length) assert.equal(outbound.length, 0);
            acks.push(id);
        }
    }
    const reply = 'Synthetic availability confirmed for ' + resourceId;
    const deps = {
        clock,
        sdk: { DWClient: FakeStream, TOPIC_ROBOT: topic },
        async streamFetch(url, options) {
            options.signal.throwIfAborted();
            assert.equal(options.method, 'POST');
            assert.equal(options.redirect, 'error');
            outbound.push(url);
            if (url === 'https://api.dingtalk.com/v1.0/oauth2/accessToken') {
                return Response.json({ accessToken: 'synthetic-access' });
            }
            assert.equal(url, 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend');
            assert.equal(options.headers['x-acs-dingtalk-access-token'], 'synthetic-access');
            assert.deepEqual(JSON.parse(options.body), { robotCode: robot, userIds: [member.senderStaffId],
                msgKey: 'sampleText', msgParam: JSON.stringify({ content: reply }) });
            return Response.json({ processQueryKey: 'synthetic-acceptance' });
        }
    };
    const frame = (id, patch) => ({ type: 'CALLBACK', headers: { messageId: id, topic },
        data: JSON.stringify({ conversationType: '1', msgtype: 'text', senderCorpId: corp, chatbotCorpId: corp,
            robotCode: robot, chatbotUserId: bot, ...member, msgId: 'synthetic-coffer-request',
            text: { content: 'What is scheduled on the test board?' }, ...patch }) });
    provider.setReply((_body, res) => res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }]
    })));

    try {
        const options = { chat, listenHost: '127.0.0.1', serverKey };
        core = await startServerCoreHost({ ...options, app: express(), env }, deps);
        assert.equal(core.jsoDingTalk, undefined);
        assert.equal(client, undefined);
        const { storageId } = core.store;
        const config = { name: 'Synthetic JSO Board', model, systemPrompt: '{{agent:JSOBoard}}' };
        await core.local.defineAgent(owner, { version: 0, config }, () => {});
        await core.local.define(seed, { ownerId: owner, ownerType: 'agent', topicId, name: 'Empty Coffer seed', config });
        assert.deepEqual(core.local.allTopicRows().map(row => row.id), [seed]);
        for (const table of ['messages', 'works']) {
            assert.equal(core.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
        }
        await core.close();
        core = null;
        await copyFile(join(coreDir, 'core.sqlite'), join(exercise, 'core.sqlite'));

        const app = express();
        core = await startServerCoreHost({ ...options, app, env: {
            ...env, VCP_CORE_DATA_DIR: exercise, VCP_JSO_DINGTALK_ENABLED: '1'
        } }, deps);
        listener = await listen(app);
        const identity = listener.origin + '/api/core/' + workspace + '/identity';
        assert.equal((await request(identity, 'synthetic-wrong-key')).status, 403);
        assert.deepEqual(await request(identity, serverKey), { status: 200, body: { workspace, storageId } });
        for (const patch of [{ senderStaffId: 'wrong' }, { senderId: 'wrong' }, { conversationId: 'wrong' }, { conversationType: '2' }]) {
            assert.deepEqual(await client.receive(frame('ignored', patch)), { state: 'ignored' });
        }
        assert.equal(core.store.db.prepare('SELECT count(*) AS n FROM works').get().n, 0);
        assert.deepEqual([acks.length, outbound.length, provider.calls.length], [0, 0, 0]);

        const { state, workId } = await client.receive(frame('first'));
        assert.equal(state, 'accepted');
        assert.deepEqual(await client.receive(frame('redelivery')), { state, workId });
        assert.deepEqual(acks, ['first', 'redelivery']);
        assert.equal(outbound.length, 2);
        assert.equal(provider.calls.length, 1);
        assert.deepEqual(JSON.parse(provider.calls[0].messages.at(-2).content), { latestAuthorizedJsoFacts: expectedFacts });
        const work = core.store.work(workId);
        assert.equal(work.status, 'completed');
        assert.deepEqual(JSON.parse(work.external_delivery_json), { state: 'accepted', receiptId: 'synthetic-acceptance' });
        assert.equal(core.store.db.prepare("SELECT content FROM messages WHERE id=? AND role='assistant' AND source_work_id=?")
            .get(work.reply_message_id, workId)?.content, reply);
        assert.equal(core.store.db.prepare('SELECT count(*) AS n FROM work_invocations').get().n, 0);
        assert.throws(() => core.topic(core.local.actor, workspace, work.conversation_id, 'read'), { code: 'CORE_TOPIC_NOT_FOUND' });
        core.beginDrain();
        assert.equal(client.connected, false);
        assert.equal(client.receive(frame('after-drain')), undefined);
        return { directory: 'core', workspace, storageId, owner, seed, model, agentAlias: 'JSOBoard',
            streamEnabled: false, rehearsal: { work: work.status, delivery: state, acks: acks.length, providerCalls: provider.calls.length } };
    } finally {
        await listener?.close();
        await core?.close();
        pluginManager.toolApprovalManager.shutdown();
        records.shutdown();
        await rm(exercise, { recursive: true, force: true, maxRetries: 5 });
    }
}

module.exports = { exerciseSeededHost };
