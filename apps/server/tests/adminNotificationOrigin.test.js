'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { BROWSER_NOTIFICATION_PATH, issueBrowserNotificationTicket, verifyBrowserNotificationTicket } = require('../modules/browserNotificationTicket');

const source = fs.readFileSync(path.join(__dirname, '../routes/admin/system.js'), 'utf8');
const routeStart = source.indexOf("router.get('/notifications/connection',");
const routeEnd = source.indexOf('\n\n    return router;', routeStart);
assert.ok(routeStart >= 0 && routeEnd > routeStart);

// Reuse the native tests' VM seam: execute the actual route, without loading
// unrelated weather/PM2 modules or opening a socket. All credentials are synthetic.
function connection(headers = {}, protocol = 'http', env = { VCP_Key: 'synthetic-key', PORT: '18081' }) {
    let handler;
    const errors = [];
    vm.runInNewContext(source.slice(routeStart, routeEnd), {
        URL, BROWSER_NOTIFICATION_PATH, issueBrowserNotificationTicket,
        websocketKey: () => env.VCP_Key,
        process: { env: { ...env } },
        console: { error(...args) { errors.push(args); } },
        router: {
            get(route, callback) {
                assert.equal(route, '/notifications/connection');
                handler = callback;
            }
        }
    }, { filename: 'native-notifications-route.js' });
    const response = {
        statusCode: 200,
        headers: {},
        set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = JSON.parse(JSON.stringify(body)); return this; }
    };
    handler({ headers, protocol }, response);
    return { status: response.statusCode, body: response.body, headers: response.headers, errors };
}

function successful(result) {
    assert.equal(result.status, 200);
    assert.equal(result.body.success, true);
    assert.deepEqual(result.errors, []);
    assert.equal(result.headers['cache-control'], 'no-store');
    return new URL(result.body.connection.wsUrl);
}

test('direct admin Host keeps native main PORT and existing response fields', () => {
    const result = connection({ host: 'desktop.example:6006' }, 'http', { VCP_Key: 'synthetic-key', PORT: '6005' });
    const url = successful(result);
    assert.equal(url.origin, 'ws://desktop.example:6005');
    assert.equal(result.body.connection.port, 6005);
    assert.equal(result.body.connection.hostname, 'desktop.example');
});

test('missing Host and PORT keep native localhost:6005 fallback', () => {
    const result = connection({}, 'http', { VCP_Key: 'synthetic-key' });
    assert.equal(successful(result).origin, 'ws://localhost:6005');
    assert.equal(result.body.connection.port, 6005);
});

test('direct IPv6 remains bracketed and uses main PORT', () => {
    const result = connection({ host: '[::1]:18082' });
    assert.equal(successful(result).origin, 'ws://[::1]:18081');
    assert.equal(result.body.connection.port, 18081);
});

test('trusted proxy full external authority overrides internal main port', () => {
    const result = connection({ host: '127.0.0.1:18081', 'x-forwarded-host': 'core.example:18443', 'x-forwarded-proto': 'https' });
    assert.equal(successful(result).origin, 'wss://core.example:18443');
    // PORT remains the native main-port metadata; wsUrl is the client endpoint.
    assert.equal(result.body.connection.port, 18081);
    assert.equal(result.body.connection.hostname, 'core.example');
});

test('HTTPS proxy without an explicit port uses standard 443', () => {
    const result = connection({ 'x-forwarded-host': 'core.example', 'x-forwarded-proto': 'https' });
    const url = successful(result);
    assert.equal(url.origin, 'wss://core.example');
    assert.equal(url.port, '');
});

test('explicit HTTPS default port is canonicalized', () => {
    const result = connection({ 'x-forwarded-host': 'core.example:443', 'x-forwarded-proto': 'https' });
    assert.equal(successful(result).origin, 'wss://core.example');
});

test('HTTP proxy without a port uses standard 80', () => {
    const result = connection({ 'x-forwarded-host': 'core.example', 'x-forwarded-proto': 'http' });
    assert.equal(successful(result).origin, 'ws://core.example');
});

test('proxy IPv6 preserves its explicit external port', () => {
    const result = connection({ 'x-forwarded-host': '[2001:db8::1]:18443', 'x-forwarded-proto': 'https' });
    assert.equal(successful(result).origin, 'wss://[2001:db8::1]:18443');
});

test('legacy forwarded scheme without forwarded Host still uses main PORT', () => {
    const result = connection({ host: 'desktop.example:18082', 'x-forwarded-proto': 'https' });
    assert.equal(successful(result).origin, 'wss://desktop.example:18081');
});

test('ordinary header whitespace and scheme casing normalize without changing authority', () => {
    const result = connection({ 'x-forwarded-host': ' Core.Example:18443 ', 'x-forwarded-proto': ' HTTPS ' });
    assert.equal(successful(result).origin, 'wss://core.example:18443');
});

test('missing native key retains the existing unavailable response', () => {
    const result = connection({ 'x-forwarded-host': 'core.example:18443', 'x-forwarded-proto': 'https' }, 'http', { PORT: '18081' });
    assert.equal(result.status, 503);
    assert.equal(result.body.success, false);
    assert.equal(result.body.connection, undefined);
    assert.deepEqual(result.errors, []);
});

test('browser uses the native short-lived notification ticket and never receives the host key', () => {
    const key = 'synthetic /?&测试';
    const result = connection({ 'x-forwarded-host': 'core.example:18443', 'x-forwarded-proto': 'https' }, 'http', { VCP_Key: key, PORT: '18081' });
    const url = successful(result);
    assert.equal(url.pathname, BROWSER_NOTIFICATION_PATH);
    assert.equal(verifyBrowserNotificationTicket(key, url.searchParams.get('ticket')), true);
    assert.equal(url.searchParams.get('deviceName'), 'AdminPanel-Vue-Notifications');
    assert.equal(verifyBrowserNotificationTicket('other-synthetic-key', url.searchParams.get('ticket')), false);
    assert.equal(result.body.connection.vcpKey, undefined);
    assert.equal(JSON.stringify(result.body).includes(key), false);
});

test('malformed or ambiguous authority is rejected without returning a key or echoing input', () => {
    const invalidHosts = ['', ['core.example'], 'core.example,other.example', 'https://core.example',
        'core.example/path', 'core.example?credential=value', 'core.example#fragment',
        'user:password@core.example', 'core.example\\path', 'core.example\nother',
        'core.example:99999', '2001:db8::1', '[::1'];
    for (const host of invalidHosts) {
        const result = connection({ 'x-forwarded-host': host, 'x-forwarded-proto': 'https' });
        assert.equal(result.status, 400, JSON.stringify(host));
        assert.deepEqual(result.body, { success: false, error: '通知连接的地址标头无效。' });
        assert.deepEqual(result.errors, []);
    }
});

test('unsupported or ambiguous forwarded scheme is rejected', () => {
    for (const proto of ['ftp', 'https, http', ['https'], '']) {
        const result = connection({ 'x-forwarded-host': 'core.example:18443', 'x-forwarded-proto': proto });
        assert.equal(result.status, 400, JSON.stringify(proto));
        assert.deepEqual(result.body, { success: false, error: '通知连接的地址标头无效。' });
        assert.deepEqual(result.errors, []);
    }
});
