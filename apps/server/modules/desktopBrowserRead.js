'use strict';

// This socket cannot advertise plugins, impersonate a managed browser, send
// unsolicited pages or receive broadcasts. The target comes only from the Work.
const { randomUUID } = require('node:crypto');
const native = require('./requestExecutionContext');
// Only a verified refusal before disclosure may skip the unknown-effect path.
function refused(code) {
    const e = require('../core/nativeCapabilityGrants').denied();
    e.message = 'DESKTOP_BROWSER_' + code;
    return e;
}
const connections = new Map();
const waiting = new Map();
const keyOf = b => JSON.stringify([b.storageId, b.workspace, b.deviceId]);
const current = c => c && connections.get(c.key) === c && c.ws.readyState === 1 && c.authorized();
function send(c, data) {
    if (!current(c)) return false;
    try { c.ws.send(JSON.stringify(data)); return true; } catch { return false; }
}
function attach(ws, core, authorized) {
    const binding = ws.coreWsBinding;
    const key = keyOf(binding);
    const c = { key, ws, core, authorized, peer: null };
    connections.set(key, c);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', code => {
        if (connections.get(key) !== c) return;
        connections.delete(key);
        if (ws.coreWsRetired || code === 1000) waiting.get(key)?.end('DISCONNECTED');
    });
    ws.on('message', (raw, binary) => {
        if (!current(c) || binary || raw.length > 65536) return ws.close(1008);
        try {
            ws.isAlive = true;
            const m = JSON.parse(raw);
            const job = waiting.get(key);
            if (!c.peer) {
                if (m.type !== 'hello' || typeof m.peer !== 'string' || !/^[a-f0-9-]{36}$/.test(m.peer))
                    return ws.close(1008);
                c.peer = m.peer;
                const resumable = job && job.peer === c.peer && job.version === binding.browserGrantVersion && job.live();
                send(c, {type:'ready',pending:resumable ? job.id : null});
                if (job) {
                    if (job.peer !== c.peer || !job.live()) return job.end('CONTEXT_CHANGED');
                    if (!resumable) {
                        // Same Work, same desktop, new grant. Retire the preview and
                        // ask for a new one; never restore an approval across revocation.
                        job.id = randomUUID();
                        job.approved = false;
                        job.reconnected = false;
                        job.version = binding.browserGrantVersion;
                        if (!job.prompt(c)) job.end('OFFLINE');
                        return;
                    }
                    job.reconnected = true;
                    send(c, {type:'resume', id:job.id, permitted:job.approved});
                }
                return;
            }
            if (!job || m.id !== job.id || job.peer !== c.peer || job.version !== binding.browserGrantVersion) return;
            if (!job.live()) return job.end('CANCELLED');
            if (m.type === 'deny') return job.end('DECLINED');
            if (m.type === 'approved') {
                // An approval racing with resume may arrive twice. It is scoped
                // to this exact live grant, peer and prompt, and can issue one read.
                if (job.approved) return;
                job.approved = true;
                job.readRequested = true;
                send(c, {type:'read', id:job.id});
            } else if (m.type === 'result' && job.approved && typeof m.text === 'string' &&
                       m.text.trim() && m.text.length <= 4000) {
                job.end(null, m.text);
            } else job.end('INVALID_RESPONSE');
        } catch { ws.close(1008); }
    });
}

async function request() {
    const owner = native.approvalOwner();
    const target = native.currentNotificationTarget();
    if (!target?.deviceId || !owner?.isCurrent() || owner.workspace !== target.workspace)
        throw refused('ORIGIN_REQUIRED');
    const key = keyOf(target);
    const c = connections.get(key);
    if (!current(c) || !c.peer) throw refused('OFFLINE');
    const work = c.core.store.work(owner.workId);
    const topic = work && c.core.runner.resolveAcceptedTopic(work);
    if (work?.principal !== 'desktop:' + target.deviceId || work.group_ordinal != null ||
        topic?.ownerType !== 'agent' || topic.actor?.deviceId !== target.deviceId)
        throw refused('WRONG_DEVICE');
    if (waiting.has(key)) throw refused('BUSY');
    const id = randomUUID();
    native.restrictResultBroadcast();
    const ticket = native.reserveObservation(id,'page_read');
    if (!ticket) throw refused('CONTINUITY_REQUIRED');
    const signal = native.currentSignal();
    const deadline = Date.now() + 45000;
    return new Promise((resolve,reject) => {
        const abort = () => end('CANCELLED');
        const timer = setTimeout(() => end('EXPIRED'),45000);
        const live = () => owner.isCurrent() && Date.now() < deadline;
        // The observation belongs to the original invocation; a prompt id
        // authorizes only a single preview within the current grant version.
        const job = {id,peer:c.peer,version:c.ws.coreWsBinding.browserGrantVersion,live,end,
            reconnected:false,approved:false,readRequested:false,
            prompt: socket => send(socket,{type:'request',id:job.id,work:owner.workId.slice(0,12),agent:topic.ownerId,deadline})};
        function end(error,text) {
            if (waiting.get(key) !== job) return;
            waiting.delete(key);
            clearTimeout(timer);
            signal.removeEventListener('abort',abort);
            const socket = connections.get(key);
            const bound = socket?.peer === c.peer && socket.ws.coreWsBinding.browserGrantVersion === job.version && current(socket);
            if (!error && (!bound || !live())) error = 'CANCELLED';
            if (bound && live()) {
                const recorded = native.observeReceipt({pluginName:'ChromeBridge',requestId:id,ticket,
                    status:error?'error':'returned',reconnected:job.reconnected});
                if (!recorded) error = 'UNVERIFIED';
            }
            if (bound) send(socket,{type:'end',id:job.id});
            if (error) reject(!job.readRequested || error==='DECLINED' ? refused(error) : Error('DESKTOP_BROWSER_'+error));
            else resolve(text);
        }
        waiting.set(key,job);
        signal.addEventListener('abort',abort,{once:true});
        if (!live() || !job.prompt(c)) end('OFFLINE');
    });
}
module.exports = { attach, request, refused };
