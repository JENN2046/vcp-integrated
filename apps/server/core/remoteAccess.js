'use strict';

const express = require('express');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { PairedSessions, protectedHttps, digest } = require('../Plugin/NativeSync/mobile/pairedSessions');
const { entryId, sessionMarker } = require('../Plugin/NativeSync/mobile/submissionRecovery');
const { failure } = require('./store');
const { WsTickets, CHANNEL_SCOPES, WS_PATHS } = require('./wsTickets');
const { createLocalSpeech, denySpeechUpgrade } = require('../modules/speech/localSpeech');

function remoteOrigin(value) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== value) throw failure('CORE_REMOTE_HTTPS_ORIGIN_REQUIRED');
    return url;
}

class RemoteAccess {
    constructor(core, { origin, publicOrigin, hours, speech }) {
        this.core = core;
        this.url = remoteOrigin(origin);
        this.db = core.store.db;
        this.sessions = new PairedSessions(this.db, origin, hours, { recoverExpired: true });
        this.origins = new Map([[this.url.host, this.url]]);
        this.sessionOrigins = new Map([[origin, this.sessions]]);
        if (publicOrigin && publicOrigin !== origin) {
            const url = remoteOrigin(publicOrigin);
            this.origins.set(url.host, url);
            this.sessionOrigins.set(url.origin, new PairedSessions(this.db, url.origin, hours, { recoverExpired: true }));
        }
        this.wsTickets = new WsTickets(this);
        this.speech = speech && createLocalSpeech(speech, actor => {
            try { return Boolean(this.live(actor.principal, 'read')); }
            catch { return false; }
        });
    }

    upgradeSpeech(req, socket, head) {
        if (req.url !== '/mobile/api/voice') return false;
        if (!this.speech || this.core.runner.draining) {
            denySpeechUpgrade(socket, '404 Not Found');
            return true;
        }
        const secure = req.socket.encrypted || (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
            req.headers['x-forwarded-proto'] === 'https');
        const url = this.origins.get(req.headers.host);
        if (!secure || !url || req.headers.origin !== url.origin) {
            denySpeechUpgrade(socket, '403 Forbidden');
            return true;
        }
        try {
            const actor = this.actor(this.sessionOrigins.get(url.origin).currentSession(req), 'mobile', this.core.workspace, 'read');
            this.speech.upgrade(req, socket, head, actor);
        } catch {
            denySpeechUpgrade(socket, '401 Unauthorized');
        }
        return true;
    }

    actor(row, kind, workspace, permission) {
        if (!row || row.expires <= Date.now()) throw failure('PAIR_REQUIRED', 401);
        const scopes = JSON.parse(row.scopes);
        if (workspace !== this.core.workspace || scopes.includes('desktop') !== (kind === 'desktop') ||
            !scopes.includes('shared:' + workspace + ':' + permission)) throw failure('CORE_WORKSPACE_FORBIDDEN', 403);
        return { kind, principal: kind + ':' + row.id, sourceId: row.id, deviceId: row.id };
    }

    // Same paired Owner grant for admin handoff and desktop trajectory reads.
    ownerRole(row) {
        const prefix = 'core-owner:' + this.core.workspace + ':';
        const grants = JSON.parse(row.scopes).filter(s => s.startsWith(prefix));
        if (grants.length !== 1) return null;
        const version = Number(grants[0].slice(prefix.length));
        if (!Number.isSafeInteger(version) || version < 1) return null;
        this.actor(row, 'desktop', this.core.workspace, 'read');
        this.actor(row, 'desktop', this.core.workspace, 'config');
        return version;
    }

    trajectoryOwners(actor) {
        if (actor.kind !== 'desktop') return [];
        const owners = [];
        for (const row of this.db.prepare("SELECT id,expires,scopes FROM mobile_sessions WHERE expires>? ORDER BY id").all(Date.now())) {
            try {
                const version = this.ownerRole(row);
                if (version) owners.push({ principal: 'desktop:' + row.id, version });
            } catch { /* an invalid or revoked pairing cannot participate */ }
        }
        return owners.some(x => x.principal === actor.principal) ? owners : [];
    }

    live(principal, permission) {
        const [kind, id] = principal.split(':');
        if (!['desktop', 'mobile'].includes(kind) || !id) throw failure('WORK_AUTHORITY_REVOKED', 403);
        const row = this.db.prepare('SELECT id,expires,scopes FROM mobile_sessions WHERE id=?').get(id);
        return this.actor(row, kind, this.core.workspace, permission);
    }

    nativeWsAuthority(binding, additionalPermission) {
        if (binding.storageId !== this.core.store.storageId) throw failure('CORE_DATABASE_IDENTITY_MISMATCH');
        if (binding.workspace !== this.core.workspace || !Object.hasOwn(CHANNEL_SCOPES, binding.channel)) {
            throw failure('CORE_WORKSPACE_FORBIDDEN', 403);
        }
        const row = this.db.prepare('SELECT id,expires,scopes,browser_grant_version FROM mobile_sessions WHERE id=?').get(binding.deviceId);
        this.actor(row, 'desktop', binding.workspace, 'read');
        const actor = this.actor(row, 'desktop', binding.workspace, CHANNEL_SCOPES[binding.channel]);
        if (binding.channel === 'browser' && (!Number.isSafeInteger(binding.browserGrantVersion) ||
            row.browser_grant_version !== binding.browserGrantVersion)) throw failure('CORE_WORKSPACE_FORBIDDEN', 403);
        if (additionalPermission) this.actor(row, 'desktop', binding.workspace, additionalPermission);
        return actor;
    }

    consumeNativeWsTicket(req, channel) {
        // An Origin header alone is not authority; only the bound TLS origin
        // or its actual colocated proxy transport may reach the ticket seam.
        const secure = req.socket?.encrypted || (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress) &&
            req.headers['x-forwarded-proto'] === 'https');
        const url = this.origins.get(req.headers.host);
        if (!secure || !url || req.headers.origin !== url.origin) {
            throw failure('WS_ORIGIN_REJECTED', 403);
        }
        if (req.url !== WS_PATHS[channel]) throw failure('WS_PATH_INVALID', 404);
        return this.wsTickets.consume(req.headers['x-vcp-ws-ticket'], channel, url.origin);
    }

    recovery(session, origin = this.url.origin) {
        return { version: 1, entryId: entryId(origin, origin), sessionMarker: sessionMarker(session.id) };
    }

    requireSubmissionContext(req) {
        const entries = [req.get('x-nativesync-entry-id'), req.get('x-nativesync-session-marker')];
        const session = this.sessions.currentSession(req);
        if (!session) throw failure('PAIR_REQUIRED', 401);
        const expected = this.recovery(session, this.origins.get(req.get('host'))?.origin);
        if (entries[0] !== expected.entryId || entries[1] !== expected.sessionMarker) {
            throw failure('SUBMISSION_CONTEXT_CHANGED');
        }
    }

    router(kind) {
        const router = express.Router();
        const mobile = kind === 'mobile';
        const find = mobile ? req => this.sessions.currentSession(req) :
            req => this.sessions.sessionForToken(/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') || '')?.[1]);
        const workspace = this.core.workspace;
        const authorize = (req, space, permission) => this.actor(find(req), kind, space, permission);
        const server = { credentialExchangeAllowed: false, mode: 'core',
            modelSelection: Boolean(this.core.modelCatalog),
            ...(mobile && { historySearch: Boolean(this.core.cds.binaryPath), regenerateSingle: true, regenerateGroup: true }),
            ...(mobile && this.speech && { localSpeech: true }) };
        const origin = req => this.origins.get(req.get('host'))?.origin;
        const sessions = req => this.sessionOrigins.get(origin(req));
        const advertised = req => ({ ...server, serverUrl: origin(req) });
        router.use((req, res, next) => {
            // The only proxy trusted for this surface is the colocated TLS terminator.
            const ownerIngress = !mobile && this.dailyAdmin?.verify(req);
            if ((!ownerIngress && !protectedHttps(req)) || (!req.socket.encrypted && req.get('x-forwarded-proto') !== 'https') ||
                !origin(req)) return next(failure('HTTPS_REQUIRED', 403));
            if (req.get('origin') && req.get('origin') !== origin(req) ||
                mobile && !['GET', 'HEAD'].includes(req.method) && req.get('origin') !== origin(req)) {
                return next(failure('ORIGIN_REJECTED', 403));
            }
            this.core.checkStorage(req);
            const chartSandbox = mobile && req.path === '/native-chart/chart-sandbox.html' && ['GET', 'HEAD'].includes(req.method);
            res.set({
                'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
                'Content-Security-Policy': chartSandbox
                    ? "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; frame-ancestors 'self'; form-action 'none'; base-uri 'none'"
                    : "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
            });
            next();
        });
        const exchange = express.json({ limit: '4kb', strict: true });
        const service = mobile ? '/api/core' : '/';
        const core = express.Router();
        core.use((req, _res, next) => {
            authorize(req, workspace, 'read');
            next();
        }, express.json({ limit: mobile ? '128kb' : '16mb', strict: true }), this.core.router(authorize));
        if (!mobile) {
            if (this.pairedAdmin) {
                const r3Admin = this.pairedAdmin;
                router.post('/r3-admin/handoff', exchange, r3Admin.issue);
                router.post('/r3-admin/session/exchange', exchange, r3Admin.exchange);
                router.get('/r3-admin/session', r3Admin.status);
                router.post('/r3-admin/logout', r3Admin.logout);
            }
            if (this.trustedHuman || this.isolatedEnrollment || this.dailySigners) router.use(this.trustedHuman?.mountPath || '/human-client', (req, res, next) => {
                if (this.dailySigners && origin(req) === this.dailySigners.origin) {
                    const actor = authorize(req, workspace, 'read');
                    authorize(req, workspace, 'execute');
                    const selected = this.dailySigners.routers.get(actor.deviceId);
                    if (!selected || req.get('x-vcp-core-storage-id') !== this.core.store.storageId)
                        return next(failure('TRUSTED_CLIENT_NOT_PROVISIONED', 403));
                    if (this.dailySigners.revokeOnly && !req.path.startsWith('/sessions/'))
                        return next(failure('TRUSTED_CLIENT_NOT_PROVISIONED',403));
                    return selected.router(req, res, next);
                }
                if (!this.trustedHuman) return next(failure('TRUSTED_CLIENT_NOT_PROVISIONED',403));
                if (origin(req) !== this.url.origin) return next(failure('TRUSTED_CLIENT_ORIGIN_MISMATCH', 403));
                if (this.trustedHuman.deviceId) {
                    const actor = authorize(req, workspace, 'read');
                    authorize(req, workspace, 'execute');
                    if (actor.deviceId !== this.trustedHuman.deviceId ||
                        req.get('x-vcp-core-storage-id') !== this.core.store.storageId)
                        return next(failure('TRUSTED_CLIENT_NOT_PROVISIONED', 403));
                }
                this.trustedHuman.router(req, res, next);
            });
            router.post('/pair', exchange, (req, res) => {
                if (this.core.runner.draining) throw failure('HOST_DRAINING', 503);
                const { token, id } = this.sessions.redeem(req.body, null, kind);
                res.json({ token, deviceId: id, workspace });
            });
            // Only operator-bound desktop keys can renew. No online enrollment by bearer.
            const renewalBinding = req => {
                if (this.core.runner.draining) throw failure('HOST_DRAINING', 503);
                const storageId = this.core.store.storageId;
                const deviceId = req.body?.deviceId;
                if (req.get('x-vcp-core-storage-id') !== storageId || typeof deviceId !== 'string' || !/^[a-f0-9-]{36}$/.test(deviceId))
                    throw failure('PAIR_REQUIRED', 401);
                const row = this.db.prepare('SELECT scopes FROM mobile_sessions WHERE id=?').get(deviceId);
                const scopes = row && JSON.parse(row.scopes);
                if (!scopes?.includes('desktop') || !scopes.includes('shared:' + workspace + ':read'))
                    throw failure('PAIR_REQUIRED', 401);
                return {origin:origin(req),storageId,deviceId};
            };
            router.post('/pair/challenge', exchange, (req,res) => {
                const binding = renewalBinding(req);
                res.json({challenge:sessions(req).pairRecovery.challenge(req.body, binding)});
            });
            router.post('/pair/recover', exchange, (req,res) => {
                const binding = renewalBinding(req);
                const token = randomBytes(32).toString('base64url');
                const expires = sessions(req).pairRecovery.recover(req.body, digest(token), binding);
                res.json({...binding, token, expires, serverTime:Date.now()});
            });
            router.get('/session', (req, res) => {
                const actor = authorize(req, workspace, 'read');
                const scopes = JSON.parse(find(req).scopes);
                const daily = this.dailySigners;
                const slot = daily?.devices.get(actor.deviceId);
                const responsibilitySigner = slot && origin(req) === daily.origin && scopes.includes('shared:'+workspace+':execute')
                    ? {profile:daily.profile, ownerId:daily.ownerId, fingerprint:slot.fingerprint,
                        ...(daily.revokeOnly && {revokeOnly:true})} : null;
                const pairedAdmin = this.pairedAdmin && this.dailyAdmin?.origin === origin(req)
                    ? { enabled:true, owner:Boolean(this.ownerRole(find(req))) } : null;
                res.json({ ...(pairedAdmin && {pairedAdmin}), ...(responsibilitySigner && {responsibilitySigner}), deviceId: actor.deviceId, workspace, wsTicketVersion: 1, permissions: scopes.filter(scope => scope.startsWith('shared:' + workspace + ':')).map(scope => scope.split(':').at(-1)) });
            });
            router.post('/:workspace/ws-ticket', exchange, (req, res) => {
                // Unlike existing Core APIs, the derived-credential endpoint
                // requires an already-bound storage identity.
                if (req.get('x-vcp-core-storage-id') !== this.core.store.storageId) {
                    throw failure('CORE_DATABASE_IDENTITY_MISMATCH');
                }
                res.json(this.wsTickets.issue(find(req), req.params.workspace, req.get('x-vcp-core-storage-id'), req.body, origin(req)));
            });
            router.use(service, core);
        } else {
            router.get('/api/connection', (_req, res) => res.json(advertised(_req)));
            router.post('/api/pair', exchange, (req, res) => {
                if (this.core.runner.draining) throw failure('HOST_DRAINING', 503);
                sessions(req).pair(req, res);
            });
            router.post('/api/pair/challenge', exchange, (req, res) => res.json(sessions(req).challenge(req)));
            router.post('/api/pair/recover', exchange, (req, res) => sessions(req).recover(req, res));
            const agentCreator = req => {
                authorize(req, req.params.workspace, 'read');
                const actor = authorize(req, req.params.workspace, 'create-agent');
                authorize(req, req.params.workspace, 'execute');
                return actor;
            };
            router.get('/api/core/:workspace/agent-creation/models', async (req, res) => {
                agentCreator(req);
                const options = await this.core.agentCreationModels();
                agentCreator(req);
                res.json(options);
            });
            router.post('/api/core/:workspace/agent-creation', exchange, async (req, res) => {
                const admit = () => {
                    if (this.core.runner.draining) throw failure('HOST_DRAINING', 503);
                    const actor = agentCreator(req);
                    this.requireSubmissionContext(req);
                    return actor;
                };
                res.json(await this.core.createMobileAgent(admit(), req.body, admit));
            });
            router.post('/api/core/:workspace/topic-creation', exchange, (req, res) => {
                if (this.core.runner.draining) throw failure('HOST_DRAINING', 503);
                authorize(req, req.params.workspace, 'read');
                const actor = authorize(req, req.params.workspace, 'execute');
                this.requireSubmissionContext(req);
                res.json(this.core.createMobileTopic(actor, req.params.workspace, req.body));
            });
            router.use(service, core);
            router.get('/api/session', (req, res) => {
                const actor = authorize(req, workspace, 'read');
                const session = find(req);
                const permissions = JSON.parse(session.scopes);
                const execute = permissions.includes('shared:' + workspace + ':execute');
                const directory = this.core.local.mobileDirectory(actor, execute, this.core.historyDeleted);
                res.json({ authenticated: true, storageId: this.core.store.storageId, server: advertised(req), recovery: this.recovery(session, origin(req)), selectedTopic: session.last_topic_key,
                    workspace, canCompact: execute && permissions.includes('shared:' + workspace + ':config'),
                    canCreateTopic: execute, canCreateAgent: execute && permissions.includes('shared:' + workspace + ':create-agent'),
                    ...directory, directory: { paged: false }, sharedFeatures: [], sharedPermissions: [] });
            });
            router.post('/api/selection', exchange, (req, res) => {
                if (req.get('x-nativesync-entry-id') !== undefined || req.get('x-nativesync-session-marker') !== undefined) {
                    this.requireSubmissionContext(req);
                }
                const actor = authorize(req, workspace, 'read');
                const topic = this.core.topic(actor, workspace, req.body?.key, 'read');
                this.db.prepare('UPDATE mobile_sessions SET last_topic_key=? WHERE id=?').run(topic.key, actor.deviceId);
                res.json({ selectedTopic: topic.key });
            });
            router.post('/api/connection/disconnect', (req, res) => {
                const actor = authorize(req, workspace, 'read');
                this.sessions.disconnect(req, res, find(req));
                this.speech?.disconnect(actor.deviceId);
            });
            router.use('/api', (_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND' } }));
            router.use(express.static(path.join(__dirname, '../Plugin/NativeSync/mobile-dist'), {
                index: 'index.html', dotfiles: 'deny', maxAge: 0
            }));
        }
        router.use((error, _req, res, next) => {
            if (res.headersSent) return next(error);
            res.status(error.status || 503).json({ error: { code: error.code || 'CORE_REQUEST_FAILED' } });
        });
        return router;
    }
}

module.exports = { RemoteAccess, remoteOrigin };
