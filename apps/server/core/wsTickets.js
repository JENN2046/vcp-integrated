'use strict';

const { randomBytes, createHash } = require('node:crypto');
const { failure } = require('./store');

const CHANNEL_SCOPES = Object.freeze({ vcplog: 'notifications', distributed: 'distributed-node', browser: 'browser-read' });
const WS_SCOPES = Object.freeze([...Object.values(CHANNEL_SCOPES), 'approve-tools']);
const WS_PATHS = Object.freeze({ vcplog: '/core/ws/vcplog', distributed: '/core/ws/distributed', browser: '/core/ws/browser' });
const hash = value => createHash('sha256').update(value).digest('hex');

// Ephemeral derived credentials only. The session row remains the authority.
class WsTickets {
    constructor(remote, { now = Date.now, globalLimit = 1024 } = {}) {
        this.remote = remote;
        this.now = now;
        this.globalLimit = globalLimit;
        this.pending = new Map();
    }

    sweep() {
        const now = this.now();
        for (const [key, entry] of this.pending) {
            if (entry.expiresAt <= now) this.pending.delete(key);
        }
    }

    clear() { this.pending.clear(); }

    issue(row, workspace, storageId, body, origin) {
        const { core } = this.remote;
        if (core.runner.draining) throw failure('HOST_DRAINING', 503);
        if (storageId !== core.store.storageId) throw failure('CORE_DATABASE_IDENTITY_MISMATCH');
        const channel = body?.channel;
        if (typeof channel !== 'string' || !Object.hasOwn(CHANNEL_SCOPES, channel)) throw failure('WS_CHANNEL_INVALID', 400);
        const deviceName = body?.deviceName;
        if (deviceName !== undefined && (typeof deviceName !== 'string' || deviceName.length > 80)) {
            throw failure('WS_DEVICE_NAME_INVALID', 400);
        }
        const actor = this.remote.actor(row, 'desktop', workspace, 'read');
        this.remote.actor(row, 'desktop', workspace, CHANNEL_SCOPES[channel]);
        this.sweep();
        const now = this.now();
        const expiresAt = Math.min(now + 30_000, row.expires);
        if (expiresAt <= now) throw failure('PAIR_REQUIRED', 401);
        let count = 0;
        for (const entry of this.pending.values()) if (entry.deviceId === actor.deviceId) count++;
        if (count >= 4 || this.pending.size >= this.globalLimit) throw failure('WS_TICKET_LIMIT', 429);
        const ticket = randomBytes(32).toString('base64url');
        this.pending.set(hash(ticket), Object.freeze({
            deviceId: actor.deviceId, workspace, storageId, channel, expiresAt, origin,
            ...(channel === 'browser' && { browserGrantVersion: row.browser_grant_version }),
            deviceName: deviceName ?? null
        }));
        return { ticket, expiresInSec: Math.min(30, Math.ceil((expiresAt - now) / 1000)), wsPath: WS_PATHS[channel] };
    }

    consume(ticket, channel, origin) {
        if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
            throw failure('WS_TICKET_INVALID', 410);
        }
        const key = hash(ticket);
        const entry = this.pending.get(key);
        if (!entry) throw failure('WS_TICKET_INVALID', 410);
        // Synchronous and single-use even if later checks or the upgrade fail.
        this.pending.delete(key);
        if (entry.channel !== channel || entry.origin !== origin) throw failure('WS_TICKET_INVALID', 410);
        this.remote.nativeWsAuthority(entry);
        if (entry.expiresAt <= this.now()) throw failure('WS_TICKET_EXPIRED', 410);
        if (this.remote.core.runner.draining) throw failure('HOST_DRAINING', 503);
        return entry;
    }
}

module.exports = { WsTickets, CHANNEL_SCOPES, WS_SCOPES, WS_PATHS };
