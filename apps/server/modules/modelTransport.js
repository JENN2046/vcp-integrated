'use strict';

// A single HTTPS origin may use a different dial address. The original URL,
// Host, SNI, certificate verification, body, and caller retry policy stay intact.
const https = require('node:https');
const tls = require('node:tls');
const { isIP } = require('node:net');

const networkFailures = new Set([
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
    'EHOSTDOWN', 'EPIPE', 'EADDRNOTAVAIL', 'ENETDOWN'
]);

function createTransport(origin, address) {
    const target = new URL(origin);
    if (origin !== target.origin || target.protocol !== 'https:' || isIP(target.hostname) || !isIP(address)) {
        throw new Error('Invalid direct model origin or address');
    }
    const name = target.hostname;
    const port = Number(target.port || 443);
    const matches = url => new URL(url).origin === origin;

    // Keep HTTP bytes queued in the client until a verified socket is ready.
    // There is no HTTP retry here, even on a reset before the first response.
    function connect(options, ready) {
        const host = options.hostname || options.host;
        if (host !== name || Number(options.port || 443) !== port || options.protocol !== 'https:') {
            return ready(new Error('Model transport origin mismatch'));
        }
        function dial(direct) {
            const socket = tls.connect({
                host: direct ? address : name, port, servername: name,
                rejectUnauthorized: true, ALPNProtocols: ['http/1.1']
            });
            const timer = setTimeout(() => {
                socket.destroy(Object.assign(new Error('Model TLS timeout'), { code: 'ETIMEDOUT' }));
            }, direct ? 2000 : 8000);
            timer.unref();
            function failed(error) {
                clearTimeout(timer);
                socket.removeListener('secureConnect', connected);
                socket.destroy();
                if (direct && networkFailures.has(error.code)) {
                    console.warn('[ModelTransport] direct connect failed, using public DNS:', error.code);
                    return dial(false);
                }
                ready(error);
            }
            function connected() {
                clearTimeout(timer);
                socket.removeListener('error', failed);
                socket.setNoDelay(true);
                console.info('[ModelTransport] verified TLS:', direct ? 'direct' : 'public');
                ready(null, socket);
            }
            socket.once('error', failed);
            socket.once('secureConnect', connected);
        }
        dial(true);
    }

    const agent = new https.Agent({ keepAlive: true, scheduling: 'lifo', maxSockets: 10000 });
    agent.createConnection = connect;
    let pool;
    return {
        agentFor(url) { return matches(url) ? agent : undefined; },
        dispatcherFor(url) {
            if (!matches(url)) return;
            const { Pool } = require('undici');
            return pool ??= new Pool(origin, { connect });
        }
    };
}

let active;
function transport() {
    const origin = process.env.VCP_MODEL_DIRECT_ORIGIN;
    const ip = process.env.VCP_MODEL_DIRECT_IP;
    if (!origin || !ip) return;
    return active ??= createTransport(origin, ip);
}

function agentFor(url) { return transport()?.agentFor(url); }
function fetchOptions(url) {
    const dispatcher = transport()?.dispatcherFor(url);
    return dispatcher ? { dispatcher } : {};
}
function axiosOptions(url) {
    const httpsAgent = agentFor(url);
    return httpsAgent ? { httpsAgent, proxy: false } : {};
}
async function fetchImpl(url, options) {
    const { default: fetch } = await import('node-fetch');
    return fetch(url, agentFor(url) ? { ...options, agent: agentFor } : options);
}

module.exports = { createTransport, agentFor, fetchOptions, axiosOptions, fetchImpl };
