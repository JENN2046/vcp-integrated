'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { createStdioContext, validateNativeRequest } = require('../modules/nativeConversationTransport');

test('read-state-only admission preserves resource scope and blocks other commands and native actions', async t => {
    const calls = [];
    const business = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        calls.push(JSON.parse(Buffer.concat(chunks)));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
    });
    await new Promise(resolve => business.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => business.close(resolve)));

    const plugin = {
        name: 'ShootingFixture',
        communication: { protocol: 'stdio' },
        nativeConversation: { protocol: 'trusted-conversation-v1', agentCommands: ['read_state'], allowNativeActions: false }
    };
    const token = 'fixture-token-'.padEnd(40, 'x');
    const manager = { plugins: new Map([[plugin.name, plugin]]) };
    const nativeRequest = { action: 'status', payload: {} };
    assert.equal(validateNativeRequest(manager, plugin.name, 'Bearer ' + token, nativeRequest).status, 404);
    const legacy = { ...plugin, nativeConversation: { protocol: 'trusted-conversation-v1' } };
    assert.equal(validateNativeRequest({ plugins: new Map([[legacy.name, legacy]]) },
        legacy.name, 'Bearer ' + token, nativeRequest).plugin, legacy);

    const context = await createStdioContext(plugin, {
        JSO_LOCAL_AGENT_ENDPOINT: 'http://127.0.0.1:' + business.address().port + '/api/v2/agent/tools',
        JSO_LOCAL_AGENT_TOKEN: token, JSO_RESOURCE_IDS: 'authorized', JSO_CALL_POLICY: 'read-only'
    });
    t.after(context.close);
    const { endpoint, capability } = JSON.parse(context.env.VCP_EXECUTION_CONTEXT);
    async function request(body) {
        return fetch(endpoint, {
            method: 'POST', headers: { authorization: 'Bearer ' + capability }, body: JSON.stringify(body)
        });
    }
    const agent = (command, payload = {}) => request({
        kind: 'agent', args: { command, payload_json: JSON.stringify(payload) }
    });
    for (const command of ['preview_shift', 'read_receipt', 'reschedule']) {
        assert.equal((await agent(command)).status, 403);
    }
    assert.equal((await request({ kind: 'owner-delegation' })).status, 403);
    assert.equal((await agent('read_state', { resourceScope: ['outside'] })).status, 403);
    assert.deepEqual(calls, []);
    assert.equal((await agent('read_state')).status, 200);
    assert.deepEqual(calls, [{ command: 'read_state', payload_json: '{"resourceScope":["authorized"]}' }]);
});
