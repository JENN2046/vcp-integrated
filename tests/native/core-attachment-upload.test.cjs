'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('GIF originals require valid image bytes, filename and MIME at upload completion', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { key: topicKey } = await f.define({});
    const { core } = f;
    const actor = core.local.actor;
    core.topic(actor, f.workspace, topicKey, 'execute');
    const store = core.attachments;
    const principal = actor.principal;
    const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

    async function upload(bytes, name, type, requestId) {
        const { uploadId } = store.begin(principal, topicKey, {
            requestId, name, type, size: bytes.length, expectedHash: hash(bytes),
        });
        store.chunk(principal, topicKey, uploadId, { offset: 0, data: bytes.toString('base64') });
        return store.finish(principal, topicKey, uploadId);
    }

    for (const version of ['GIF87a', 'GIF89a']) {
        const bytes = Buffer.from(pixel);
        bytes.write(version, 0, 'ascii');
        const result = await upload(bytes, 'pixel.GIF', 'image/gif', 'version_' + version);
        assert.equal(result.type, 'image/gif');
        assert.deepEqual(store.readBlob(result.hash), bytes);
    }
    for (const [bytes, name, type, id] of [
        [pixel, 'pixel.png', 'image/gif', 'bad_extension'],
        [pixel, 'pixel.gif', 'image/jpeg', 'wrong_mime'],
        [pixel.subarray(0, 6), 'truncated.gif', 'image/gif', 'header_only'],
        [Buffer.from('plain text'), 'fake.gif', 'image/gif', 'fake_image'],
    ]) {
        await assert.rejects(upload(bytes, name, type, id), { code: 'ATTACHMENT_TYPE_REJECTED', status: 415 });
    }
});

test('validated audio and video play from the message-bound blob route without sending binaries to the model', async t => {
    const provider = await localProvider(t);
    provider.setReply((_body, res) => res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Fixture playback acknowledged.' }, finish_reason: 'stop' }]
    })));
    const f = await coreFixture(t, host(provider).chat);
    const { route } = await f.define({});
    const other = await f.define({ topicId: 'unrelated' });
    const phone = await f.mobile();
    const wav = Buffer.alloc(60);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(16, 40);
    const box = (kind, payload) => {
        const header = Buffer.alloc(8);
        header.writeUInt32BE(payload.length + 8);
        header.write(kind, 4);
        return Buffer.concat([header, payload]);
    };
    const mp4 = Buffer.concat([
        box('ftyp', Buffer.from('isom\0\0\0\0isom')),
        box('moov', box('trak', Buffer.alloc(8))),
        box('mdat', Buffer.alloc(8))
    ]);

    async function upload(bytes, name, type, requestId, finishStatus = 200) {
        const { uploadId } = await phone.call(route + '/attachments/uploads', {
            requestId, name, type, size: bytes.length, expectedHash: hash(bytes)
        }, 201);
        await phone.call(route + '/attachments/uploads/' + uploadId + '/chunks', { offset: 0, data: bytes.toString('base64') });
        const finished = await phone.call(route + '/attachments/uploads/' + uploadId + '/finish', {}, finishStatus);
        if (finishStatus === 200) assert.equal(finished.hash, hash(bytes));
        return uploadId;
    }

    const audio = await upload(wav, 'voice.wav', 'audio/x-wav', 'fixture_wav');
    const video = await upload(mp4, 'clip.mp4', 'video/mp4', 'fixture_mp4');
    await upload(Buffer.from('<html>Bad media</html>'), 'fake.mp4', 'video/mp4', 'bad_media', 415);
    await upload(wav.subarray(0, 52), 'truncated.wav', 'audio/wav', 'bad_wav_truncated', 415);
    await phone.call(route + '/blob/' + hash(wav), undefined, 404);

    const work = await phone.call(route + '/send', { requestId: 'fixture_media_work', text: 'Load the media at the client.', attachments: [audio, video] }, 202);
    await wait(() => f.core.store.work(work.id)?.status === 'completed', 'media Work settles');
    const upstream = JSON.stringify(provider.calls[0]);
    assert.match(upstream, /voice\.wav.*clip\.mp4/);
    assert.doesNotMatch(upstream, /data:(?:audio|video)|input_audio|video_url/);
    assert.deepEqual(await phone.download(route + '/blob/' + hash(mp4)), mp4);
    await phone.call(other.route + '/blob/' + hash(wav), undefined, 404);
    const range = await f.request('/mobile/api' + route + '/blob/' + hash(wav), {
        headers: { cookie: phone.cookie, range: 'bytes=0-11' }
    });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), 'bytes 0-11/' + wav.length);
    assert.equal(range.headers.get('content-type'), 'audio/wav');
    assert.equal(range.headers.get('content-disposition'), null);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), wav.subarray(0, 12));
    const source = await phone.call(route + '/messages');
    const anchor = source.messages.find(message => message.role === 'user');
    const create = '/core/' + f.workspace + '/topic-creation';
    const branchBody = { name: 'Media branch', sourceKey: route.split('/').at(-1), requestId: 'fixture_media_branch',
        branchFrom: { messageId: anchor.id, revision: anchor.revision } };
    const stale = { ...branchBody, requestId: 'fixture_stale_branch', branchFrom: { ...branchBody.branchFrom, revision: 99 } };
    assert.equal((await phone.call(create, stale, 409)).error.code, 'MESSAGE_REVISION_CONFLICT');
    const branch = await phone.call(create, branchBody);
    assert.equal(branch.copiedMessages, 1);
    assert.deepEqual(await phone.call(create, branchBody), branch);
    const branchRoute = create.replace('/topic-creation', '/' + branch.key);
    const copied = await phone.call(branchRoute + '/messages');
    assert.equal(copied.messages.length, 1);
    assert.notEqual(copied.messages[0].id, anchor.id);
    assert.equal(copied.messages[0].content, anchor.content);
    assert.deepEqual(copied.messages[0].attachments, anchor.attachments);
    assert.deepEqual(await phone.download(branchRoute + '/blob/' + hash(wav)), wav);
    assert.deepEqual(await phone.download(branchRoute + '/blob/' + hash(mp4)), mp4);
    assert.deepEqual((await phone.call(branchRoute + '/works')).works, []);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM core_topics').get().n, 3);
    assert.deepEqual(await phone.call(route + '/messages'), source);

});

test('image input follows provider catalog capabilities for both paired surfaces', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat, { modelCatalog: async () => ({
        status: 200, data: { data: [{ id: 'catalog-vision', architecture: { input_modalities: ['text', 'image'] } }] }
    }) });
    const topic = await f.define({ config: { name: 'Vision fixture', model: 'catalog-vision', systemPrompt: 'Inspect the image.' } });
    const desktop = await f.desktop();
    const phone = await f.mobile();
    const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
    const publish = async (send, requestId) => {
        const started = await send('attachments/uploads', { requestId: requestId + '_upload',
            name: 'pixel.gif', type: 'image/gif', size: bytes.length, expectedHash: hash(bytes) }, 201);
        await send('attachments/uploads/' + started.uploadId + '/chunks', { offset: 0, data: bytes.toString('base64') });
        await send('attachments/uploads/' + started.uploadId + '/finish', {});
        return send('send', { requestId, text: 'Look at the fixture.', attachments: [started.uploadId] }, 202);
    };
    const fromDesktop = await publish((tail, body) => desktop.runtime.send(
        desktop.runtime.coreSingle.route(desktop.runtime.coreSingle.mapping(topic.descriptor), tail), { body }), 'vision-desktop-fixture');
    await wait(() => f.core.store.work(fromDesktop.id)?.status === 'completed', 'desktop visual Work');
    const fromPhone = await publish((tail, body, expected) => phone.call(topic.route + '/' + tail, body, expected || 200),
        'vision-phone-fixture');
    await wait(() => f.core.store.work(fromPhone.id)?.status === 'completed', 'phone visual Work');
    assert.equal(provider.calls.length, 2);
    for (const call of provider.calls) assert.match(JSON.stringify(call.messages), /data:image\/(?:gif|jpeg);base64,/);
});
