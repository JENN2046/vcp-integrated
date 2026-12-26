'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const server = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'auth-test-'));
const previous = process.env.VCP_PLUGIN_DATA_DIR;
test.after(() => {
    if (previous === undefined) delete process.env.VCP_PLUGIN_DATA_DIR;
    else process.env.VCP_PLUGIN_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
});
function fixture(managed = true) {
    const dir = fs.mkdtempSync(path.join(root, 'case-'));
    const source = path.join(dir, 'Plugin/UserAuth');
    const data = path.join(dir, 'data');
    if (managed) process.env.VCP_PLUGIN_DATA_DIR = data;
    else delete process.env.VCP_PLUGIN_DATA_DIR;
    for (const name of ['Plugin/UserAuth/auth.js', 'modules/pluginData.js', 'modules/captchaDecoder.js', 'modules/userAuthCode.js']) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.copyFileSync(path.join(server, name), path.join(dir, name));
    }
    fs.symlinkSync(path.dirname(path.dirname(require.resolve('proper-lockfile/package.json'))), path.join(dir, 'node_modules'), 'junction');
    const script = path.join(source, 'auth.js');
    const run = async () => (await execFile(process.execPath, [script], { cwd: source })).stdout;
    return { dir, source, data, run, legacy: path.join(source, 'code.bin'), file: path.join(data, 'UserAuth/code.bin'),
        auth: require(script), store: require(path.join(dir, 'modules/userAuthCode')),
        get: require(path.join(dir, 'modules/captchaDecoder')).getAuthCode };
}
function synthetic(f) {
    return Buffer.from(f.auth.encodeToBrackets(f.auth.generateRealAuthCode())).toString('base64');
}

test('standalone uses source and direct runs still refresh', async () => {
    const f = fixture(false);
    assert.ok(await f.run() === await f.get());
    const before = fs.statSync(f.legacy).ino;
    assert.ok(await f.run() === await f.get());
    assert.notEqual(fs.statSync(f.legacy).ino, before);
    assert.ok(!fs.existsSync(f.file));
});

test('managed concurrent self-healing never executes writable JS', async () => {
    const f = fixture();
    fs.mkdirSync(path.dirname(f.file), { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(path.dirname(f.file), 'auth.js'), 'throw Error("untrusted")');
    const values = await Promise.all(Array.from({ length: 10 }, () => f.get()));
    assert.ok(values.every(v => /^[1-9]\d{5}$/.test(v) && v === values[0]));
    assert.ok(!fs.existsSync(f.legacy));
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(f.file)).mode & 0o777, 0o700);
    }
    const before = fs.statSync(f.file).mtimeMs;
    assert.ok(await f.get() === values[0]);
    assert.equal(fs.statSync(f.file).mtimeMs, before);
});

test('legacy is copied unchanged, then managed wins', async () => {
    const f = fixture();
    const old = synthetic(f);
    fs.writeFileSync(f.legacy, old);
    const value = await f.run();
    for (const file of [f.file, f.legacy]) assert.ok(fs.readFileSync(file, 'utf8') === old);
    fs.writeFileSync(f.legacy, 'broken');
    assert.ok(await f.get() === value);
    assert.ok(fs.readFileSync(f.file, 'utf8') === old);
});

test('invalid managed data fails closed even during rotation', async () => {
    const f = fixture();
    fs.writeFileSync(f.legacy, synthetic(f));
    fs.mkdirSync(path.dirname(f.file), { recursive: true });
    for (const bad of ['', 'broken', Buffer.from('['.repeat(10)).toString('base64')]) {
        fs.writeFileSync(f.file, bad);
        assert.equal(f.store.hasAuthCode(), false);
        await assert.rejects(f.get, /INVALID/);
        await assert.rejects(() => f.auth.generateAndSaveAuthCode(), /INVALID/);
        assert.ok(fs.readFileSync(f.file, 'utf8') === bad);
    }
    fs.unlinkSync(f.file);
    fs.mkdirSync(f.file);
    await assert.rejects(f.get, /EISDIR|INVALID/);
});

const posix = { skip: process.platform === 'win32' || process.getuid?.() === 0 };
test('read-only managed directory: no source writes, migration warning, no disclosure', posix, async t => {
    const f = fixture();
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => warnings.push(args));
    fs.mkdirSync(f.data, { mode: 0o500 });
    try {
        await assert.rejects(f.get, { code: 'EACCES' });
        assert.ok(!fs.existsSync(f.legacy));
        fs.writeFileSync(f.legacy, synthetic(f));
        const value = await f.get();
        assert.ok(value && !fs.existsSync(f.file));
        assert.ok(warnings.length && !JSON.stringify(warnings).includes(value));
    } finally {
        fs.chmodSync(f.data, 0o700);
    }
    await f.get();
    fs.chmodSync(f.file, 0);
    try {
        await assert.rejects(f.get, { code: 'EACCES' });
        assert.equal(f.store.hasAuthCode(), false);
    } finally {
        fs.chmodSync(f.file, 0o600);
    }
});

test('concurrent static children share first creation', async () => {
    const f = fixture();
    const results = await Promise.all(Array.from({ length: 6 }, f.run));
    const value = await f.get();
    assert.ok(results.every(item => item === value));
    assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['code.bin']);
});

// Exercise the actual host methods and route using the native VM test seam.
test('read-only source: static env, admin gates, decoder, chat and dashboard', posix, async () => {
    const f = fixture();
    const src = file => fs.readFileSync(path.join(server, file), 'utf8').replaceAll('\r\n', '\n');
    const plugin = src('Plugin.js');
    const source = { name: 'UserAuth', basePath: f.source };
    const runtimeIssues = new WeakMap();
    const context = { path, __dirname: f.dir, runtimeIssues, managedAuthDenied: () => false, getAuthCode: f.get, hasAuthCode: f.store.hasAuthCode,
        nativeExecution: { isCoreTurn: () => true }, process: { env: { VCP_PLUGIN_DATA_DIR: f.data } },
        trust: { isReservedEnv: () => false } };
    const manager = { plugins: new Map([['UserAuth', source]]) };
    for (const name of ['_adminConfigured', '_isExternalPluginManifest', '_getDecryptedAuthCode', '_buildPluginProcessEnv']) {
        const start = plugin.search(new RegExp('^    (async )?' + name + '[(]', 'm'));
        assert.ok(start >= 0);
        Object.assign(manager, vm.runInNewContext('({' + plugin.slice(start, plugin.indexOf('\n    }', start) + 6) + '})', context));
    }
    const env = manager._buildPluginProcessEnv(source);
    assert.equal(env.VCP_PLUGIN_DATA_DIR, f.data);
    fs.chmodSync(f.source, 0o500);
    try {
        assert.equal(manager._adminConfigured(), false);
        const { stdout } = await execFile(process.execPath, ['auth.js'], { cwd: f.source, env });
        assert.ok(stdout && manager._adminConfigured() && !fs.existsSync(f.legacy));
        assert.ok(await manager._getDecryptedAuthCode() === stdout);
        const chat = src('modules/chatCompletionHandler.js');
        const get = vm.runInNewContext('(' + chat.slice(chat.indexOf('async function getRealAuthCode'), chat.indexOf('function applyModelFallbackForAttempt')) + ')', context);
        assert.ok(await get() === stdout);
        const routes = src('routes/admin/system.js');
        const start = routes.indexOf("router.get('/user-auth-code'");
        let handler, result;
        vm.runInNewContext(routes.slice(start, routes.indexOf('\n    });', start) + 8), {
            ...context, router: { get: (_, callback) => { handler = callback; } }
        });
        await handler({}, { json: body => { result = body; } });
        assert.ok(result.success && result.code === stdout);
        for (const change of [{ isDistributed: true }, { pluginSource: 'external' }, { basePath: f.data }]) {
            manager.plugins.set('UserAuth', { ...source, ...change });
            assert.equal(manager._adminConfigured(), false);
        }
        manager.plugins.set('UserAuth', source);
        runtimeIssues.set(source, 'STATIC_REFRESH_FAILED');
        assert.equal(manager._adminConfigured(), false);
    } finally {
        fs.chmodSync(f.source, 0o700);
    }
});
