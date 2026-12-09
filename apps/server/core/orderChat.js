'use strict';
const { timingSafeEqual } = require('node:crypto');
const express = require('express');
const { failure } = require('./store');
const { localTopicKey } = require('./localWorkspace');
const prefix = 'order:';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const secret = /^[A-Za-z0-9_-]{43,128}$/;
const authenticated = (value, token) => {
    const expected = Buffer.from('Bearer ' + token);
    const actual = Buffer.from(value || '');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
};

function orderChatConfig(env) {
    if (!env.VCP_ORDER_CHAT_OWNER) return null;
    const { VCP_ORDER_CHAT_OWNER: owner, VCP_ORDER_CHAT_SEED: seed, VCP_ORDER_CHAT_KEY: key,
        VCP_ORDER_CHAT_AUTH_URL: callback, VCP_ORDER_CHAT_AUTH_KEY: callbackKey } = env;
    const endpoint = new URL(callback);
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(owner) || !/^local_[a-f0-9]{64}$/.test(seed) ||
        !secret.test(key || '') || !secret.test(callbackKey || '') || key === callbackKey ||
        !(endpoint.protocol === 'https:' || endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1') ||
        endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        endpoint.pathname !== '/internal/order-chat/authorize') throw failure('ORDER_CHAT_CONFIG_INVALID');
    return { owner, seed, key, callback, callbackKey };
}

class OrderChat {
    constructor(core, config) { this.core = core; this.config = config; }
    actor(scope) {
        if (typeof scope !== 'string' || !uuid.test(scope)) throw failure('ORDER_CHAT_SCOPE_REQUIRED', 403);
        return { kind: 'order', principal: prefix + scope, sourceId: prefix + scope, scope };
    }
    key(actor) { return localTopicKey('agent', this.config.owner, 'order_' + actor.scope); }
    topic(actor, key = this.key(actor), permission = 'read') {
        if (key !== this.key(actor)) throw failure('ORDER_CHAT_TOPIC_FORBIDDEN', 403);
        return this.core.topic(actor, this.core.workspace, key, permission);
    }
    ensure(actor) {
        const { core } = this;
        const workspace = core.workspace, key = this.key(actor);
        const seed = core.local.row(workspace, this.config.seed);
        const owner = core.local.ownerRecord('agent', this.config.owner);
        const config = core.local.agentConfiguration(this.config.owner, core.local.definition(seed).config);
        if (seed.owner_type !== 'agent' || seed.owner_id !== this.config.owner || seed.origin_source.startsWith(prefix) ||
            !owner || owner.deleted || config.promptPolicy !== 'native-alias-snapshot' || config.agentAlias !== 'JSOBoard' ||
            core.store.snapshot(seed.id, Number.MAX_SAFE_INTEGER, 1).length) {
            throw failure('ORDER_CHAT_NATIVE_OWNER_REQUIRED', 503);
        }
        core.store.transaction(() => {
            if (!core.store.db.prepare('SELECT 1 FROM core_topics WHERE id=?').get(key)) {
                core.local.insertTopic(actor, 'agent', this.config.owner, 'order_' + actor.scope, '订单对话', config, Date.now());
            }
        });
        this.topic(actor, key);
    }
    async authorize(actor, requestId, signal) {
        let data;
        try {
            const response = await fetch(this.config.callback, {
                method: 'POST', headers: { authorization: 'Bearer ' + this.config.callbackKey, 'content-type': 'application/json' },
                body: JSON.stringify({ scope: actor.scope, ...(requestId && { requestId }) }), redirect: 'error',
                signal: AbortSignal.any([AbortSignal.timeout(1800), ...(signal ? [signal] : [])])
            });
            if (response.status === 403 || response.status === 404) throw failure('ORDER_ACCESS_REVOKED', 403);
            if (!response.ok) throw failure('ORDER_AUTHORITY_UNAVAILABLE', 503);
            data = await response.json();
        } catch (error) {
            if (error.code === 'ORDER_ACCESS_REVOKED') throw error;
            throw failure('ORDER_AUTHORITY_UNAVAILABLE', 503);
        }
        if (data?.allowed !== true || requestId && (!data.facts || Array.isArray(data.facts) ||
            typeof data.facts !== 'object' || Buffer.byteLength(JSON.stringify(data.facts)) > 12000)) {
            throw failure('ORDER_AUTHORITY_UNAVAILABLE', 503);
        }
        return data.facts;
    }
    router() {
        const router = express.Router();
        router.use((req, res, next) => {
            if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
                req.get('origin') || req.get('forwarded') || req.get('x-forwarded-for') || req.get('x-forwarded-host') ||
                !authenticated(req.get('authorization'), this.config.key)) return res.sendStatus(404);
            res.set('Cache-Control', 'no-store');
            if (req.get('x-vcp-core-storage-id') !== this.core.store.storageId) return res.status(409).json({ code: 'CORE_DATABASE_IDENTITY_MISMATCH' });
            next();
        }, express.json({ limit: '4kb', strict: true }));
        const operations = {
            ensure: actor => { this.ensure(actor); return { ok: true }; },
            history: actor => ({ messages: this.core.store.snapshot(this.topic(actor).key, Number.MAX_SAFE_INTEGER, 50)
                .filter(m => ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
                .map(m => ({ role: m.role, text: m.content })) }),
            send: async (actor, b) => {
                const topic = this.topic(actor, undefined, 'execute');
                await this.core.send(topic, actor.principal, { requestId: b.requestId, text: b.text }, () => this.topic(actor), actor);
                return { state: 'accepted' };
            },
            receipt: (actor, b) => {
                const topic = this.topic(actor);
                const r = this.core.receipt(topic, actor.principal, b.requestId);
                if (!r) return { receipt: null };
                const work = this.core.store.work(r.id);
                const reply = r.state === 'completed' && this.core.store.db.prepare(
                    "SELECT content FROM messages WHERE conversation_id=? AND id=? AND role='assistant' AND deleted=0"
                ).get(topic.key, work.reply_message_id);
                return { receipt: { state: r.state, ...(reply && { text: reply.content }) } };
            }
        };
        for (const [action, handle] of Object.entries(operations)) router.post('/' + action, async (req, res) => {
            try {
                const b = req.body;
                const fields = action === 'send' ? ['scope', 'requestId', 'text'] : action === 'receipt' ? ['scope', 'requestId'] : ['scope'];
                if (!b || Object.keys(b).length !== fields.length || !fields.every(field => Object.hasOwn(b, field)) ||
                    fields.includes('requestId') && (typeof b.requestId !== 'string' || !uuid.test(b.requestId)) ||
                    action === 'send' && (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 500)) {
                    throw failure('ORDER_CHAT_INVALID_REQUEST', 400);
                }
                const actor = this.actor(b.scope);
                await this.authorize(actor, b.requestId);
                const result = await handle(actor, b);
                if (action === 'history' || action === 'receipt') await this.authorize(actor, b.requestId);
                res.status(action === 'send' ? 202 : 200).json(result);
            } catch (error) {
                res.status(error.status || 503).json({ code: error.status ? error.code : 'ORDER_CHAT_UNAVAILABLE' });
            }
        });
        router.use((_err, _req, res, _next) => res.status(400).json({ code: 'ORDER_CHAT_INVALID_REQUEST' }));
        return router;
    }
}
module.exports = { OrderChat, orderChatConfig };
