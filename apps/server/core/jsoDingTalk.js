'use strict';

const { createHash } = require('node:crypto');
const { addAbortListener } = require('node:events');
const { localTopicKey } = require('./localWorkspace');
const { failure } = require('./store');

const botTopic = '/v1.0/im/bot/messages/get';
const api = 'https://api.dingtalk.com/v1.0';
const kind = 'jso-dingtalk';
const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const wireId = value => typeof value === 'string' && /^[!-~]{1,256}$/.test(value);

function createStream({ clientId, clientSecret, sdk, fetch: request = globalThis.fetch }, receive, signal) {
    if (![clientId, clientSecret].every(wireId) || sdk?.TOPIC_ROBOT !== botTopic ||
        typeof sdk.DWClient !== 'function' || typeof request !== 'function') {
        throw failure('JSO_DINGTALK_STREAM_CONFIG_INVALID');
    }

    const client = new sdk.DWClient({ clientId, clientSecret, subscriptions: [], debug: false, autoReconnect: false });
    let connection;

    async function post(path, body, active, headers) {
        active.throwIfAborted();
        const response = await request(api + path, {
            method: 'POST', redirect: 'error', signal: active,
            headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
        });
        if (!response.ok) throw failure('JSO_DINGTALK_HTTP_FAILED');
        return response.json();
    }

    return {
        start() {
            signal.throwIfAborted();
            if (connection) return connection;
            client.registerCallbackListener(sdk.TOPIC_ROBOT, frame => {
                if (signal.aborted || !client.connected) return;
                return receive(frame, {
                    signal,
                    ack(envelopeId, active) {
                        active.throwIfAborted();
                        if (!client.connected) throw failure('JSO_DINGTALK_STREAM_DISCONNECTED');
                        client.socketCallBackResponse(envelopeId, { success: true });
                    }
                }).catch(() => {
                    if (!signal.aborted) console.warn('[Core] JSO_DINGTALK_CALLBACK_FAILED');
                });
            });
            connection = Promise.resolve().then(async () => {
                signal.throwIfAborted();
                try { await client.connect(); }
                catch { throw failure('JSO_DINGTALK_STREAM_CONNECT_FAILED'); }
                if (signal.aborted) {
                    if (client.connected) client.disconnect();
                    signal.throwIfAborted();
                }
                // The SDK can resolve connect() on a failed handshake.
                if (!client.connected) throw failure('JSO_DINGTALK_STREAM_CONNECT_FAILED');
            });
            return connection;
        },
        async sendPrivate({ robotCode, userId }, { text }, active) {
            const token = await post('/oauth2/accessToken', { appKey: clientId, appSecret: clientSecret }, active);
            if (!wireId(token?.accessToken)) throw failure('JSO_DINGTALK_TOKEN_MISSING');
            const result = await post('/robot/oToMessages/batchSend', {
                robotCode, userIds: [userId], msgKey: 'sampleText', msgParam: JSON.stringify({ content: text })
            }, active, { 'x-acs-dingtalk-access-token': token.accessToken });
            if (!wireId(result?.processQueryKey) ||
                [result.invalidStaffIdList, result.flowControlledStaffIdList].some(list =>
                    list !== undefined && (!Array.isArray(list) || list.length))) return { state: 'unknown' };
            // processQueryKey identifies API acceptance only.
            return { state: 'accepted', receiptId: result.processQueryKey };
        },
        close() { if (connection) client.disconnect(); }
    };
}

async function callPort(signal, call) {
    signal.throwIfAborted();
    let abort;
    const cancelled = new Promise((_, reject) => {
        abort = addAbortListener(signal, () => reject(signal.reason));
    });
    try {
        return await Promise.race([cancelled, Promise.resolve().then(() => {
            signal.throwIfAborted();
            return call(signal);
        })]);
    } finally {
        abort[Symbol.dispose]();
    }
}

class JsoDingTalk {
    #members = new Map();
    #actors = new Map();
    #stop = new AbortController();
    #stream;
    #deliveries = new Map();

    constructor(core, { owner, seed, corpId, robotCode, chatbotUserId, members, readPlanner, sendPrivate, stream, timeoutMs = 15000 }) {
        const badConfig = () => failure('JSO_DINGTALK_CONFIG_INVALID');
        if (typeof owner !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(owner) ||
            typeof seed !== 'string' || !/^local_[a-f0-9]{64}$/.test(seed) ||
            ![corpId, robotCode, chatbotUserId].every(wireId) || !Array.isArray(members) || !members.length ||
            typeof readPlanner !== 'function' || (stream ? sendPrivate !== undefined : typeof sendPrivate !== 'function') ||
            !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw badConfig();
        this.core = core;
        this.owner = owner;
        this.seed = seed;
        this.robot = Object.freeze({ corpId, robotCode, chatbotUserId });
        this.readPlanner = readPlanner;
        this.timeoutMs = timeoutMs;
        const conversations = new Set();
        const senders = new Set();
        for (const member of members) {
            const { senderStaffId, senderId, conversationId } = member || {};
            if (![senderStaffId, senderId, conversationId].every(wireId) ||
                this.#members.has(senderStaffId) || senders.has(senderId) || conversations.has(conversationId)) throw badConfig();
            senders.add(senderId);
            conversations.add(conversationId);
            const scope = hash([kind, corpId, robotCode, chatbotUserId, senderStaffId, senderId, conversationId]);
            const principal = kind + ':' + scope;
            const topicId = 'ding_' + scope;
            const actor = Object.freeze({ kind: 'jsoDingTalk', principal, sourceId: principal,
                topicId, topicKey: localTopicKey('agent', owner, topicId) });
            const destination = Object.freeze({ corpId, robotCode, userId: senderStaffId, conversationId });
            const binding = { actor, destination, senderId };
            this.#members.set(senderStaffId, binding);
            this.#actors.set(principal, binding);
        }
        if (stream) this.#stream = createStream(stream, (frame, context) => this.receiveVerifiedCallback(frame, context), this.#stop.signal);
        this.sendPrivate = this.#stream?.sendPrivate ?? sendPrivate;
    }

    startStream() {
        if (!this.#stream) throw failure('JSO_DINGTALK_STREAM_NOT_CONFIGURED');
        this.#stop.signal.throwIfAborted();
        this.#seedConfiguration();
        return this.#stream.start();
    }

    actor(principal) { return this.#actors.get(principal)?.actor; }

    topic(actor, key = actor.topicKey, permission = 'read') {
        if (this.actor(actor.principal) !== actor || key !== actor.topicKey) throw failure('CORE_TOPIC_NOT_FOUND', 404);
        return this.core.topic(actor, this.core.workspace, key, permission);
    }

    #seedConfiguration() {
        const { core } = this;
        const seed = core.local.row(core.workspace, this.seed);
        const owner = core.local.ownerRecord('agent', this.owner);
        const config = core.local.agentConfiguration(this.owner, core.local.definition(seed).config);
        if (seed.owner_type !== 'agent' || seed.owner_id !== this.owner || seed.origin_source !== core.local.actor.sourceId ||
            !owner || owner.deleted || config.promptPolicy !== 'native-alias-snapshot' || config.agentAlias !== 'JSOBoard' ||
            core.store.snapshot(seed.id, Number.MAX_SAFE_INTEGER, 1).length) {
            throw failure('JSO_DINGTALK_NATIVE_OWNER_REQUIRED', 403);
        }
        return config;
    }

    #ensure(actor) {
        const { core } = this;
        const config = this.#seedConfiguration();
        core.store.transaction(() => {
            if (!core.store.db.prepare('SELECT 1 FROM core_topics WHERE id=?').get(actor.topicKey)) {
                core.local.insertTopic(actor, 'agent', this.owner, actor.topicId, 'JSO DingTalk', config, Date.now());
            }
        });
        return this.topic(actor, actor.topicKey, 'execute');
    }

    #parse(frame) {
        const { corpId, robotCode, chatbotUserId } = this.robot;
        const ackId = frame?.headers?.messageId;
        if (frame?.type !== 'CALLBACK' || frame.headers?.topic !== botTopic || !wireId(ackId) ||
            typeof frame.data !== 'string' || Buffer.byteLength(frame.data) > 16384) return null;
        let event;
        try { event = JSON.parse(frame.data); }
        catch { return null; }
        if (event?.conversationType !== '1' || event.msgtype !== 'text' || event.senderCorpId !== corpId ||
            event.chatbotCorpId !== corpId || event.robotCode !== robotCode || event.chatbotUserId !== chatbotUserId ||
            ![event.senderStaffId, event.senderId, event.conversationId, event.msgId].every(wireId)) return null;
        const member = this.#members.get(event.senderStaffId);
        if (!member || member.senderId !== event.senderId || member.destination.conversationId !== event.conversationId) return null;
        const text = event.text?.content;
        if (typeof text !== 'string' || !text.trim() || !text.isWellFormed() || text.length > 2000) return null;
        const { actor } = member;
        return { ackId, actor, text, requestId: 'dt_' + hash([kind, corpId, robotCode, event.msgId]),
            source: { kind, fingerprint: hash([actor.principal, event.msgId, text]) } };
    }

    async authorize(actor, work, signal) {
        const binding = this.#actors.get(work.principal);
        if (binding?.actor !== actor || work.conversation_id !== actor.topicKey ||
            JSON.parse(work.external_source_json)?.kind !== kind) throw failure('WORK_AUTHORITY_REVOKED', 403);
        this.#seedConfiguration();
        const deadline = AbortSignal.any([this.#stop.signal, signal, AbortSignal.timeout(this.timeoutMs)]);
        const message = this.core.store.db.prepare('SELECT content FROM messages WHERE id=? AND role=?')
            .get(work.user_message_id, 'user')?.content ?? '';
        const ids = new Set(message.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gu) ?? []);
        const intakeId = ids.size === 1 ? ids.values().next().value : undefined;
        const facts = await callPort(deadline, active => this.readPlanner(binding.destination, active, { intakeId }));
        if (!facts || typeof facts !== 'object' || Array.isArray(facts) || Buffer.byteLength(JSON.stringify(facts)) > 12000) {
            throw failure('JSO_DINGTALK_PLANNER_UNAVAILABLE', 503);
        }
        return facts;
    }

    // Only the configured Stream callback handler may call this entry point.
    // ack is bound to the current connection; the envelope ID can change on redelivery.
    async receiveVerifiedCallback(frame, { ack, signal: connectionSignal }) {
        const event = this.#parse(frame);
        if (!event) return { state: 'ignored' };
        const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(this.timeoutMs)]);
        const ackSignal = connectionSignal ? AbortSignal.any([signal, connectionSignal]) : signal;
        ackSignal.throwIfAborted();
        const { actor, requestId, source, text } = event;
        const { core } = this;
        const prior = core.store.db.prepare('SELECT * FROM works WHERE request_id=? AND external_source_json IS NOT NULL').get(requestId);
        if (prior && (prior.principal !== actor.principal || prior.conversation_id !== actor.topicKey ||
            JSON.parse(prior.external_source_json).fingerprint !== source.fingerprint)) {
            throw failure('JSO_DINGTALK_EVENT_MISMATCH');
        }
        const topic = this.#ensure(actor);
        if (!prior) {
            await core.send(topic, actor.principal, { requestId, text },
                () => this.topic(actor, topic.key, 'execute'), actor, { externalSource: source });
        }
        this.#stop.signal.throwIfAborted();
        const receipt = core.receipt(topic, actor.principal, requestId);
        if (!receipt) throw failure('JSO_DINGTALK_RECEIPT_MISSING');
        await callPort(ackSignal, active => ack(event.ackId, active));
        const knownDelivery = core.store.work(receipt.id).external_delivery_json;
        if (knownDelivery) return { state: JSON.parse(knownDelivery).state, workId: receipt.id };
        // ACKed Work owns its reply independently of the callback or Stream connection.
        const delivery = this.#trackDelivery(topic, actor, receipt.id);
        try {
            return { state: await callPort(signal, () => delivery), workId: receipt.id };
        } catch (error) {
            if (!signal.aborted) throw error;
            return { state: 'pending', workId: receipt.id };
        }
    }

    #trackDelivery(topic, actor, id) {
        if (this.#deliveries.has(id)) return this.#deliveries.get(id);
        const lifetime = AbortSignal.any([this.#stop.signal]);
        const delivery = this.#waitForWork(topic, id, lifetime).then(work => {
            if (!work || lifetime.aborted) return 'pending';
            if (work.status !== 'completed') return work.status;
            return this.#deliver(actor, work, AbortSignal.any([lifetime, AbortSignal.timeout(this.timeoutMs)]));
        }).catch(() => {
            if (!lifetime.aborted) console.warn('[Core] JSO_DINGTALK_DELIVERY_FAILED');
            return 'unknown';
        }).finally(() => this.#deliveries.delete(id));
        this.#deliveries.set(id, delivery);
        return delivery;
    }

    #waitForWork(topic, id, signal) {
        const { store, runner } = this.core;
        return new Promise(resolve => {
            const inspect = () => {
                const work = store.work(id);
                if (['queued', 'running', 'waiting_approval', 'cancelling'].includes(work.status)) return;
                finish(work);
            };
            const finish = work => {
                stopObserving();
                abort[Symbol.dispose]();
                resolve(work);
            };
            const stopObserving = runner.observe(topic.key, (name, event) => {
                if (name === 'work_state' && event.workId === id) inspect();
            });
            const abort = addAbortListener(signal, () => finish());
            inspect();
        });
    }

    async #deliver(actor, work, signal) {
        this.topic(actor, work.conversation_id);
        const { db } = this.core.store;
        const reply = db.prepare(`SELECT content FROM messages WHERE id=? AND conversation_id=?
            AND role='assistant' AND deleted=0 AND source_work_id=?`).get(work.reply_message_id, work.conversation_id, work.id);
        if (!reply) return 'no_reply';
        // The durable claim is unknown until the private transport confirms acceptance.
        // A restart or concurrent callback must never dispatch it a second time.
        const unknown = JSON.stringify({ state: 'unknown' });
        const result = db.prepare(`UPDATE works SET external_delivery_json=?
            WHERE id=? AND status='completed' AND external_delivery_json IS NULL`)
            .run(unknown, work.id);
        if (!result.changes) return JSON.parse(this.core.store.work(work.id).external_delivery_json).state;
        let accepted;
        try {
            accepted = await callPort(signal, active => this.sendPrivate(this.#actors.get(actor.principal).destination,
                { text: reply.content, requestId: work.request_id, workId: work.id }, active));
        } catch { return 'unknown'; }
        if (accepted?.state !== 'accepted' || !wireId(accepted.receiptId) || this.#stop.signal.aborted) return 'unknown';
        db.prepare('UPDATE works SET external_delivery_json=? WHERE id=? AND external_delivery_json=?')
            .run(JSON.stringify({ state: 'accepted', receiptId: accepted.receiptId }), work.id, unknown);
        return JSON.parse(this.core.store.work(work.id).external_delivery_json).state;
    }

    close() {
        if (this.#stop.signal.aborted) return;
        this.#stop.abort();
        this.#stream?.close();
    }
}

module.exports = { JsoDingTalk };
