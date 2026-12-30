'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { coreFixture, wait, BOX, CHAT, localProvider, host } = require('./fixtures/coreSingleHarness.cjs');

const fixtureConfig = { name: 'Fixture Agent', model: 'synthetic', systemPrompt: 'Isolated fixture.' };

test('Core single chat uses native execution without Resident and separates observation from Work', async t => {
    const provider = await localProvider(t);
    const { chat, events } = host(provider);
    const f = await coreFixture(t, chat);
    const { core } = f;
    const { route, descriptor } = await f.define({ config: { ...fixtureConfig, streamOutput: true } });
    let upstream;
    const release = text => upstream.end('data: ' + JSON.stringify({
        choices: [{ delta: { content: text }, finish_reason: 'stop' }]
    }) + '\n\ndata: [DONE]\n\n');
    provider.setReply((_body, res) => {
        upstream = res;
        res.setHeader('Content-Type', 'text/event-stream');
        res.write('data: {"choices":[{"delta":{"content":"prefix "}}]}\n\n');
    });
    const observer = new AbortController();
    let observedDone;
    try {
        const desktop = await f.desktop('A');
        const phone = await f.mobile();
        const readOnly = await f.mobile(['read']);
        const png = await require(BOX + '/node_modules/sharp')({
            create: { width: 16, height: 16, channels: 3, background: '#00aa44' }
        }).png().toBuffer();
        const file = path.join(desktop.data, 'UserData', 'attachments', 'image.png');
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, png);
        const accepted = await desktop.runtime.prepareSharedSend({
            descriptor, serverSession: true,
            message: { id: 'desktop-core-request', role: 'user', content: 'What is in the image?',
                attachments: [{ id: 'core-image', name: 'image.png', type: 'image/png', size: png.length, internalPath: file }] }
        });
        assert.equal(accepted.core, true);
        const workId = accepted.serverSession.executionId;
        await desktop.close();
        await wait(() => {
            const work = core.store.work(workId);
            if (work.error_code) throw Error('Core stopped before provider: ' + work.error_code);
            return upstream;
        }, 'native provider started');
        assert.ok(provider.calls[0].messages.some(m => Array.isArray(m.content) &&
            m.content.some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/jpeg;base64,'))));
        const { consumeSharedEvents } = await import(CHAT + '/modules/services/nativeSync/sharedEventClient.mjs');
        const observed = [];
        const response = await phone.observe(route + '/observe', observer.signal);
        observedDone = consumeSharedEvents(response, (data, type) => observed.push({ type, ...data }),
            { signal: observer.signal, envelope: true }).catch(error => { if (!observer.signal.aborted) throw error; });
        await wait(() => observed.some(event => event.type === 'work_preview' && event.text === 'prefix '), 'live remote preview');
        await readOnly.call(route + '/send', { requestId: 'read-only-send', text: 'denied' }, 403);
        await phone.call(route.replace('/personal/', '/foreign/') + '/messages', undefined, 403);
        const steering = { requestId: 'steering-from-mobile', text: 'Please be concise' };
        const steered = await phone.call(route + '/works/' + workId + '/steer', steering, 202);
        assert.deepEqual(await phone.call(route + '/works/' + workId + '/steer', steering, 202), steered);
        const receiptPath = '/steering-receipt?requestId=' + steering.requestId;
        const receipt = { receipt: { ...steered, requestId: steering.requestId } };
        const readSteering = route + '/works/' + workId + receiptPath;
        assert.deepEqual(await phone.call(readSteering), receipt);
        assert.deepEqual(await readOnly.call(readSteering), { receipt: null }, 'same workspace, different principal');
        await phone.call(readSteering.replace('/personal/', '/foreign/'), undefined, 403);
        assert.deepEqual(await phone.call(route + '/works/wrong-work' + receiptPath), { receipt: null });
        assert.deepEqual(await phone.call(readSteering + '-unsent'), { receipt: null });
        assert.deepEqual(await phone.call(route + '/receipt?requestId=' + steering.requestId), { executions: [] });
        release('intermediate');
        await wait(() => provider.calls.length === 2, 'next native turn includes steering');
        assert.match(JSON.stringify(provider.calls[1].messages), /Please be concise/);
        release('final');
        await wait(() => core.store.work(workId).status === 'completed', 'formal Core completion');
        assert.deepEqual(await phone.call(readSteering), receipt);
        await wait(() => observed.some(event => event.type === 'work_state' && event.status === 'completed'), 'remote terminal event');
        const snapshot = await phone.call(route + '/messages');
        assert.deepEqual(snapshot.messages.map(m => m.content), ['What is in the image?', 'Please be concise', 'prefix final']);
        const image = snapshot.messages[0].attachments[0];
        assert.deepEqual(await phone.download(route + '/blob/' + image.hash), png);
        const unrelated = await f.define({ topicId: 'unrelated', config: fixtureConfig });
        assert.equal((await phone.observe(unrelated.route + '/blob/' + image.hash)).status, 404);
        const reopen = await f.desktop('B');
        const readback = await reopen.runtime.coreSingle.history(descriptor);
        assert.deepEqual(readback.history.map(m => m.id), snapshot.messages.map(m => m.id));
        const localImage = new URL(readback.history[0].attachments[0].src);
        assert.equal(localImage.protocol,'file:');
        assert.deepEqual(await fs.readFile(localImage),png);
        await fs.unlink(localImage);
        const repaired = await reopen.runtime.coreSingle.history(descriptor);
        assert.deepEqual(await fs.readFile(new URL(repaired.history[0].attachments[0].src)),png);
        assert.deepEqual(await reopen.queue.read(reopen.descriptor).catch(() => []), []);
        assert.deepEqual(events.slice(-2), [['one-ring', 'prefix final'], ['tavern']]);

        provider.setReply((_body, res) => {
            res.writeHead(400, { 'Content-Type': 'application/json' })
                .end(JSON.stringify({ error: { message: 'This fixture model rejected image input.' } }));
        });
        const failed = await phone.call(route + '/send', { requestId: 'known-upstream-error', text: 'another turn' }, 202);
        await wait(() => core.store.work(failed.id).status === 'failed', 'known upstream error');
        await wait(() => observed.some(event => event.type === 'upstream_error' && event.workId === failed.id &&
            event.status === 400 && event.phase === 'initial'), 'actual provider rejection status');
        assert.equal(core.store.work(failed.id).error_code, 'UPSTREAM_ERROR');
        assert.ok(provider.calls.at(-1).messages.some(message =>
            Array.isArray(message.content) && message.content.some(part => part.type === 'image_url')));
        assert.equal((await phone.call(route + '/messages')).messages.filter(m => m.role === 'assistant').length, 1);
        assert.deepEqual(events.at(-1), ['aborted']);
    } finally {
        observer.abort();
        await observedDone;
    }
});

test('Core lets ToolBox translate a text-only model input through its native media preprocessor', async t => {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    const model = 'fixture-text-only';
    const description = 'native media preprocessor described the fixture image';
    t.mock.method(require(BOX + '/modules/multiModalConfigStore'), 'getForceTranslateModels', () => [model]);
    const order = pluginManager.preprocessorOrder;
    const previous = pluginManager.messagePreprocessors.get('ImageProcessor');
    const translate = pluginManager.executeMessagePreprocessor;
    let translated = 0;
    pluginManager.messagePreprocessors.set('ImageProcessor', {});
    pluginManager.preprocessorOrder = [...order, 'ImageProcessor'];
    pluginManager.executeMessagePreprocessor = (name, messages, config) => {
        if (name !== 'ImageProcessor') return translate(name, messages, config);
        return messages.map(message => {
            if (!Array.isArray(message.content)) return message;
            return { ...message, content: message.content.map(part => {
                if (part.type !== 'image_url') return part;
                assert.match(part.image_url.url, /^data:image\/jpeg;base64,/);
                translated++;
                return { type: 'text', text: description };
            }) };
        });
    };
    t.after(() => {
        pluginManager.executeMessagePreprocessor = translate;
        pluginManager.preprocessorOrder = order;
        if (previous) pluginManager.messagePreprocessors.set('ImageProcessor', previous);
        else pluginManager.messagePreprocessors.delete('ImageProcessor');
    });
    const f = await coreFixture(t, chat, {
        modelCatalog: async () => ({ status: 200, data: { data: [{ id: model, input_modalities: ['text'] }] } })
    });
    const { descriptor } = await f.define({ config: { ...fixtureConfig, model } });
    const desktop = await f.desktop();
    const png = await require(BOX + '/node_modules/sharp')({
        create: { width: 16, height: 16, channels: 3, background: '#443322' }
    }).png().toBuffer();
    const file = path.join(desktop.data, 'UserData', 'attachments', 'translate.png');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, png);
    const accepted = await desktop.runtime.coreSingle.send(descriptor, {
        id: 'native-image-translation', role: 'user', content: 'Please describe this image.',
        attachments: [{ id: 'translate-image', name: 'translate.png', type: 'image/png', size: png.length, internalPath: file }]
    });
    const id = accepted.serverSession.executionId;
    await wait(() => {
        const work = f.core.store.work(id);
        if (work.error_code) throw Error(work.error_code);
        return work.status === 'completed';
    }, 'native translated turn completed');
    assert.equal(translated, 1);
    assert.equal(provider.calls.length, 1);
    assert.equal(provider.calls[0].model, model);
    assert.ok(provider.calls[0].messages.some(message => Array.isArray(message.content) &&
        message.content.some(part => part.type === 'text' && part.text === description)));
    assert.ok(!provider.calls[0].messages.some(message => Array.isArray(message.content) &&
        message.content.some(part => part.type === 'image_url')));
});

test('Core only requeues undispatched Work and commits a matching pending final after process death', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'core-crash-'));
    const filename = path.join(root, 'core.sqlite');
    const storePath = BOX + '/core/store';
    try {
        const result = spawnSync(process.execPath, ['-e', `
    const { CoreStore } = require(process.argv[1]);
    const store = new CoreStore(process.argv[2]);
    const { db } = store;
        const principal = 'desktop:fixture';
        const topic = { workspace: 'development', key: 'core-recovery', ownerId: 'agent' };
        const admit = requestId => store.admit(topic, principal, requestId, { text: requestId }, () => ({ attachments: [], config: {} }));
        const [undispatched, pending, inFlight, cancelled, invalid] = [
            'undispatched', 'final-pending', 'tool-dispatched', 'cancelled', 'rejected-final'
        ].map(admit);
        for (const item of [undispatched, pending, inFlight, invalid]) store.setState(item.workId, 'running');
        for (const item of [pending, inFlight, invalid]) db.prepare('UPDATE works SET dispatched=1 WHERE id=?').run(item.workId);
        store.saveFinal(store.work(pending.workId), 'recovered final');
        store.saveFinal(store.work(invalid.workId), 'must not publish');
        db.prepare("INSERT INTO work_invocations (id,work_id,plugin_name,status) VALUES('fixture-tool',?,'Example','dispatched')").run(inFlight.workId);
        store.control(topic.key, principal, 'cancel-intent', cancelled.workId, 'cancel');
    process.stdout.write(JSON.stringify({ topic, undispatched, pending, inFlight, cancelled, invalid }),
        () => process.kill(process.pid, 'SIGKILL'));
`, storePath, filename], { encoding: 'utf8', timeout: 5000 });
        assert.equal(result.signal, 'SIGKILL', result.stderr);
        const { topic, undispatched, pending, inFlight, cancelled, invalid } = JSON.parse(result.stdout);
        const { CoreStore } = require(storePath);
        const store = new CoreStore(filename);
        const { db } = store;
        store.recover(work => work.id !== invalid.workId);
        assert.equal(store.work(undispatched.workId).status, 'queued');
        assert.equal(store.work(pending.workId).status, 'completed');
        assert.equal(store.work(inFlight.workId).status, 'review_required');
        assert.equal(store.work(cancelled.workId).status, 'cancelled');
        assert.equal(store.work(invalid.workId).status, 'review_required');
        assert.equal(db.prepare("SELECT status FROM work_invocations WHERE id='fixture-tool'").get().status, 'unknown');
        assert.deepEqual(store.snapshot(topic.key, Number.MAX_SAFE_INTEGER, 20).filter(m => m.role === 'assistant').map(m => m.content), ['recovered final']);
        const workCount = db.prepare('SELECT count(*) AS n FROM works').get().n;
        store.transaction(() => store.insertMessage({ id: 'independent-message', key: topic.key, role: 'assistant', content: 'Independent message.' }));
        assert.equal(db.prepare("SELECT source_work_id FROM messages WHERE id='independent-message'").get().source_work_id, null);
        assert.equal(db.prepare('SELECT count(*) AS n FROM works').get().n, workCount);
        db.close();
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('Core retains external HTTP chat compatibility for JSON and SSE', async t => {
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const f = await coreFixture(t, chat);
    provider.setReply((body, res) => {
        if (!body.stream) return res.end(JSON.stringify({
            choices: [{ message: { content: 'legacy JSON' }, finish_reason: 'stop' }]
        }));
        res.setHeader('Content-Type', 'text/event-stream');
        res.end('data: {"choices":[{"delta":{"content":"legacy SSE"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    const run = stream => f.request('/v1/chat/completions', {
        body: { model: 'synthetic', stream, messages: [{ role: 'user', content: 'hi' }] }
    });
    const json = await run(false);
    assert.equal(json.status, 200);
    assert.equal((await json.json()).choices[0].message.content, 'legacy JSON');
    const streamed = await run(true);
    assert.equal(streamed.status, 200);
    assert.match(streamed.headers.get('content-type'), /text\/event-stream/);
    const body = await streamed.text();
    assert.match(body, /legacy SSE/);
    assert.match(body, /data: \[DONE\]/);
});

test('Core leaves a lost provider outcome for review without repeating the call', async t => {
    const provider = await localProvider(t);
    const { chat } = host(provider);
    chat.config.apiRetries = 3;
    provider.setReply((_body, res) => res.destroy());
    const f = await coreFixture(t, chat);
    const { core } = f;
    const { route, descriptor } = await f.define({ config: fixtureConfig });
    const phone = await f.mobile();
    const accepted = await phone.call(route + '/send', { requestId: 'lost-provider-core', text: 'Only one provider attempt' }, 202);
    await wait(() => core.store.work(accepted.id).status === 'review_required', 'unknown network outcome');
    assert.equal(provider.calls.length, 1);
    assert.equal(core.store.work(accepted.id).error_code, 'CORE_PROVIDER_OUTCOME_UNKNOWN');
    assert.equal((await phone.call(route + '/messages')).messages.length, 1);
});

test('Core commits the streaming follow-up after one ephemeral Resident proposal', async t => {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    const { CoreTurnSink } = require(BOX + '/core/turnSink');
    const name = 'AGENTSOSResident';
    const presentation = Object.freeze({
        schema: 'agents-os-resident.host-presentation.v1',
        kind: 'OWNER_CONSENT_CHALLENGE',
        title: 'AGENTSOSResident · Owner Consent',
        mutationType: 'CREATE_GOAL_BUNDLE',
        expiresInSeconds: 30,
        challenge: '确认创建，测试甲、测试乙、测试丙'
    });
    pluginManager.plugins.set(name, { name, pluginType: 'hybridservice', communication: { protocol: 'direct' } });
    pluginManager.serviceModules.set(name, { module: {
        async processToolCall(_args, context) {
            await context.emitEphemeralPresentation(presentation);
            return Object.freeze({ data: { content: [{ type: 'text', text: 'Proposal prepared' }] } });
        }
    } });
    const request = [
        '<<<[TOOL_REQUEST]>>>', 'tool_name:「始」AGENTSOSResident「末」,',
        'operation:「始」PROPOSE_GOAL_MUTATION「末」', '<<<[END_TOOL_REQUEST]>>>'
    ].join('\n');
    provider.setReply((_body, response) => {
        response.setHeader('Content-Type', 'text/event-stream');
        const content = provider.calls.length === 1 ? request : 'Ready for review.';
        response.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    });
    const { signal } = new AbortController();
    const transient = [], messages = [];
    const sink = new CoreTurnSink({ signal, observe: () => {},
        present: (event, card) => transient.push({ event, card }), commit: content => messages.push(content) });
    try {
        const outcome = await chat.executeTurn({ signal, clientIp: null, body: {
            model: 'synthetic', requestId: 'core-resident-proposal', stream: true,
            messages: [{ role: 'system', content: 'AGENTSOSResident is available.' }, { role: 'user', content: 'Prepare a proposal.' }]
        } }, sink);
        assert.equal(outcome.completed, true);
        assert.equal(provider.calls.length, 2);
        assert.deepEqual(transient, [{ event: 'resident_presentation', card: presentation }]);
        assert.deepEqual(messages, ['Ready for review.']);
        assert.doesNotMatch(JSON.stringify(provider.calls), /测试甲/);
    } finally {
        pluginManager.plugins.delete(name);
        pluginManager.serviceModules.delete(name);
    }
});

function textPdf(text) {
    const commands = 'BT /F1 16 Tf 20 50 Td (' + text + ') Tj ET';
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 250 90] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        '<< /Length ' + commands.length + ' >>\nstream\n' + commands + '\nendstream'
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((value, index) => {
        const offset = pdf.length;
        pdf += (index + 1) + ' 0 obj\n' + value + '\nendobj\n';
        return offset;
    });
    const xref = pdf.length;
    pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
    return Buffer.from(pdf + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
}

test('Core single chat sends existing text and PDF attachments through one native history context', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { core } = f;
    const { route, descriptor } = await f.define({ config: fixtureConfig });
    const text = Buffer.from('CORE_TEXT_FIXTURE');
    const pdf = textPdf('CORE_PDF_FIXTURE');
    const desktop = await f.desktop('A');
    const phone = await f.mobile();
    const directory = path.join(desktop.data, 'UserData', 'attachments');
    await fs.mkdir(directory, { recursive: true });
    const attachments = await Promise.all([['notes.txt', text, 'text/plain'], ['source.pdf', pdf, 'application/pdf']]
        .map(async ([name, data, type]) => {
            const internalPath = path.join(directory, name);
            await fs.writeFile(internalPath, data);
            return { name, type, internalPath, size: data.length };
        }));
    const accepted = await desktop.runtime.prepareSharedSend({
        descriptor, serverSession: true,
        message: { id: 'core-documents', role: 'user', content: 'Read the supplied files.', attachments }
    });
    await desktop.close();
    await wait(() => core.store.work(accepted.serverSession.executionId)?.status === 'completed', 'document turn completion');

    const { messages } = await phone.call(route + '/messages');
    const [attachedText, attachedPdf] = messages[0].attachments;
    assert.deepEqual(messages[0].attachments.map(file => file.name), ['notes.txt', 'source.pdf']);
    assert.equal(Object.hasOwn(attachedPdf, 'extractedText'), false);
    assert.deepEqual(await phone.download(route + '/blob/' + attachedText.hash), text);
    assert.deepEqual(await phone.download(route + '/blob/' + attachedPdf.hash), pdf);
    await phone.call(route.replace('/personal/', '/foreign/') + '/blob/' + attachedPdf.hash, undefined, 403);

    // The original message and blob link outlive the temporary upload proof.
    core.store.db.prepare('UPDATE attachment_uploads SET expires=0').run();
    core.attachments.expire();
    assert.equal(core.store.db.prepare('SELECT count(*) AS count FROM attachment_uploads').get().count, 0);
    const body = { requestId: 'core-document-followup', text: 'Use both attachments again.' };
    const next = await phone.call(route + '/send', body, 202);
    assert.equal((await phone.call(route + '/send', body, 202)).id, next.id);
    await wait(() => core.store.work(next.id)?.status === 'completed', 'document follow-up completion');
    assert.equal(provider.calls.length, 2);
    for (const call of provider.calls) {
        const user = call.messages.filter(message => message.role === 'user');
        const content = JSON.stringify(user[0].content);
        assert.equal(content.match(/CORE_TEXT_FIXTURE/g)?.length, 1);
        assert.equal(content.match(/CORE_PDF_FIXTURE/g)?.length, 1);
        assert.doesNotMatch(JSON.stringify(call.messages), /image_url|file:\/\//);
    }

    const empty = Buffer.from('  \n');
    const upload = await phone.call(route + '/attachments/uploads', {
        requestId: 'core-empty-text-upload', name: 'empty.txt', size: empty.length, type: 'text/plain'
    }, 201);
    const uploadRoute = route + '/attachments/uploads/' + upload.uploadId;
    await phone.call(uploadRoute + '/chunks', { offset: 0, data: empty.toString('base64') });
    await phone.call(uploadRoute + '/finish', {});
    const rejected = await phone.call(route + '/send', {
        requestId: 'core-empty-text-message', text: '', attachments: [upload.uploadId]
    }, 422);
    assert.equal(rejected.error.code, 'ATTACHMENT_TEXT_UNAVAILABLE');
    assert.equal((await phone.call(route + '/messages')).messages.length, 4);
    assert.equal(provider.calls.length, 2);
});

test('Core executes manual compression in-process and reconciles a lost command receipt', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { core } = f;
    const { route, descriptor } = await f.define({ config: fixtureConfig });
    const summaryModel = 'fixture-summary';
    let pending;
    const complete = (res, content) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    };
    provider.setReply((body, response) => {
        if (body.model === summaryModel) { pending = response; return; }
        response.end(JSON.stringify({ choices: [{ message: { content: 'core reply' }, finish_reason: 'stop' }] }));
    });
    const desktop = await f.desktop('A'), phone = await f.mobile(), { runtime } = desktop;
    const input = await phone.call(route + '/send', { requestId: 'checkpoint-source', text: 'ORIGINAL_FIXTURE_BODY' }, 202);
    await wait(() => core.store.work(input.id)?.status === 'completed', 'checkpoint source');
    const settings = { enableContextCompaction: true, contextCompactionModel: summaryModel };
    const stale = runtime.coreSingle.compact(descriptor, settings, 'core-compact-stale');
    const rejection = assert.rejects(stale, { code: 'SHARED_COMPACTION_SOURCE_CHANGED' });
    await wait(() => pending, 'manual native model reached');
    await phone.call(route + '/messages/' + input.messageId, { requestId: 'checkpoint-source-edit', revision: 1, text: 'EDITED_FIXTURE_BODY' });
    complete(pending, 'STALE_CHECKPOINT');
    await rejection;
    await phone.call(route + '/compact', { requestId: 'mobile-manual-compact', model: summaryModel }, 403);

    const send = runtime.send;
    runtime.send = async (url, options) => {
        if (url.endsWith('/compact')) assert.ok(options.signal instanceof AbortSignal);
        const result = await send(url, options);
        if (url.endsWith('/compact')) throw Object.assign(Error('Receipt lost'), { code: 'NETWORK_UNAVAILABLE' });
        return result;
    };
    pending = null;
    const { createContextCompactionService } = await import(CHAT + '/modules/chat/contextCompactionService.js');
    const nativeUi = createContextCompactionService({
        historyMutationAuthority: { mutate() { assert.fail('Desktop History writer must not receive a Core checkpoint'); } },
        request() { assert.fail('Desktop must not execute the summary model'); },
        getExecutionAuthority: () => ({ success: true, kind: 'shared', core: true }),
        sharedCompaction: { coreCompact: ({ descriptor, settings, requestId }) => runtime.coreSingle.compact(descriptor, settings, requestId) }
    });
    const original = await runtime.coreSingle.history(descriptor);
    const disputed = assert.rejects(nativeUi.compact({ scope: descriptor, history: original.history, settings }), { code: 'NETWORK_UNAVAILABLE' });
    await wait(() => pending, 'Core summary started through native UI');
    assert.match(JSON.stringify(provider.calls.at(-1).messages), /EDITED_FIXTURE_BODY/);
    complete(pending, '<context_checkpoint>CORE_CHECKPOINT_FIXTURE</context_checkpoint>');
    await disputed;
    await desktop.close();
    const reopened = await f.desktop('A');
    const recovered = await reopened.runtime.coreSingle.compact(descriptor, settings, 'core-compact-retry');
    assert.equal(recovered.history.filter(message => message.contextCompaction).length, 1);
    assert.equal(provider.calls.filter(call => call.model === summaryModel).length, 2);
    assert.equal(recovered.history[0].content, 'EDITED_FIXTURE_BODY');
    const next = await phone.call(route + '/send', { requestId: 'checkpoint-follow-up', text: 'Use the checkpoint.' }, 202);
    await wait(() => core.store.work(next.id)?.status === 'completed', 'follow-up uses checkpoint');
    assert.match(JSON.stringify(provider.calls.at(-1).messages), /CORE_CHECKPOINT_FIXTURE/);
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages), /EDITED_FIXTURE_BODY/);
    nativeUi.dispose();
});

test('Core automatic compression uses the same native summary before the pending input', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { core } = f;
    const { route, descriptor } = await f.define({ config: fixtureConfig });
    const phone = await f.mobile();
    const previous = await phone.call(route + '/send', {
        requestId: 'auto-compact-source', text: 'Original-past-marker. '.repeat(200)
    }, 202);
    await wait(() => core.store.work(previous.id)?.status === 'completed', 'automatic compaction source');
    await f.define({ config: { ...fixtureConfig, contextTokenLimit: 800,
        executionPolicy: { enableContextCompaction: true, contextCompactionModel: 'fixture-auto-summary' } } });
    provider.setReply((body, res) => {
        if (body.model === 'fixture-auto-summary') {
            res.setHeader('Content-Type', 'text/event-stream');
            res.end('data: {"choices":[{"delta":{"content":"AUTOMATIC_CHECKPOINT_FIXTURE"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        } else res.end(JSON.stringify({ choices: [{ message: { content: 'Next reply.' }, finish_reason: 'stop' }] }));
    });
    const followup = await phone.call(route + '/send', { requestId: 'auto-compact-followup', text: 'New input.' }, 202);
    await wait(() => {
        const work = core.store.work(followup.id);
        if (work.error_code) throw Error(work.error_code);
        return work.status === 'completed';
    }, 'automatic summary and message');
    assert.deepEqual(provider.calls.map(call => call.model), ['synthetic', 'fixture-auto-summary', 'synthetic']);
    const messageText = JSON.stringify(provider.calls.at(-1).messages);
    assert.match(messageText, /AUTOMATIC_CHECKPOINT_FIXTURE/);
    assert.match(messageText, /New input/);
    assert.doesNotMatch(messageText, /Original-past-marker/);
    const { messages } = await phone.call(route + '/messages');
    assert.equal(messages[2].contextCompaction.checkpoint, 'AUTOMATIC_CHECKPOINT_FIXTURE');
    assert.equal(messages[3].content, 'New input.');
    assert.equal((await phone.call(route + '/messages?before=' + messages[2].ordinal)).messages.length, 2);
});

test('Core reads Canvas, Workspace, and live files through the enrolled native resource node', async t => {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    const webSockets = require(BOX + '/WebSocketServer');
    const WebSocket = require(BOX + '/node_modules/ws');
    const wsServer = require('node:http').createServer();
    webSockets.setPluginManager(pluginManager);
    webSockets.initialize(wsServer, { vcpKey: 'core-node-fixture' });
    await new Promise(resolve => wsServer.listen(0, '127.0.0.1', resolve));
    chat.config.webSocketServer = webSockets;
    const f = await coreFixture(t, chat);
    const { core } = f;
    const agent = { ...fixtureConfig, systemPrompt: '{{VCPChatCanvas}} {{VCPChatWorkSpace:fixture}}' };
    const enrollment = await f.pair('desktop', ['read','execute','config']);
    const actor = core.remote.live('desktop:' + enrollment.deviceId, 'execute');
    const { route, descriptor } = await f.define({ actor, config: agent });
    const group = await f.define({ actor, ownerType: 'group', ownerId: 'resourceGroup', name: 'Resources', config: {
        group: { name: 'Resource group', mode: 'sequential', members: [descriptor.itemId] },
        agents: [{ id: descriptor.itemId, ...agent }]
    } });
    let node;
    try {
        const desktop = await f.desktop('A', enrollment);
        const phone = await f.mobile();
        let selected = descriptor;
        const resources = path.join(f.root, 'workspace-fixture');
        await fs.mkdir(resources);
        const file = path.join(resources, 'notes.txt');
        await fs.writeFile(file, 'actual workspace revision one');
        const { readCoreContext } = require(CHAT + '/modules/services/nativeSync/coreContextNode');
        const { nativeSyncRouteId } = require(CHAT + '/modules/services/topicSponsorDelivery');
        const url = 'ws://127.0.0.1:' + wsServer.address().port + '/vcp-distributed-server/VCP_Key=core-node-fixture';
        node = new WebSocket(url);
        await new Promise((resolve, reject) => { node.once('open', resolve); node.once('error', reject); });
        node.send(JSON.stringify({ type: 'register_tools', data: { nativeSyncRouteId, tools: [{ name: 'internal_core_context' }] } }));
        node.on('message', async raw => {
            const frame = JSON.parse(raw);
            if (frame.type !== 'execute_tool') return;
            const { requestId, toolName, toolArgs } = frame.data;
            assert.equal(toolName, 'internal_core_context');
            try {
                const result = await readCoreContext(toolArgs, {
                    workspace: {
                        expandPlaceholders: async () => '[VCPChat 工作区: fixture]\nnotes.txt',
                        list: () => [{ id: 'fixture-workspace', enabled: true, path: resources }]
                    },
                    selection: async () => selected,
                    canvas: async () => ({ content: 'active CANVAS FIXTURE' })
                });
                node.send(JSON.stringify({ type: 'tool_result', data: { requestId, status: 'success', result } }));
            } catch (error) {
                t.diagnostic(error.code || error.name);
                node.send(JSON.stringify({ type: 'tool_result', data: { requestId, status: 'error', error: 'CORE_RESOURCE_UNAVAILABLE' } }));
            }
        });
        const routeHash = require('node:crypto').createHash('sha256').update(nativeSyncRouteId).digest('hex');
        await wait(() => webSockets.bindDistributedTool('internal_core_context', routeHash), 'native resource node registered');
        assert.equal(pluginManager.getPlugin('internal_core_context'), undefined);
        await phone.call('/core/personal/resource-node', { routeHash }, 403);
        const accepted = await desktop.runtime.prepareSharedSend({
            descriptor, serverSession: true,
            message: { id: 'node-resources', role: 'user', content: 'Read the live context.', attachments: [{
                id: 'node-file', name: 'notes.txt', type: 'text/plain',
                _fileManagerData: { isLiveReference: true, workspaceRef: { workspaceId: 'fixture-workspace', alias: 'fixture', relPath: 'notes.txt' } }
            }] }
        });
        await wait(() => {
            const work = core.store.work(accepted.serverSession.executionId);
            if (work?.error_code) throw Error('Core resource turn failed: ' + work.error_code);
            return work?.status === 'completed';
        }, 'desktop resource turn');
        assert.match(JSON.stringify(provider.calls[0].messages), /active CANVAS FIXTURE/);
        assert.match(JSON.stringify(provider.calls[0].messages), /VCPChat 工作区: fixture/);
        assert.match(JSON.stringify(provider.calls[0].messages), /actual workspace revision one/);
        await fs.writeFile(file, 'actual workspace revision two');
        const next = await phone.call(route + '/send', { requestId: 'resource-phone', text: 'Read the new version.' }, 202);
        await wait(() => core.store.work(next.id)?.status === 'completed', 'shared resource turn');
        assert.match(JSON.stringify(provider.calls[1].messages), /actual workspace revision two/);
        assert.doesNotMatch(JSON.stringify(provider.calls[1].messages), /revision one/);
        const { messages } = await phone.call(route + '/messages');
        assert.equal(messages[0].desktopReferences[0].name, 'notes.txt');
        assert.equal(messages[0].desktopReferences[0].sourceId, undefined);
        assert.doesNotMatch(JSON.stringify(messages), /actual workspace revision/);

        selected = group.descriptor;
        const groupWork = await desktop.runtime.coreSingle.send(selected, { id: 'group-node-resources', role: 'user',
            content: 'Use the group room resources.', attachments: [{
                id: 'group-node-file', name: 'notes.txt', type: 'text/plain',
                _fileManagerData: { isLiveReference: true, workspaceRef: { workspaceId: 'fixture-workspace', alias: 'fixture', relPath: 'notes.txt' } }
            }] });
        await wait(() => {
            const work = core.store.work(groupWork.serverSession.executionId);
            if (work?.error_code) throw Error('Core group resources: ' + work.error_code);
            return work?.status === 'completed';
        }, 'group resource turn');
        assert.match(JSON.stringify(provider.calls[2].messages), /active CANVAS FIXTURE/);
        assert.match(JSON.stringify(provider.calls[2].messages), /VCPChat 工作区: fixture/);
        assert.match(JSON.stringify(provider.calls[2].messages), /actual workspace revision two/);

        node.terminate();
        await wait(() => !webSockets.bindDistributedTool('internal_core_context', routeHash), 'node offline');
        const offline = await phone.call(route + '/send', { requestId: 'resource-offline', text: 'Read after disconnect.' }, 202);
        await wait(() => core.store.work(offline.id)?.status === 'failed', 'resource offline result');
        assert.equal(core.store.work(offline.id).error_code, 'CORE_RESOURCE_NODE_OFFLINE');
        assert.equal(provider.calls.length, 3);
    } finally {
        node?.terminate();
        await webSockets.shutdown();
        await new Promise(resolve => wsServer.close(resolve));
    }
});

test('Core associates the actual AgentAssistant child and reads its verified native archive', async t => {
    assert.ok(process.env.VCP_TEST_SERVER, 'Run through the isolated native suite');
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    const name = 'CoreFixtureDelegate', childModel = 'core-fixture-child';
    const aaDir = path.join(BOX, 'Plugin', 'AgentAssistant');
    await fs.writeFile(path.join(aaDir, 'config.json'), JSON.stringify({
        delegationMaxRounds: 2, delegationTimeout: 60000,
        agents: [{ baseName: 'COREFIXTURE', modelId: childModel, chineseName: name, systemPrompt: 'Isolated AA fixture.' }]
    }));
    const assistant = require(aaDir + '/AgentAssistant');

    pluginManager.plugins.set('AgentAssistant', { name: 'AgentAssistant', pluginType: 'hybridservice', communication: { protocol: 'direct' } });
    pluginManager.serviceModules.set('AgentAssistant', { module: assistant });
    const childTool = 'CoreFixtureChildTool';
    pluginManager.plugins.set(childTool, { name: childTool, pluginType: 'hybridservice', communication: { protocol: 'direct' } });
    pluginManager.serviceModules.set(childTool, { module: { processToolCall: async () => 'callback from child tool' } });
    const f = await coreFixture(t, chat);
    const { core } = f;
    const { route, descriptor } = await f.define({ config: fixtureConfig });
    assistant.initialize({ PORT: new URL(f.endpoint).port, Key: 'fixture-only' }, {});
    t.after(() => fs.rm(path.join(aaDir, 'config.json'), { force: true }));
    const block = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」AgentAssistant「末」,',
        'agent_name:「始」' + name + '「末」,', 'task_delegation:「始」true「末」,',
        'prompt:「始」Prepare the bounded report.「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n');
    const pattern = /\{\{VCP_ASYNC_RESULT::AgentAssistant::(aa-delegation-[a-zA-Z0-9-]+)\}\}/;
    provider.setReply((body, res) => {
        const content = JSON.stringify(body.messages);
        const result = body.model === childModel
            ? (content.includes('callback from child tool') ? '[[Flowlock::Complete]]\nVerified child report.' :
                ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」' + childTool + '「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n')) :
            content.includes('Use the report') ? 'Report received.' : content.match(pattern)?.[0] || block;
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: result }, finish_reason: 'stop' }] }));
    });
    try {
        const phone = await f.mobile();
        const accepted = await phone.call(route + '/send', { requestId: 'core-native-aa-parent', text: 'Ask the delegate.' }, 202);
        await wait(() => core.store.work(accepted.id)?.status === 'completed', 'parent Core Work completed');
        let task;
        await wait(async () => {
            const { tasks } = await phone.call(route + '/works/' + accepted.id + '/tasks');
            task = tasks[0];
            return task?.state === 'completed';
        }, 'native archive proved');
        const archive = await phone.call(route + '/works/' + accepted.id + '/tasks/' + task.id);
        assert.equal(archive.content, 'Verified child report.');
        assert.equal(provider.calls.filter(call => call.model === childModel).length, 2);
        assert.equal(core.store.db.prepare("SELECT count(*) AS n FROM work_invocations WHERE plugin_name=?").get(childTool).n, 0);
        assert.equal(core.store.db.prepare("SELECT count(*) AS n FROM core_aa_attempts WHERE task_id=? AND state='settled'").get(task.id).n, 2);
        const next = await phone.call(route + '/send', { requestId: 'core-native-aa-follow-up', text: 'Use the report.' }, 202);
        await wait(() => core.store.work(next.id)?.status === 'completed', 'report in subsequent Core context');
        assert.match(JSON.stringify(provider.calls.at(-1).messages), /Verified child report/);
        await phone.call(route + '/works/' + next.id + '/tasks/' + task.id, undefined, 404);
        const laterWork = core.store.work(next.id);
        const standalone = args => assistant.processToolCall(args);
        await assert.rejects(standalone({ query_delegation: task.id }), /正式 Work/);
        const owned = await core.runner.agentAssistant.controlOwnedTask(laterWork, task.id, 'query');
        assert.equal(owned.state, 'completed');
        await assert.rejects(core.runner.agentAssistant.controlOwnedTask({
            ...laterWork, principal: 'other-device'
        }, task.id, 'stop'), { code: 'NATIVE_TASK_NOT_FOUND' });

        let parentResponse;
        let childResponse;
        let childRounds = 0;
        const complete = (body, res, content) => res.end(JSON.stringify({
            model: body.model, choices: [{ message: { content }, finish_reason: 'stop' }]
        }));
        provider.setReply((body, res) => {
            if (body.model === childModel) {
                if (++childRounds === 1) childResponse = { body, res };
                else complete(body, res, '[[Flowlock::Complete]]\nChild finished after parent cancellation.');
            } else if (pattern.test(JSON.stringify(body.messages))) parentResponse = res;
            else complete(body, res, block);
        });
        const interrupted = await phone.call(route + '/send', {
            requestId: 'core-native-aa-interrupted', text: 'Delegate, then cancel the parent reply.'
        }, 202);
        await wait(() => parentResponse && childResponse, 'parent and AA child both dispatched');
        const interruptedTasks = route + '/works/' + interrupted.id + '/tasks';
        const { tasks: running } = await phone.call(interruptedTasks);
        assert.equal(running[0].state, 'running');
        await assert.rejects(standalone({ cancel_delegation: running[0].id }), /正式 Work/);
        await phone.call(route + '/works/' + interrupted.id + '/cancel', { requestId: 'cancel-aa-parent-only' });
        await wait(() => core.store.work(interrupted.id)?.status === 'cancelled', 'only the parent was cancelled');
        assert.equal(childResponse.res.destroyed, false);
        complete(childResponse.body, childResponse.res, '[[Flowlock::Start]]\n[[Flowlock::NextHeartbeat::1]]');
        await wait(async () => (await phone.call(interruptedTasks)).tasks[0]?.state === 'completed',
            'child continues into another round and archives after parent cancellation');
        const finishedChild = await phone.call(interruptedTasks + '/' + running[0].id);
        assert.equal(finishedChild.content, 'Child finished after parent cancellation.');
        assert.equal(childRounds, 2);
        assert.equal(core.store.work(interrupted.id).reply_message_id, null);

        let activeChild;
        const beforeRevoke = provider.calls.filter(call => call.model === childModel).length;
        provider.setReply((body, res) => {
            if (body.model === childModel) activeChild = { body, res };
            else complete(body, res, body.messages.some(message => String(message.content).includes('VCP_TOOL_PAYLOAD'))
                ? 'Parent reply settled.' : block);
        });
        const revoking = await phone.call(route + '/send', {
            requestId: 'core-native-aa-revoked', text: 'Start a revocable delegation.'
        }, 202);
        await wait(() => activeChild, 'authorized child round reached the provider');
        const executeTopic = core.resolveAcceptedTopic.bind(core);
        core.resolveAcceptedTopic = (work, speaker) =>
            work.id === revoking.id ? null : executeTopic(work, speaker);
        complete(activeChild.body, activeChild.res, '[[Flowlock::Start]]\n[[Flowlock::NextHeartbeat::1]]');
        await wait(async () => {
            const { tasks } = await phone.call(route + '/works/' + revoking.id + '/tasks');
            return tasks[0] && ['failed','unknown','stopped'].includes(tasks[0].state);
        }, 'revocation fences the accepted child before another model round');
        assert.equal(provider.calls.filter(call => call.model === childModel).length, beforeRevoke + 1);
    } finally {
        assistant.shutdown();
        pluginManager.plugins.delete('AgentAssistant');
        pluginManager.serviceModules.delete('AgentAssistant');
        pluginManager.plugins.delete(childTool);
        pluginManager.serviceModules.delete(childTool);
    }
});

test('Core TopicSponsor delivers a canonical peer message without a desktop recipient', async t => {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    const f = await coreFixture(t, chat);
    const { core } = f;
    const { descriptor } = await f.define({ config: fixtureConfig });
    const peer = await f.define({ ownerId: 'peer-agent', topicId: 'peer-topic', name: 'Peer destination',
        config: { name: 'Peer Agent', model: 'peer-model', systemPrompt: 'Peer context' } });
    pluginManager.plugins.set('TopicSponsor', { name: 'TopicSponsor', pluginType: 'distributed' });
    t.after(() => pluginManager.plugins.delete('TopicSponsor'));
    const desktop = await f.desktop('A');
    const phone = await f.mobile();
    const block = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」TopicSponsor「末」,',
        'command:「始」ReplyToTopic「末」,', 'topic_id:「始」' + peer.descriptor.topicId + '「末」,',
        'source_topic_id:「始」' + descriptor.topicId + '「末」,',
        'message:「始」Peer delivery fixture.「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n');
    provider.setReply((body, response) => {
        const text = body.model === 'peer-model' ? 'Peer reply.' : body.messages.some(row => JSON.stringify(row.content).includes('targetSharedId'))
            ? 'Sent to peer.' : block;
        response.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
    });
    const accepted = await desktop.runtime.prepareSharedSend({ descriptor, serverSession: true,
        message: { id: 'core-sponsor-user', role: 'user', content: 'Send the peer message.', attachments: [] } });
    await desktop.close();
    await wait(() => {
        const work = core.store.work(accepted.serverSession.executionId);
        if (work.error_code) throw Error(work.error_code);
        return work.status === 'completed';
    }, 'Sponsor source completed');
    await wait(() => core.store.db.prepare("SELECT 1 FROM works WHERE conversation_id=? AND status='completed'").get(peer.key), 'Sponsor destination completed');
    const { messages } = await phone.call(peer.route + '/messages');
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'assistant');
    assert.equal(messages[0].name, 'Fixture Agent');
    assert.match(messages[0].content, /Peer delivery fixture/);
    assert.equal(messages[1].content, 'Peer reply.');
    assert.equal(provider.calls.length, 3);

    const caller = core.store.work(accepted.serverSession.executionId);
    core.store.db.prepare("UPDATE works SET status='running' WHERE id=?").run(caller.id);
    const invocation = { invocationId: 'fixture-sponsor-create-id' };
    core.store.db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES(?,?,'TopicSponsor','dispatched')")
        .run(invocation.invocationId, caller.id);
    const newTopic = { command: 'CreateTopic', maid: 'peer-agent', topic_name: 'Atomic sponsor fixture', initial_message: 'Initial message.' };
    const count = () => core.store.db.prepare("SELECT count(*) n FROM core_topics WHERE owner_id='peer-agent'").get().n;
    const before = count();
    const originalAdmit = core.store.admit.bind(core.store);
    core.store.admit = () => { throw Error('simulated admission failure'); };
    await assert.rejects(core.deliverSponsoredMessage(caller, invocation, newTopic), /simulated admission failure/);
    assert.equal(count(), before);
    core.store.admit = originalAdmit;
    const created = await core.deliverSponsoredMessage(caller, invocation, newTopic);
    assert.equal(count(), before + 1);
    const replayed = await core.deliverSponsoredMessage(caller, invocation, newTopic);
    assert.equal(replayed.result.key, created.result.key);
    const unread = await core.deliverSponsoredMessage(caller, invocation, {
        command: 'CheckUnreadMessages', maid: 'peer-agent'
    });
    assert(unread.result.unread_topics.some(topic => topic.topic_id === created.result.key));
    const owned = await core.deliverSponsoredMessage(caller, invocation, {
        command: 'CheckTopicOwnership', maid: 'peer-agent', topic_id: created.result.key
    });
    assert.equal(owned.result.is_owner, true);
    const failedFlowlock = await core.deliverSponsoredMessage(caller, invocation, {
        ...newTopic, command: 'CreateFlowlockTopic', topic_name: 'Other operation'
    }).catch(error => error);
    assert.equal(failedFlowlock.code, 'REQUEST_ID_REUSED');
    const flowlockInvocation = { invocationId: 'fixture-flowlock-create-id' };
    core.store.db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES(?,?,'TopicSponsor','dispatched')")
        .run(flowlockInvocation.invocationId, caller.id);
    const flowlock = await core.deliverSponsoredMessage(caller, flowlockInvocation, {
        ...newTopic, command: 'CreateFlowlockTopic', topic_name: 'Sponsored Flowlock fixture',
        flowlock_heartbeat: '60', flowlock_prompt: 'Continue later.'
    });
    assert.equal(core.runner.flowlock.state(flowlock.result.key).active, false);

    assert.equal(count(), before + 2);
    core.store.db.prepare("UPDATE works SET status='completed' WHERE id=?").run(caller.id);
    core.runner.activateSponsored(caller);
    assert.equal(core.runner.flowlock.state(flowlock.result.key).active, true);
    core.runner.flowlock.control(core.topic(core.liveActor(caller.principal), f.workspace, flowlock.result.key, 'execute'),
        caller.principal, { action: 'stop', requestId: 'stop-sponsored-flowlock-fixture' });
    core.runner.activateSponsored(caller);
    assert.equal(core.runner.flowlock.state(flowlock.result.key).active, false);


    provider.setReply((_body, response) => response.end(JSON.stringify({
        choices: [{ message: { role: 'assistant',
            content: block.replace(descriptor.topicId, 'other-source-topic') }, finish_reason: 'stop' }]
    })));
    const reopened = await f.desktop('A');
    const rejected = await reopened.runtime.prepareSharedSend({ descriptor, serverSession: true,
        message: { id: 'core-sponsor-spoof', role: 'user', content: 'Attempt delivery with an unrelated source.', attachments: [] } });
    await wait(() => ['failed', 'review_required'].includes(core.store.work(rejected.serverSession.executionId)?.status),
        'mismatched source cannot deliver');
    assert.equal(core.store.db.prepare('SELECT count(*) AS n FROM works WHERE conversation_id=?').get(peer.key).n, 1);
    await reopened.close();
});

test('Core Flowlock schedules one native continuation after the initiating desktop closes', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { core } = f;
    const { route, descriptor } = await f.define({ config: fixtureConfig });
    let inputCount = 0;
    provider.setReply((body, response) => {
        inputCount++;
        const output = inputCount === 1
            ? 'Initial reply.\n[[Flowlock::Start]]\n[[Flowlock::NextHeartbeat::1]]\n[[Flowlock::NextPrompt]]CORE_HEARTBEAT[[/Flowlock::NextPrompt]]'
            : 'Final reply.\n[[Flowlock::Stop]]';
        response.end(JSON.stringify({ choices: [{ message: { content: output }, finish_reason: 'stop' }] }));
    });
    const desktop = await f.desktop('A');
    const phone = await f.mobile();
    const first = await desktop.runtime.prepareSharedSend({ descriptor, serverSession: true,
        message: { id: 'core-flowlock-parent', role: 'user', content: 'Start the bounded fixture.', attachments: [] } });
    await desktop.close();
    await wait(() => core.store.work(first.serverSession.executionId)?.status === 'completed', 'initial Flowlock turn');
    const state = await phone.call(route + '/works');
    assert.equal(state.flowlock.active, true);
    await phone.call(route + '/flowlock', { action: 'stop', requestId: 'unowned-flowlock-stop' }, 403);
    await wait(() => core.store.db.prepare("SELECT count(*) AS n FROM works WHERE status='completed'").get().n === 2, 'headless Flowlock continuation');
    assert.equal((await phone.call(route + '/works')).flowlock.active, false);
    assert.equal(provider.calls.length, 2);
    assert.match(JSON.stringify(provider.calls[1].messages.at(-1)), /CORE_HEARTBEAT/);
    assert.equal((await phone.call(route + '/messages')).messages.length, 4);
});

test('Core never commits a client-owned FC response as its Work final', async t => {
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const f = await coreFixture(t, chat);
    const phone = await f.mobile();
    const call = { id: 'fixture_client_call', type: 'function',
        function: { name: 'fixture_client_only', arguments: '{}' } };
    provider.setReply((body, res) => {
        const content = 'unfinished assistant prefix';
        if (body.stream) {
            const delta = { content, tool_calls: [{ index: 0, ...call }] };
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
        } else {
            res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content, tool_calls: [call] }, finish_reason: 'tool_calls' }] }));
        }
    });
    for (const streamOutput of [true, false]) {
        const { key, route } = await f.define({ topicId: 'fc-' + streamOutput, config: { ...fixtureConfig, streamOutput } });
        const { workId } = await phone.call(route + '/send', { requestId: 'client-fc-' + streamOutput, text: 'fixture input' }, 202);
        await wait(() => f.core.store.work(workId).status === 'failed', 'unsettled client FC');
        assert.equal(f.core.store.work(workId).reply_message_id, null);
        assert.equal(f.core.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND role='assistant'").get(key).n, 0);
        assert.equal(f.core.store.db.prepare('SELECT COUNT(*) AS n FROM work_invocations WHERE work_id=?').get(workId).n, 0);
    }
    assert.equal(provider.calls.length, 2);
});

test('a provider-marked malformed FC cannot dispatch a Core tool or commit a reply', async t => {
    const previous = process.env.VCP_FC_DEBUG;
    process.env.VCP_FC_DEBUG = 'true';
    t.after(() => {
        if (previous === undefined) delete process.env.VCP_FC_DEBUG;
        else process.env.VCP_FC_DEBUG = previous;
    });
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const f = await coreFixture(t, chat);
    const phone = await f.mobile();
    const tool = { id: 'malformed-id', type: 'function',
        function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'Fixture' }) } };
    provider.setReply((_body, res) => res.end(JSON.stringify({ choices: [{
        index: 0, message: { role: 'assistant', content: 'unfinished', tool_calls: [tool] },
        finish_reason: 'stop', native_finish_reason: 'MALFORMED_FUNCTION_CALL'
    }] })));
    const { key, route } = await f.define({ config: { ...fixtureConfig, streamOutput: false } });
    const { workId } = await phone.call(route + '/send', { requestId: 'malformed-owned-fc', text: 'fixture input' }, 202);
    await wait(() => f.core.store.work(workId).status === 'failed', 'malformed native tool result');
    assert.equal(provider.calls.length, 1);
    assert.equal(provider.calls[0].tools[0].function.name, 'vcptools');
    assert.equal(f.core.store.work(workId).reply_message_id, null);
    assert.equal(f.core.store.db.prepare('SELECT COUNT(*) AS n FROM work_invocations WHERE work_id=?').get(workId).n, 0);
    assert.equal(f.core.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND role='assistant'").get(key).n, 0);
});

test('single reply regeneration and desktop branching use the Core ledger and existing routes', async t => {
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const f = await coreFixture(t, chat);
    const { route, key, descriptor } = await f.define({ config: fixtureConfig });
    const phone = await f.mobile();
    const desktop = await f.desktop();
    const finish = (res, content) => res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    provider.setReply((_body, res) => finish(res, 'Original Core reply'));
    const original = await phone.call(route + '/send', { requestId: 'original-rerun', text: 'One real prompt.' }, 202);
    await wait(() => f.core.store.work(original.id)?.status === 'completed', 'first reply');
    const initial = await phone.call(route + '/messages');
    const target = initial.messages[1];
    const branch = await desktop.runtime.prepareSharedSend({
        descriptor, kind: 'branch', name: 'Desktop ledger branch',
        targetMessage: initial.messages[0], message: { id: 'fixture-desktop-branch' }
    });
    assert.equal(branch.handled, true);
    const branchDescriptor = { ...descriptor, topicId: branch.topicId };
    const branchHistory = await desktop.runtime.coreSingle.history(branchDescriptor);
    assert.deepEqual(branchHistory.history.map(m => m.content), ['One real prompt.']);

    const redoRoute = route + '/messages/' + target.id + '/redo';
    assert.equal((await phone.call(redoRoute, { requestId: 'stale-rerun', revision: 999 }, 409)).error.code, 'MESSAGE_REVISION_CONFLICT');
    let upstream;
    provider.setReply((_body, res) => { upstream = res; });
    const prep = await desktop.runtime.prepareSharedSend({
        descriptor, kind: 'regenerate', targetMessage: target,
        redoAuthorityStamp: desktop.runtime.captureRedoAuthority().stamp,
        message: { id: 'fixture-desktop-regen' }
    });
    assert.equal(prep.coreRegenerated, true);
    await wait(() => upstream, 'regeneration dispatch');
    assert.deepEqual((await phone.call(route + '/messages')).messages.map(m => m.id), initial.messages.map(m => m.id));
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1)), /Original Core reply/);
    assert.match(JSON.stringify(provider.calls.at(-1)), /One real prompt\./);
    assert.equal((await phone.call(route + '/send', { requestId: 'busy-rerun', text: 'Do not race.' }, 409)).error.code, 'CORE_REGENERATION_IN_PROGRESS');
    finish(upstream, 'Replacement Core reply');
    await wait(() => f.core.store.work(prep.workId)?.status === 'completed', 'regeneration settles');
    const replacement = await phone.call(route + '/messages');
    assert.deepEqual(replacement.messages.map(m => m.content), ['One real prompt.', 'Replacement Core reply']);
    assert.equal(replacement.messages[0].id, initial.messages[0].id);
    assert.notEqual(replacement.messages[1].id, target.id);
    assert.equal(f.core.store.db.prepare('SELECT deleted FROM messages WHERE id=?').get(target.id).deleted, 1);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM messages WHERE conversation_id=? AND role='user'").get(key).n, 1);

    provider.setReply((_body, res) => { res.writeHead(400); res.end('{}'); });
    const fresh = replacement.messages[1];
    const failed = await phone.call(route + '/messages/' + fresh.id + '/redo', { requestId: 'phone-rerun-failure', revision: fresh.revision }, 202);
    await wait(() => ['failed','review_required'].includes(f.core.store.work(failed.id)?.status), 'failed regeneration settles');
    assert.deepEqual((await phone.call(route + '/messages')).messages, replacement.messages);
});

test('Core compacts a selected prefix and keeps a concurrently edited tail on a second desktop', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { core } = f;
    const { route, descriptor } = await f.define({ config: fixtureConfig });
    const a = await f.desktop('A'), b = await f.desktop('B'), phone = await f.mobile();
    let pending;
    provider.setReply((body, res) => {
        if (body.model === 'floor-summary') { pending = res; return; }
        res.end(JSON.stringify({choices:[{message:{content:'tail-after-selected'},finish_reason:'stop'}]}));
    });
    const input = await phone.call(route + '/send', {requestId:'floor-source', text:'SELECTED-PREFIX'}, 202);
    await wait(() => core.store.work(input.id)?.status === 'completed', 'turn completed');
    const settings = {enableContextCompaction:true, contextCompactionModel:'floor-summary'};
    const client = a.runtime.coreSingle;
    const original = await client.history(descriptor);
    const last = original.history.at(-1);
    const {createContextCompactionService} = await import(CHAT+'/modules/chat/contextCompactionService.js');
    const ui = createContextCompactionService({
        historyMutationAuthority:{mutate(){assert.fail('must not publish locally');}},
        getExecutionAuthority:()=>({success:true,kind:'shared',core:true}),
        sharedCompaction:{coreCompact:args=>client.compact(args.descriptor,args.settings,args.requestId,args.throughMessageId)}
    });
    const value = ui.compact({scope:descriptor,history:original.history,settings,throughMessageId:input.messageId});
    await wait(()=>pending,'selected model input');
    const sent=JSON.stringify(provider.calls.at(-1).messages);
    assert.match(sent,/SELECTED-PREFIX/);
    assert.doesNotMatch(sent,/tail-after-selected/);
    await phone.call(route+'/messages/'+last.id,{requestId:'floor-tail-edit',revision:last.revision,text:'kept-tail'});
    pending.setHeader('Content-Type','text/event-stream');
    pending.end('data: '+JSON.stringify({choices:[{delta:{content:'PREFIX-CHECKPOINT'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
    const result=await value;
    const expected=[input.messageId,result.message.id,last.id];
    assert.deepEqual(result.history.map(m=>m.id),expected);
    const second=await b.runtime.coreSingle.history(descriptor);
    assert.deepEqual(second.history.map(m=>m.id),expected);
    assert.equal(second.history.at(-1).content,'kept-tail');
    assert.equal(second.history[1].contextCompaction.checkpoint,'PREFIX-CHECKPOINT');
    await assert.rejects(client.compact(descriptor,settings,'floor-missing','absent'), {code:'COMPACTION_FLOOR_MISSING'});
    assert.equal(provider.calls.filter(row=>row.model==='floor-summary').length,1);
});
