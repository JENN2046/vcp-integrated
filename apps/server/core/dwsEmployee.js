'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { createHash, randomUUID } = require('node:crypto');
const { localTopicKey } = require('./localWorkspace');
const { failure } = require('./store');
const { projectPreview } = require('../modules/nativeStickers');
const { MAX_FILE } = require('../Plugin/NativeSync/mobile/attachments');
const { childResult, maxEnvelope } = require('../modules/dwsCliProcess');

const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const identifier = value => typeof value === 'string' && value.length <= 512 && /^[^\s\u0000-\u001f]+$/.test(value);
const messages = new Map([
    ['user_im_message_receive_o2o_all', 'direct'],
    ['user_im_message_receive_o2o', 'direct'],
    ['user_im_message_receive_at', 'group']
]);

function dwsEmployeeConfig(env) {
    if (!env.VCP_DWS_EMPLOYEE) return null;
    const { VCP_DWS_EMPLOYEE: agentUuid, VCP_DWS_EMPLOYEE_PROFILE: profile,
        VCP_DWS_KAKA_OWNER: owner, VCP_DWS_KAKA_SEED: seed, VCP_DWS_BINARY: binary,
        VCP_DWS_CONFIG_DIR: configDir, VCP_DWS_SOCKET: socket,
        VCP_DWS_CORE_STORAGE_ID: storageId, VCP_DWS_RESOURCE_GRANTS_FILE: grantFile } = env;
    if (![agentUuid, profile, owner, storageId].every(identifier) || !/^local_[a-f0-9]{64}$/.test(seed || '') ||
        grantFile && !path.isAbsolute(grantFile) || ![binary, configDir, socket].every(value => value && path.isAbsolute(value)) || process.platform === 'win32') {
        throw failure('DWS_CONFIG_INVALID');
    }
    return { agentUuid, profile, owner, seed, binary, configDir, socket, storageId, grantFile };
}

class DwsEmployee {
    constructor(core, config) {
        this.core = core;
        this.config = config;
        const { store, workspace } = core;
        if (config.storageId !== store.storageId) throw failure('CORE_DATABASE_IDENTITY_MISMATCH');
        this.id = digest(workspace, config.agentUuid, config.profile);
        this.inflight = new Set();
        this.media = new Set();
        this.observers = new Map();
        store.db.exec(`CREATE TABLE IF NOT EXISTS core_external_bindings (
            id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, revision INTEGER NOT NULL,
            revoked INTEGER NOT NULL DEFAULT 0
        )`);
    }

    get db() { return this.core.store.db; }
    get binding() { return this.db.prepare('SELECT * FROM core_external_bindings WHERE id=?').get(this.id); }

    authority(work) {
        const identity = JSON.parse(work.frozen_config_json).externalActor;
        if (identity?.binding !== this.id) return undefined;
        const binding = this.binding;
        if (binding && (binding.revoked || binding.revision !== identity.revision || binding.owner_id !== this.config.owner)) return false;
        try { this.core.local.row(this.core.workspace, work.conversation_id); }
        catch (error) { if (error.status === 404) return false; throw error; }
        return binding && this.bindingState(binding.revision);
    }

    get profileHash() { return createHash('sha256').update(this.config.profile).digest('hex'); }

    get bindingFile() { return path.join(this.config.configDir, 'digital-employees', this.profileHash + '.json'); }

    guardExists() {
        const guard = path.join(path.dirname(this.bindingFile), 'employee-' + this.profileHash, 'lease-guard.json');
        try { fs.lstatSync(guard); return true; } catch (error) { return error.code !== 'ENOENT'; }
    }

    bindingState(revision) {
        const file = this.bindingFile;
        let receipt;
        try { receipt = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
        if (receipt.agentUuid !== this.config.agentUuid || receipt.dwsProfile !== this.config.profile ||
            receipt.channel !== 'dsh' || !identifier(receipt.runtimeBindingId)) return undefined;
        if (receipt.bindingRevision > revision || receipt.bindingState === 'unbound' && receipt.bindingRevision === revision) return false;
        if (receipt.bindingState !== 'bound' || receipt.bindingRevision !== revision) return undefined;
        return this.verifiedRevision === revision ? true : undefined;
    }

    actor(identity) {
        const sourceId = 'dws:' + digest(identity.binding, identity.revision, identity.surface, identity.conversation);
        const nativeTopic = 'dws_' + sourceId.slice(4);
        return { kind: 'dws', principal: 'dws:' + digest(sourceId, identity.sender), identity, sourceId, nativeTopic,
            topicKey: localTopicKey('agent', this.config.owner, nativeTopic) };
    }

    acceptedActor(work) {
        if (this.authority(work) !== true) return null;
        const actor = this.actor(JSON.parse(work.frozen_config_json).externalActor);
        return actor.principal === work.principal && actor.topicKey === work.conversation_id ? actor : null;
    }

    liveActor(principal) {
        const work = this.db.prepare('SELECT * FROM works WHERE principal=? ORDER BY rowid DESC LIMIT 1').get(principal);
        const actor = work && this.acceptedActor(work);
        if (!actor) throw failure(work && this.authority(work) === undefined ? 'WORK_AUTHORITY_PENDING' : 'WORK_AUTHORITY_REVOKED',
            work && this.authority(work) === undefined ? 503 : 403);
        return actor;
    }

    assertActor(actor) {
        const binding = this.binding;
        if (!binding || binding.revoked || binding.revision !== actor.identity.revision ||
            binding.owner_id !== this.config.owner || actor.identity.binding !== this.id) throw failure('WORK_AUTHORITY_REVOKED', 403);
        const state = this.bindingState(binding.revision);
        if (state === false) throw failure('WORK_AUTHORITY_REVOKED', 403);
        if (state !== true) throw failure('WORK_AUTHORITY_PENDING', 503);
    }

    resources(actor) {
        this.assertActor(actor);
        if (!this.config.grantFile) return this.config.resources || {};
        const fd = fs.openSync(this.config.grantFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
                (stat.mode & 0o077) !== 0 || stat.size > 65536) throw failure('DWS_GRANTS_INVALID', 403);
            const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
            if (value.binding !== this.id || value.revision !== actor.identity.revision || !value.resources ||
                Object.values(value.resources).some(names => !Array.isArray(names) || names.some(name => typeof name !== 'string'))) {
                throw failure('DWS_GRANTS_INVALID', 403);
            }
            return value.resources;
        } finally { fs.closeSync(fd); }
    }

    seed() {
        const { owner, seed } = this.config;
        const source = this.core.local.row(this.core.workspace, seed);
        const topic = this.core.topic(this.core.local.actor, this.core.workspace, seed, 'execute');
        const config = this.core.configuration(topic);
        if (source.owner_type !== 'agent' || source.owner_id !== owner || !this.core.local.ownerRecord('agent', owner) ||
            config?.promptPolicy !== 'native-alias-snapshot' || config.agentAlias !== 'Kaka') {
            throw failure('DWS_KAKA_OWNER_REQUIRED', 403);
        }
        return this.core.local.definition(source).config;
    }

    async ingest(event) {
        if (!this.accepting || !messages.has(event?.type) || event.sender_open_dingtalk_id === this.selfId) return;
        const { message_id: message, conversation_id: conversation, sender_open_dingtalk_id: sender } = event;
        if (![message, conversation, sender, event.event_id].every(identifier) ||
            typeof event.content !== 'string' || !event.content.trim() || event.content.length > 12000) throw failure('DWS_EVENT_INVALID', 400);
        const surface = messages.get(event.type);
        const actor = this.actor({ binding: this.id, revision: this.verifiedRevision, surface, conversation, sender: digest(sender) });
        const requestId = 'dws_' + digest(this.id, surface, conversation, message);
        const quote = event.quoted_message;
        const forwards = Array.isArray(event.forward_messages) ? event.forward_messages.slice(0, 20) : [];
        const body = quote || forwards.length ? JSON.stringify({
            message: event.content,
            ...(quote && { quote: { sender: quote.sender, content: quote.content ?? '[引用正文不可用]' } }),
            ...(forwards.length && { forwarded: forwards.map(entry => ({ sender: entry.sender, content: entry.content })) })
        }) : event.content;
        const speakerName = typeof event.sender === 'string'
            ? Array.from(event.sender.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()).slice(0, 80).join('') : '';
        const externalSpeaker = surface === 'group' ? {
            id: 'dws_' + actor.identity.sender.slice(0, 24),
            name: speakerName || '钉钉群成员'
        } : null;
        const source = { conversation, message, digest: digest(sender, body, quote?.conversation_id, quote?.message_id) };
        const prior = () => {
            const row = this.db.prepare('SELECT * FROM works WHERE request_id=? AND external_source_json IS NOT NULL').get(requestId);
            if (!row) return null;
            if (row.principal !== actor.principal || JSON.parse(row.external_source_json).digest !== source.digest) {
                throw failure('DWS_EVENT_CONFLICT', 409);
            }
            return row;
        };
        this.assertActor(actor);
        const existing = prior();
        if (existing) { this.observe(existing); return existing.id; }
        this.core.store.transaction(() => {
            this.assertActor(actor);
            const config = this.seed();
            if (!this.db.prepare('SELECT 1 FROM core_topics WHERE id=?').get(actor.topicKey)) {
                this.core.local.insertTopic(actor, 'agent', this.config.owner, actor.nativeTopic, 'DWS 会话', config, Date.now());
            }
        });
        const authorize = () => {
            if (!this.accepting) throw failure('DWS_INGRESS_PAUSED', 503);
            this.seed();
            return this.core.topic(actor, this.core.workspace, actor.topicKey, 'execute');
        };
        const topic = authorize();
        const attachments = await this.attachImages(event, actor, requestId);
        const duplicate = prior();
        if (duplicate) { this.observe(duplicate); return duplicate.id; }
        try {
            const receipt = await this.core.send(topic, actor.principal, { requestId, text: body, attachments }, authorize, actor, { externalSource: source, externalSpeaker });
            this.observe(this.core.store.work(receipt.workId));
            return receipt.workId;
        } catch (error) {
            const concurrent = prior();
            if (!concurrent) throw error;
            this.observe(concurrent);
            return concurrent.id;
        }
    }

    async attachImages(event, actor, requestId) {
        const refs = new Map();
        const collect = (text, conversation, message) => {
            if (typeof text !== 'string') return;
            for (const [, id] of text.matchAll(/\[(?:图片消息|图片)\]\(mediaId=([^\s)]+)\)/g)) {
                if (![id, conversation, message].every(identifier)) throw failure('DWS_MEDIA_UNAVAILABLE', 422);
                refs.set(digest(id, conversation, message), { id, conversation, message });
            }
        };
        collect(event.content, event.conversation_id, event.message_id);
        const quote = event.quoted_message;
        if (quote) collect(quote.content, quote.conversation_id, quote.message_id);
        for (const entry of event.forward_messages || []) collect(entry.content, event.conversation_id, event.message_id);
        if (refs.size > 4) throw failure('DWS_MEDIA_UNAVAILABLE', 422);
        if (!refs.size) return [];
        const directory = await fsp.mkdtemp(path.join(path.dirname(this.config.socket), 'media-'));
        const uploads = [];
        try {
            for (const [key, ref] of refs) {
                const file = path.join(directory, key);
                await this.call(['chat', 'message', 'download-media', '--type', 'mediaId', '--resource-id', ref.id,
                    '--message-id', ref.message, '--open-conversation-id', ref.conversation, '--output', file]);
                this.assertActor(actor);
                const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
                let bytes;
                try {
                    const stat = await handle.stat();
                    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > MAX_FILE) throw failure('DWS_MEDIA_UNAVAILABLE', 422);
                    bytes = await handle.readFile();
                } finally { await handle.close(); }
                const store = this.core.attachments;
                const hash = createHash('sha256').update(bytes).digest('hex');
                const { format } = await require('sharp')(bytes).metadata();
                const extension = { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp' }[format];
                if (!extension) throw failure('DWS_MEDIA_UNAVAILABLE', 422);
                this.assertActor(actor);
                const spec = store.begin(actor.principal, actor.topicKey, {
                    requestId: digest(requestId, key, hash), name: 'DWS图片.' + extension, size: bytes.length, expectedHash: hash
                });
                for (let offset = spec.offset; offset < bytes.length; offset += spec.chunkSize) {
                    store.chunk(actor.principal, actor.topicKey, spec.uploadId, { offset,
                        data: bytes.subarray(offset, offset + spec.chunkSize).toString('base64') });
                }
                const result = await store.finish(actor.principal, actor.topicKey, spec.uploadId);
                if (!result.type?.startsWith('image/')) throw failure('DWS_MEDIA_UNAVAILABLE', 422);
                if (!uploads.includes(spec.uploadId)) uploads.push(spec.uploadId);
            }
            return uploads;
        } finally { await fsp.rm(directory, { recursive: true, force: true }); }
    }

    observe(work) {
        if (!work || this.observers.has(work.id)) return;
        const finish = () => {
            const row = this.core.store.work(work.id);
            if (!['completed', 'failed', 'cancelled', 'review_required', 'review_released'].includes(row?.status)) return;
            this.observers.get(work.id)?.();
            this.observers.delete(work.id);
            if (row.status === 'completed' && this.accepting) {
                const sending = this.deliver(row).catch(() => {});
                this.inflight.add(sending);
                sending.finally(() => this.inflight.delete(sending));
            }
        };
        this.observers.set(work.id, this.core.runner.observe(work.conversation_id, (type, value) => {
            if (type === 'work_state' && value.workId === work.id) finish();
        }));
        finish();
    }

    async deliver(work) {
        if (!this.accepting || !this.transportReady || !this.acceptedActor(work) || !work.external_source_json) return;
        const reply = this.db.prepare(`SELECT content FROM messages WHERE id=? AND conversation_id=?
            AND source_work_id=? AND role='assistant' AND deleted=0`).get(work.reply_message_id, work.conversation_id, work.id);
        const text = projectPreview(reply?.content).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        if (!text.trim()) return;
        const { conversation, message } = JSON.parse(work.external_source_json);
        const key = digest(work.request_id).slice(0, 32);
        const save = value => JSON.stringify({ key, ...value });
        const claim = this.db.prepare(`UPDATE works SET external_delivery_json=?
            WHERE id=? AND status='completed' AND external_delivery_json IS NULL`).run(save({ state: 'dispatching' }), work.id);
        if (!claim.changes) return;
        let result = { state: 'unknown' };
        try {
            const value = await this.call(['chat', '+messages-reply', '--group', conversation, '--message-id', message,
                '--content', '-', '--body-stdin', '--wait-delivery', '--employee-context', JSON.stringify({
                    agentUuid: this.config.agentUuid, channel: 'dsh', bindingRevision: this.verifiedRevision }),
                '--idempotency-key', key, '--yes'], text);
            if (value.conversationId === conversation && value.idempotencyKey === key && identifier(value.openMessageId)) {
                result = { state: value.deliveryStatus === 'delivered' ? 'confirmed' : 'unknown', messageId: value.openMessageId };
            }
        } finally {
            this.db.prepare(`UPDATE works SET external_delivery_json=?
                WHERE id=? AND json_extract(external_delivery_json,'$.state')='dispatching'`).run(save(result), work.id);
        }
    }

    async verifyBinding(revision, starting = true) {
        const capabilities = await this.call(['dingtalk-tag', 'channel', 'capabilities', '--channel', 'dsh']);
        if (capabilities.protocolVersion !== 1 || !capabilities.capabilities?.chatDelivery ||
            !capabilities.capabilities.bindingAccessPolicy) throw failure('DWS_PROTOCOL_UNAVAILABLE', 503);
        const binding = await this.call(['dingtalk-tag', 'channel', 'binding', '--channel', 'dsh', '--stdin'],
            JSON.stringify({ agentUuid: this.config.agentUuid, bindingRevision: revision }));
        if (binding.agentUuid !== this.config.agentUuid || binding.dwsProfile !== this.config.profile ||
            binding.bindingRevision !== revision || binding.channel !== 'dsh' || binding.bindingState !== 'bound' ||
            (starting && binding.desiredState !== 'running') || binding.accessPolicy !== 'platform' ||
            !identifier(binding.selfOpenDingTalkId)) throw failure('DWS_BINDING_UNVERIFIED', 503);
        return binding;
    }

    status(revision) {
        const unknown = this.leaseUnknown || !this.instance && this.guardExists();
        const released = !this.worker && !this.lease && !this.starting && !this.stopping && !unknown;
        const runtimeState = unknown ? 'unknown' : this.stopping || (!this.worker && !this.starting && this.lease)
            ? 'stopping' : this.starting ? 'starting' : this.worker ? 'running' : 'stopped';
        return { protocolVersion: 1, agentUuid: this.config.agentUuid, dwsProfile: this.config.profile,
            bindingRevision: revision, runtimeInstanceId: this.instance || '',
            runtimeState, released,
            prepared: Boolean(this.binding && !this.binding.revoked),
            transportReady: Boolean(this.worker && this.transportReady),
            executorReady: Boolean(this.worker && this.verifiedRevision === revision),
            observedAt: new Date().toISOString() };
    }

    async control(input, operation) {
        const { agentUuid, dwsProfile, bindingRevision: revision } = input;
        if (input.protocolVersion !== 1 || agentUuid !== this.config.agentUuid || dwsProfile !== this.config.profile ||
            !Number.isSafeInteger(revision) || revision < 1) throw failure('DWS_CONTROL_INVALID', 400);
        if (operation === 'register') {
            if (input.schemaVersion !== 1 || !identifier(input.operatorOpenDingTalkId)) throw failure('DWS_CONTROL_INVALID', 400);
            this.seed();
            await this.verifyBinding(revision, false);
            const previous = this.binding;
            if (previous && (previous.owner_id !== this.config.owner || previous.revision > revision ||
                (previous.revision === revision && previous.revoked) ||
                (previous.revision < revision && !this.status(previous.revision).released))) {
                throw failure('DWS_BINDING_CONFLICT');
            }
            this.db.prepare(`INSERT INTO core_external_bindings (id,owner_id,revision) VALUES(?,?,?)
                ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, revoked=0`).run(this.id, this.config.owner, revision);
            this.core.runner.recoverExternal();
            return { status: !previous ? 'created' : revision === previous.revision ? 'unchanged' : 'updated' };
        }
        if (operation !== 'runtime' || this.binding?.revision !== revision) throw failure('DWS_BINDING_UNVERIFIED', 503);
        switch (input.action) {
            case 'prepare':
            case 'status':
                break;
            case 'start':
                if (!this.starting && this.status(revision).released && !this.closing && !this.binding.revoked) {
                    this.starting = this.start(revision).finally(() => { this.starting = null; });
                }
                await this.starting;
                break;
            case 'stop':
                await this.stop();
                break;
            case 'release':
                await this.stop();
                // DWS releases the host *before* the platform unbind. The
                // later official binding receipt is the revocation evidence.
                break;
            default: throw failure('DWS_CONTROL_INVALID', 400);
        }
        return this.status(revision);
    }

    async start(revision) {
        const binding = await this.verifyBinding(revision);
        this.seed();
        this.instance = randomUUID();
        const lease = this.child(['dingtalk-tag', 'connect', '--channel', 'dsh', '--agent-uuid', this.config.agentUuid,
            '--local-lease', '--binding-revision', String(revision), '--runtime-instance-id', this.instance, '--yes', '--format', 'json']);
        this.lease = lease;
        lease.stdin.on('error', () => {});
        let releaseOutput = '';
        lease.stdout.setEncoding('utf8');
        lease.stdout.on('data', chunk => {
            releaseOutput += chunk;
            if (Buffer.byteLength(releaseOutput) > maxEnvelope) lease.kill();
        });
        const leased = this.waitForLease(lease);
        this.leaseExit = new Promise(resolve => {
            lease.once('error', () => resolve(-1));
            lease.once('close', code => {
                if (!this.releasing) {
                    this.leaseUnknown = true;
                    this.accepting = false;
                    this.verifiedRevision = undefined;
                    this.worker?.kill();
                }
                let confirmed = false;
                try {
                    const envelope = JSON.parse(releaseOutput);
                    const result = envelope.data ?? envelope;
                    confirmed = envelope.ok !== false && result.status === 'released' &&
                        result.agentUuid === this.config.agentUuid && result.dwsProfile === this.config.profile;
                } catch {}
                resolve(code === 0 && confirmed ? 0 : 1);
            });
        });
        try {
            await leased;
            if (this.closing) throw failure('HOST_DRAINING', 503);
            this.selfId = binding.selfOpenDingTalkId;
            this.verifiedRevision = revision;
            this.transportReady = false;
            const worker = this.child(['event', 'consume', 'user_im_message_receive_o2o_all', 'user_im_message_receive_at', '--flatten', '--format', 'ndjson']);
            this.worker = worker;
            worker.stdin.on('error', () => {});
            this.workerExit = new Promise(resolve => {
                worker.once('error', () => {});
                worker.once('close', () => {
                    if (this.worker === worker) {
                        this.transportReady = false;
                        this.accepting = false;
                        this.worker = null;
                        // Drain this instance and settle the original lease. A dead
                        // Consumer alone says nothing about accepted Work authority.
                        this.stop().catch(error => console.warn('[DWS employee] Consumer cleanup failed', error.code || error.name));
                    }
                    resolve();
                });
            });
            const stderr = createInterface({ input: worker.stderr });
            let reportReady;
            const ready = new Promise(resolve => { reportReady = resolve; });
            stderr.on('line', line => {
                if (this.worker !== worker || !line.startsWith('[event] transport ') || line.length > maxEnvelope) return;
                try {
                    const value = JSON.parse(line.slice('[event] transport '.length));
                    this.transportReady = value.observed === true && ['connected', 'idle'].includes(value.state);
                    if (this.transportReady) reportReady();
                } catch { this.transportReady = false; }
            });
            this.accepting = true;
            const stdout = createInterface({ input: worker.stdout });
            stdout.on('line', line => {
                if (this.worker !== worker || !this.accepting) return;
                if (line.length > maxEnvelope || this.media.size >= 32) {
                    worker.kill();
                    return;
                }
                let event;
                try { event = JSON.parse(line); } catch { return; }
                const ingestion = this.ingest(event).catch(error => {
                    console.warn('[DWS employee] event failed', error.code || error.name);
                });
                this.media.add(ingestion);
                ingestion.finally(() => this.media.delete(ingestion));
            });
            this.core.runner.recoverExternal();
            const timer = setTimeout(reportReady, 4000);
            timer.unref();
            await Promise.race([ready, this.workerExit]);
            clearTimeout(timer);
        } catch (error) {
            await this.stopResources();
            throw error;
        }
    }

    waitForLease(lease) {
        return new Promise((resolve, reject) => {
            const lines = createInterface({ input: lease.stderr });
            const timer = setTimeout(() => {
                lease.kill();
                reject(failure('DWS_LEASE_UNCONFIRMED', 503));
            }, 12000);
            timer.unref();
            const fail = () => { clearTimeout(timer); reject(failure('DWS_LEASE_UNCONFIRMED', 503)); };
            lease.once('error', fail);
            lease.once('close', fail);
            lines.on('line', line => {
                if (line === '[employee] leased') { clearTimeout(timer); resolve(); }
            });
        });
    }

    stop() {
        if (!this.stopping) {
            this.stopping = Promise.resolve(this.starting).catch(() => {}).then(() => this.stopResources())
                .finally(() => { this.stopping = null; });
        }
        return this.stopping;
    }

    async stopResources() {
        this.accepting = false;
        if (this.worker) {
            this.worker.stdin.end();
            const worker = this.worker;
            const timer = setTimeout(() => worker.kill(), 2000);
            timer.unref();
            await this.workerExit;
            clearTimeout(timer);
            this.worker = null;
        }
        for (const unsubscribe of this.observers.values()) unsubscribe();
        this.observers.clear();
        await Promise.allSettled([...this.media, ...this.inflight]);
        if (this.lease) {
            this.releasing = true;
            this.lease.stdin.end('released\n');
            const lease = this.lease;
            const timer = setTimeout(() => lease.kill(), 3000);
            timer.unref();
            this.leaseUnknown ||= (await this.leaseExit) !== 0;
            clearTimeout(timer);
            this.lease = null;
            this.releasing = false;
        }
    }

    listen() {
        const socket = this.config.socket;
        const directory = path.dirname(socket);
        fs.mkdirSync(directory, { mode: 0o700, recursive: true });
        const stat = fs.lstatSync(directory);
        if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw failure('DWS_IPC_DIRECTORY_UNSAFE');
        this.server = net.createServer({ allowHalfOpen: true }, connection => {
            let data = '';
            connection.setEncoding('utf8');
            connection.setTimeout(31000, () => connection.destroy());
            connection.on('error', () => {});
            connection.on('data', chunk => {
                data += chunk;
                if (Buffer.byteLength(data) > 8192) connection.destroy();
            });
            connection.on('end', async () => {
                try {
                    const { operation, input } = JSON.parse(data);
                    connection.end(JSON.stringify(await this.control(input, operation)));
                } catch (error) { connection.end(JSON.stringify({ error: error.code || 'DWS_CONTROL_FAILED' })); }
            });
        });
        this.server.on('error', error => console.warn('[DWS employee] IPC unavailable', error.code || error.name));
        this.server.listen(socket, () => { fs.chmodSync(socket, 0o600); });
        this.bindingChanged = (current, previous) => {
            if (!this.closing && (current.mtimeMs !== previous.mtimeMs || current.ino !== previous.ino ||
                current.size !== previous.size)) this.core.runner.recoverExternal();
        };
        fs.watchFile(this.bindingFile, { persistent: false, interval: 1000 }, this.bindingChanged);
    }

    beginDrain() {
        this.closing = true;
        this.accepting = false;
    }

    async close() {
        this.beginDrain();
        if (this.bindingChanged) fs.unwatchFile(this.bindingFile, this.bindingChanged);
        await this.stop();
        if (this.server?.listening) await new Promise(resolve => this.server.close(resolve));
    }

    child(args) {
        const { binary, profile, configDir } = this.config;
        return spawn(binary, ['--profile', profile, ...args], { env: {
            PATH: '/usr/bin:/bin', HOME: configDir, DWS_CONFIG_DIR: configDir,
            DWS_KEYCHAIN_DIR: path.join(configDir, 'keychain'), CI: '1', DWS_NO_UPDATE_CHECK: '1',
            ...this.config.childEnv
        }, stdio: ['pipe', 'pipe', 'pipe'] });
    }

    call(args, input) { return childResult(this.child([...args, '--format', 'json']), input); }
}

module.exports = { DwsEmployee, dwsEmployeeConfig };
