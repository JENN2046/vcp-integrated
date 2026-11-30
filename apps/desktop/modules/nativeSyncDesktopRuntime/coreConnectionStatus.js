'use strict';

// A projection of the existing Core connection, not a probe or an authority.
// Tickets fence requests/streams retired by re-pairing or application shutdown.
function createCoreConnectionStatus({ notify = () => {}, clock = () => new Date().toISOString() } = {}) {
    let closed = false, active = false, generation = 0, issued = 0, lastOutcome = 0;
    let observationId = 0, blocked = null, authenticationBarrier = 0, lastSession = 0, lastVerifiedSession = 0;
    let permissions = new Set();
    let value = { configured: false, origin: null, workspace: null,
        authenticated: false, read: false, config: false, error: null,
        state: 'unconfigured', observation: 'idle', revision: 0, observedAt: null };
    const safeCode = error => typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
        ? error.code : 'CORE_STATUS_UNAVAILABLE';
    const snapshot = () => ({ ...value });
    function change(patch, observed = true) {
        if (closed) return;
        const changed = Object.entries(patch).some(([key, next]) => value[key] !== next);
        value = { ...value, ...patch, ...(observed && { observedAt: clock() }), revision: value.revision + Number(changed) };
        if (changed) { try { notify(snapshot()); } catch {} }
    }
    const current = ticket => !closed && active && ticket?.generation === generation;
    const connected = () => ({ state: 'connected', error: null, authenticated: true,
        read: permissions.has('read'), config: permissions.has('config') });
    const unavailable = (state, error) => ({ state, error, authenticated: false, read: false, config: false });
    function failure(error) {
        if (error?.status === 401 || ['PAIR_REQUIRED', 'CORE_REMOTE_PAIR_REQUIRED'].includes(error?.code)) {
            blocked = 'pair_required'; authenticationBarrier = issued;
            change(unavailable('pair_required', 'PAIR_REQUIRED'));
        } else if (error?.code === 'CORE_DATABASE_IDENTITY_MISMATCH') {
            blocked = 'identity';
            change(unavailable('error', error.code));
        } else if (!blocked && error?.code === 'NETWORK_UNAVAILABLE') {
            change(unavailable('offline', error.code));
        }
    }
    return {
        snapshot,
        current,
        begin({ origin, workspace, configured }) {
            if (closed) return;
            generation++; active = false; permissions = new Set();
            const retained = blocked === 'pair_required' || blocked === 'identity';
            if (!retained) blocked = null;
            change({ origin, workspace, configured: Boolean(configured),
                state: retained ? value.state : 'connecting', authenticated: false, read: false, config: false,
                error: retained ? value.error : null, observation: 'idle' }, false);
        },
        activate(nextPermissions) {
            if (closed) return;
            generation++; active = true; blocked = null; permissions = new Set(nextPermissions);
            change({ ...connected(), configured: true, observation: 'idle' });
        },
        startRequest() { return !closed && active ? { generation, id: ++issued } : null; },
        requestSucceeded(ticket) {
            if (!current(ticket) || ticket.id < lastOutcome) return;
            lastOutcome = ticket.id;
            // An unrelated success cannot clear a rejected session or identity.
            if (!blocked) change(connected());
        },
        requestFailed(ticket, error) {
            if (!current(ticket)) return;
            if (error?.status === 401 || error?.code === 'PAIR_REQUIRED') {
                if (ticket.id >= lastVerifiedSession) failure(error);
                return;
            }
            if (ticket.id < lastOutcome) return;
            lastOutcome = ticket.id;
            // 403/404 and other business responses do not mean Core is offline.
            failure(error);
        },
        verifySession(ticket, nextPermissions, { identityVerified = false } = {}) {
            if (!current(ticket) || blocked === 'identity' && !identityVerified ||
                blocked === 'pair_required' && ticket.id <= authenticationBarrier) return false;
            if (ticket.id < lastSession) return false;
            lastSession = lastVerifiedSession = ticket.id; lastOutcome = Math.max(lastOutcome, ticket.id);
            blocked = null; permissions = new Set(nextPermissions);
            change(connected());
            return true;
        },
        sessionFailed(ticket, error) {
            if (!current(ticket)) return;
            if (error?.status === 401 || error?.code === 'PAIR_REQUIRED') {
                if (ticket.id >= lastVerifiedSession) failure(error);
                lastSession = Math.max(lastSession, ticket.id);
                return;
            }
            if (ticket.id < lastSession) return;
            lastSession = ticket.id; lastOutcome = Math.max(lastOutcome, ticket.id);
            failure(error);
            if (blocked) return;
            if (error?.status === 403) {
                blocked = 'permission';
                change(unavailable('forbidden', safeCode(error)));
            } else if (error?.code !== 'NETWORK_UNAVAILABLE') {
                change(unavailable('error', safeCode(error)));
            }
        },
        startupFailed(error) {
            if (closed || active) return;
            if (!value.configured && (error?.status === 401 ||
                ['CORE_REMOTE_CONNECTION_REQUIRED', 'CORE_REMOTE_PAIR_REQUIRED'].includes(error?.code))) {
                blocked = null;
                change(unavailable('unconfigured', null), false);
                return;
            }
            failure(error);
            if (!blocked && error?.code !== 'NETWORK_UNAVAILABLE') {
                change(unavailable(error?.status === 403 ? 'forbidden' : 'error', safeCode(error)));
            }
        },
        beginObservation() {
            const ticket = !closed && active ? { generation, observationId: ++observationId } : null;
            if (ticket) change({ observation: 'connecting' }, false);
            return ticket;
        },
        observationChanged(ticket, state) {
            if (!current(ticket) || ticket.observationId !== observationId) return;
            change({ observation: state, ...(state === 'open' && !blocked && connected()) }, state === 'open');
        },
        close() { closed = true; active = false; generation++; }
    };
}

module.exports = { createCoreConnectionStatus };
