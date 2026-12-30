'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { BOX, CHAT, wait } = require('./fixtures/coreSingleHarness.cjs');
const { host, localProvider } = require('./fixtures/coreSingleHarness.cjs');

test('S7 local Core forwards formal input to configured loopback provider', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'core-local-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const express = require(BOX + '/node_modules/express');
    const { startCoreHost } = require(BOX + '/core/host');
    const token = 'isolated-core-key';
    const env = { VCP_CORE_DATA_DIR: path.join(root, 'data') };
    const app = express();
    app.use(express.json());
    let core = startCoreHost({ app, chat, env, listenHost: '127.0.0.1', serverKey: token });
    let srv = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
    t.after(async () => { srv.closeAllConnections(); await new Promise(resolve => srv.close(resolve)); await core.close(); });
    const url = 'http://127.0.0.1:' + srv.address().port;
    const forbidden = await fetch(url + '/api/core/personal/directory');
    assert.equal(forbidden.status, 403);

    const profile = path.join(root, 'profile');
    const agent = { name: 'Personal test', systemPrompt: 'An isolated test', model: 'fixture', topics: [{ id: 'Topic', name: 'Local topic' }] };
    const { HistoryMutationQueue } = require(CHAT + '/modules/services/historyMutationQueue');
    const queue = new HistoryMutationQueue({ userDataDir: path.join(profile, 'UserData') });
    await fs.mkdir(path.join(profile, 'Agents', 'Agent'), { recursive: true });
    await fs.writeFile(path.join(profile, 'Agents', 'Agent', 'config.json'), JSON.stringify({ id: 'Agent', ...agent }));
    const args = { queue, appDataRoot: profile, workspace: 'personal',
        readSettings: async () => ({ vcpServerUrl: url + '/v1/chat/completions', vcpApiKey: token }),
        readAgent: async () => agent, readGroup: async () => ({
            name: 'Personal group', mode: 'sequential', members: ['Agent'], topics: [{ id: 'GroupTopic', name: 'Group topic' }]
        }), readRules: async () => [], notify: () => {}, notifyExecutionStatus: () => {} };
    const { openLocalCore, mapTopic } = require(CHAT + '/modules/services/localCoreRuntime');
    const rt = await openLocalCore(args);
    const descriptor = { itemType: 'agent', itemId: 'Agent', topicId: 'Topic' };
    const empty = await rt.coreSingle.history(descriptor);
    assert.deepEqual(empty.history, []);
    const receipt = await rt.prepareSharedSend({ descriptor, message: { content: 'Local native input', role: 'user' } });
    const workId = receipt.serverSession.executionId;
    await wait(() => core.store.db.prepare('SELECT status FROM works WHERE id=?').get(workId)?.status === 'completed', 'local core work complete');
    await rt.close();
    const reopened = await openLocalCore(args);

    const saved = await reopened.coreSingle.history(descriptor);
    assert.deepEqual(saved.history.map(item => item.content), ['Local native input', 'core reply']);
    assert.equal(provider.calls.length, 1);

    assert.match(JSON.stringify(provider.calls[0].messages),/Local native input/);
    await reopened.close();
});
