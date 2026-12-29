'use strict';

// Only a user-selected, independently checked local ZIP. No network feed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const run = require('node:util').promisify(execFile);
const { acquireUpdateLock, checkStagingCapacity } = require('./update-manager');
const { resolveStateRoot } = require('./launch-protocol');
const { profileProof, keychainTiming } = require('./mac-profile.cjs');
const { resolveContainedPath, validateRuntimePolicy, NATIVE_MODULES } = require('./runtime-closure');
const { verifyPackagedCdsAuthority, verifyPackagedRuntime } = require('./packed-runtime');

function check(condition, message) {
    if (!condition) throw new Error(message);
}

function parseDigest(text, name) {
    const matches = text.split(/\r?\n/).map(line => /^([a-f0-9]{64}) [ *](.+)$/i.exec(line))
        .filter(row => row && row[2] === name);
    check(matches.length === 1, '校验清单必须且只能包含一条同名 ZIP 记录。');
    return matches[0][1].toLowerCase();
}

async function sha256(file) {
    const hash = crypto.createHash('sha256');
    for await (const data of fs.createReadStream(file)) hash.update(data);
    return hash.digest('hex');
}

// Mirror Electron's macOS main-process helper lookup. A correctly signed
// renamed bundle can still trap before JS and the keychain handshake start.
function checkElectronHelper(contents, bundleName) {
    const found = ['Electron', bundleName].some(name => {
        if (!name || name.includes('/')) return false;
        const helper = name + ' Helper';
        const file = path.join(contents, 'Frameworks', helper + '.app', 'Contents', 'MacOS', helper);
        try {
            fs.accessSync(file, fs.constants.X_OK);
            return fs.statSync(file).isFile();
        } catch { return false; }
    });
    check(found, '找不到与应用名称匹配的 Electron Helper，不能启动此版本。');
}

async function verifyApp(bundle, expectedId, arch) {
    const contents = path.join(bundle, 'Contents');
    const resourcesDirectory = path.join(contents, 'Resources');
    check(fs.lstatSync(bundle).isDirectory() && fs.realpathSync(bundle) === bundle, '应用路径必须为实际目录。');
    for (const file of [contents, resourcesDirectory, path.join(contents, 'Info.plist'),
        path.join(resourcesDirectory, 'app.asar'), path.join(resourcesDirectory, 'vcp-runtime-closure.json')]) {
        check(fs.realpathSync(file) === file, '应用资源不能通过符号链接重定向。');
    }
    await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', bundle]);
    const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(contents, 'Info.plist')]);
    check(stdout.trim() === expectedId, '应用标识不一致。');
    const name = await run('/usr/bin/plutil', ['-extract', 'CFBundleName', 'raw', path.join(contents, 'Info.plist')]);
    checkElectronHelper(contents, name.stdout.trim());
    const manifest = JSON.parse(fs.readFileSync(path.join(resourcesDirectory, 'vcp-runtime-closure.json'), 'utf8'));
    check(manifest.platform === 'darwin' && manifest.arch === arch && /^[a-f0-9]{40}$/.test(manifest.buildId), '平台、架构或构建编号不匹配。');
    check(validateRuntimePolicy(manifest).ok, '运行闭包策略不匹配。');
    const entries = new Set();
    for (const row of manifest.files) {
        const file = resolveContainedPath(resourcesDirectory, row.path);
        check(path.relative(resourcesDirectory, file) === row.path && !entries.has(row.path) &&
            /^[0-9a-f]{64}$/.test(row.sha256) && Number.isSafeInteger(row.size) && row.size >= 0, '文件清单含无效路径或摘要。');
        entries.add(row.path);
        for (const dir of ['app.asar.unpacked', 'app', 'app.asar']) {
            const filename = path.join(resourcesDirectory, dir, row.path);
            if (fs.existsSync(filename)) check(fs.realpathSync(filename).startsWith(resourcesDirectory + path.sep), '文件路径越界。');
        }
    }
    for (const id of NATIVE_MODULES) {
        const binaries = manifest.nativeModules?.find(row => row.id === id)?.binaries;
        check(binaries?.length && binaries.every(file => entries.has(file)), '缺少原生组件。');
    }
    const required = ['main.js', 'desktop-entry.cjs', 'modules/bootstrap/mac-profile.cjs',
        'modules/bootstrap/mac-update.cjs', 'modules/bootstrap/mac-update-worker.cjs'];
    check(required.every(name => entries.has(name)), '此版本不支持原位接续。');
    const helper = path.join(contents, 'Helpers/vcp-bundle-swap');
    check(fs.realpathSync(helper) === helper && fs.statSync(helper).isFile(), '缺少更新组件。');
    fs.accessSync(helper, fs.constants.X_OK);
    const asar = { extractFile: (archive, file) => fs.readFileSync(path.join(archive, file)) };
    check(verifyPackagedRuntime({ resourcesDirectory, manifest, asar }).ok, '应用文件与发行清单不匹配。');
    await verifyPackagedCdsAuthority({ resourcesDirectory, manifest });
    return manifest.buildId;
}

// Both the menu and the worker check the same pair. The worker also pins
// the two revisions selected before quit against changes during handoff.
async function verifyUpdatePair({ installed, candidate, expectedId, arch = process.arch, current, next }, verify = verifyApp) {
    const target = await verify(candidate, expectedId, arch);
    const source = await verify(installed, expectedId, arch);
    check(target !== source, '当前已经是这个版本。');
    check((current === undefined && next === undefined) || (current === source && next === target), 'Build changed');
    return { current: source, next: target };
}

async function stage({ installed, archive, digest, expectedId, arch, unpack, verify = verifyApp }) {
    const parent = path.dirname(installed);
    const stat = fs.lstatSync(archive);
    check(stat.isFile() && stat.size > 0, '请选择完整的本地 ZIP。');
    checkStagingCapacity({ stateRoot: parent, manifest: { files: [{ size: stat.size * 2 }] } });
    const temp = fs.mkdtempSync(path.join(parent, '.vcp-update-'));
    try {
        const copy = path.join(temp, 'candidate.zip');
        // Preserve the download's quarantine metadata in both copy and extraction.
        if (process.platform === 'darwin') await run('/usr/bin/ditto', ['--qtn', archive, copy]);
        else await fs.promises.copyFile(archive, copy, fs.constants.COPYFILE_EXCL);
        check(await sha256(copy) === digest, 'ZIP 与可信清单不匹配，已保留当前版本。');
        const dir = path.join(temp, 'unpacked');
        fs.mkdirSync(dir);
        if (unpack) await unpack(copy, dir);
        else await run('/usr/bin/ditto', ['--qtn', '-x', '-k', copy, dir]);
        const apps = fs.readdirSync(dir).filter(file => file.endsWith('.app'));
        check(apps.length === 1, '归档必须包含一个应用。');
        const candidate = path.join(dir, apps[0]);
        const { current, next } = await verifyUpdatePair({ installed, candidate, expectedId, arch }, verify);
        fs.unlinkSync(copy);
        return { installed, candidate, temp, current, next, expectedId };
    } catch (error) {
        await fs.promises.rm(temp, { recursive: true, force: true });
        throw error;
    }
}

function localUpdateMenu({ app, dialog, profile, canStart }) {
    let busy = false;
    return {
        label: '从本地安装更新…',
        async click() {
            if (busy) return;
            if (!canStart()) {
                dialog.showErrorBox('稍后再更新', '请先结束本机终端和正在执行的操作。');
                return;
            }
            busy = true;
            let plan, lock, scheduled = false;
            try {
                const selected = await dialog.showOpenDialog({ title: '选择可信来源的 VCPChat ZIP', properties: ['openFile'], filters: [{ name: 'ZIP', extensions: ['zip'] }] });
                if (selected.canceled) return;
                const archive = selected.filePaths[0];
                const sums = await dialog.showOpenDialog({ title: '选择从可信渠道核对过的 SHA256SUMS 校验清单', properties: ['openFile'] });
                if (sums.canceled) return;
                check(fs.statSync(sums.filePaths[0]).size <= 1024 * 1024, '校验清单过大。');
                const digest = parseDigest(fs.readFileSync(sums.filePaths[0], 'utf8'), path.basename(archive));
                const choice = await dialog.showMessageBox({
                    type: 'question', message: '校验后退出并安装更新？',
                    detail: path.basename(archive) + '\nSHA-256  ' + digest + '\n请与可信发布记录核对。只替换应用，保留当前配置和上个版本。',
                    buttons: ['取消', '校验并更新'], defaultId: 0, cancelId: 0
                });
                if (choice.response !== 1) return;
                const proof = profileProof(profile);
                const stateRoot = resolveStateRoot();
                fs.mkdirSync(stateRoot, { recursive: true });
                lock = acquireUpdateLock(stateRoot);
                const installed = path.dirname(path.dirname(process.resourcesPath));
                const info = path.join(installed, 'Contents', 'Info.plist');
                const expectedId = (await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', info])).stdout.trim();
                plan = await stage({ installed, archive, digest, expectedId, arch: process.arch });
                check(canStart() && profileProof(profile) === proof, '当前有本机操作尚未完成，未切换版本。');
                const onQuit = () => {
                    const worker = spawn(process.execPath, [path.join(__dirname, 'mac-update-worker.cjs'),
                        JSON.stringify({ ...plan, stateRoot, profile, proof, parent: process.pid, test: process.env.VCPCHAT_E2E_TEST === '1' })], {
                        env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ELECTRON_RUN_AS_NODE: '1' },
                        cwd: plan.temp, detached: true, stdio: 'ignore'
                    });
                    worker.unref();
                };
                app.once('quit', onQuit);
                // The normal quit guard can refuse while local work is active.
                // A refused update must not run on an unrelated later quit.
                app.once('vcp:update-cancelled', () => {
                    app.off('quit', onQuit);
                    busy = false;
                    void fs.promises.rm(plan.temp, { recursive: true, force: true }).catch(() => {});
                });
                scheduled = true;
                app.quit();
            } catch (error) {
                if (plan) await fs.promises.rm(plan.temp, { recursive: true, force: true });
                dialog.showErrorBox('更新未执行', error.message);
            } finally {
                lock?.release();
                if (!scheduled) busy = false;
            }
        }
    };
}

async function checkStartup({ profile, nativeSyncLifecycle, chatDataService, buildId }) {
    check(process.env.VCPCHAT_UPDATE_PROFILE_PROOF === profileProof(profile), '更新期间设备绑定发生变化。');
    const manifest = JSON.parse(fs.readFileSync(path.join(process.resourcesPath, 'vcp-runtime-closure.json'), 'utf8'));
    check(manifest.buildId === buildId, '更新版本与启动目标不一致。');
    if (chatDataService) {
        const state = await chatDataService.status();
        check(state?.status !== 'unavailable' && !chatDataService.lastStartError, '本地数据服务未就绪。');
    }
    const marker = path.join(profile, '.vcp-core', 'profile.json');
    if (fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')).remote) {
        const runtime = await nativeSyncLifecycle?.ready;
        const session = await runtime?.getSessionStatus?.();
        check(session?.authenticated && session.read, '原有设备尚未恢复认证。');
        const signer = runtime.dailySigner?.();
        return { pairedCore: 'authenticated', ...keychainTiming(), ...(signer && {
            dailySigner: signer.revokeOnly ? 'revoke-only' : signer.fingerprint ? 'enrolled' : 'unregistered'
        }) };
    }
    return {};
}
module.exports = { localUpdateMenu, checkElectronHelper, verifyApp, verifyUpdatePair, parseDigest, stage, sha256, checkStartup };
