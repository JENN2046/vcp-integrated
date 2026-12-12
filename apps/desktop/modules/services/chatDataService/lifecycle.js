'use strict';

const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const readline = require('readline');
const { stopOwnedChild } = require('../stopOwnedChild.cjs');
const EventEmitter = require('events');
const { verifyAuthorityBinary, verifyAuthorityBinarySync, AuthorityControl } = require('./authorityControl');

const { ChatDataServiceClient, ChatDataServiceError } = require('./client');

const PROTOCOL_VERSION = 3;
const SCHEMA_VERSION = 3;
const CDS_STORAGE_DIRECTORY = '.vcp-cds';
const LEGACY_STORAGE_DIRECTORY = 'databases';

class ChatDataServiceLifecycle extends EventEmitter {
    constructor(options = {}) {
        super();
        this.appDataPath = options.appDataPath;
        this.authorityManifestPath = options.authorityManifestPath;
        this.onAuthorityReady = options.onAuthorityReady;
        this.onAuthorityFault = options.onAuthorityFault || (() => {});
        this.authorityControl = null;
        this.binaryPath = options.binaryPath || resolveDefaultBinaryPath();
        this.enabled = options.enabled !== false;
        this.notifyEnabled = options.notifyEnabled !== false;
        this.tantivyEnabled = options.tantivyEnabled !== false;
        this.startupTimeoutMs = options.startupTimeoutMs || 30_000;
        this.recoveryTimeoutMs = options.recoveryTimeoutMs || 180_000;
        this.maxRestarts = options.maxRestarts || 5;
        this.logger = options.logger || console;

        this.process = null;
        this.client = null;
        this.handshake = null;
        this.startPromise = null;
        this.stopPromise = null;
        this.restartTimer = null;
        this.stabilityTimer = null;
        this.restartAttempts = 0;
        this.stopping = false;
        this.circuitOpen = false;
        // 最近一次 start() 的失败原因；用于区分瞬态故障（重启有意义）与
        // 确定性失败（retryable=false，如版本不匹配——重启必然复现）。
        this.lastStartError = null;
    }

    get isReady() {
        return Boolean(this.client && this.process && !this.process.killed);
    }

    async start() {
        if (!this.enabled) return null;
        if (this.client) return this.client;
        if (this.startPromise) return this.startPromise;
        if (this.circuitOpen) {
            const error = new ChatDataServiceError('VCP-CDS restart circuit is open.', {
                code: 'CIRCUIT_OPEN',
                retryable: false
            });
            if (!this.lastStartError) this.lastStartError = error;
            throw error;
        }
        if (!this.appDataPath) {
            const error = new ChatDataServiceError('Missing AppData path for VCP-CDS.', {
                code: 'INVALID_CONFIGURATION'
            });
            this.lastStartError = error;
            throw error;
        }
        if (!fs.existsSync(this.binaryPath)) {
            const error = new ChatDataServiceError(
                `VCP-CDS binary was not found at ${this.binaryPath}.`,
                { code: 'BINARY_NOT_FOUND', retryable: false }
            );
            this.lastStartError = error;
            throw error;
        }

        await verifyAuthorityBinary(this.binaryPath, this.authorityManifestPath);
        // stop() can complete while verification awaits, before a child exists.
        // Never create a new writer after the host has already stopped CDS.
        if (!this.enabled || this.stopping) return null;
        if (this.process) throw new ChatDataServiceError('Previous CDS exit is unconfirmed.', { code: 'HISTORY_AUTHORITY_OLD_CHILD_PENDING', retryable: false });
        this.stopping = false;
        this.startPromise = this._spawnAndWaitForReady();
        const child = this.process;
        const stillStarting = () => this.enabled && !this.stopping && child && this.process === child && !child.killed;
        try {
            const client = await this.startPromise;
            if (!stillStarting()) return null;
            this.client = client;
            await this.onAuthorityReady?.(this);
            if (!stillStarting()) return null;
            this.lastStartError = null;
            this._scheduleStabilityReset();
            this.emit('ready', this.handshake);
            return this.client;
        } catch (error) {
            this.lastStartError = error;
            throw error;
        } finally {
            this.startPromise = null;
        }
    }

    async _spawnAndWaitForReady() {
        return new Promise((resolve, reject) => {
            let settled = false;
            let handshakeReceived = false;
            let healthPending = false;
            let recoveryStarted = false;
            let stage = 'spawn';
            const startedAt = Date.now();
            const args = [
                '--app-data', this.appDataPath,
                '--storage-layout', 'cds-v1',
                '--port', '0',
                '--notify-enabled', String(this.notifyEnabled),
                '--tantivy-enabled', String(this.tantivyEnabled)
            ];
            const child = spawn(this.binaryPath, args, {
                cwd: path.dirname(this.binaryPath),
                windowsHide: true,
                env: { ...process.env, VCP_CDS_MANAGED_PARENT_PIPE: '1', VCP_CDS_STARTUP_PROGRESS: '1' },
                stdio: ['pipe', 'pipe', 'pipe']
            });
            this.process = child;
            let timeout;
            const fail = (error, kill = true) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                // Persist before kill: exit may run before start()'s catch.
                this.lastStartError = error;
                if (kill) child.kill();
                reject(error);
            };
            const armTimeout = (duration, recovering) => {
                clearTimeout(timeout);
                timeout = setTimeout(() => {
                    fail(new ChatDataServiceError(
                        `VCP-CDS ${recovering ? 'recovery' : 'startup'} timed out at ${stage} after ${Date.now() - startedAt}ms.`,
                        {
                            code: recovering ? 'RECOVERY_TIMEOUT' : 'STARTUP_TIMEOUT',
                            retryable: !recovering
                        }
                    ));
                }, duration);
            };
            armTimeout(this.startupTimeoutMs, false);
            const stages = new Set([
                'database_open', 'integrity_check', 'integrity_complete',
                'database_ready', 'watcher_start', 'watcher_ready'
            ]);
            const stdout = readline.createInterface({ input: child.stdout });
            stdout.on('line', async line => {
                if (this.authorityControl?.receive(line)) return;
                if (settled || healthPending || !line.trim()) return;
                try {
                    const handshake = JSON.parse(line);
                    if (handshake?.type === 'startup_progress') {
                        if (handshake.protocolVersion !== PROTOCOL_VERSION || !stages.has(handshake.stage)) {
                            throw new ChatDataServiceError('Invalid VCP-CDS startup progress.', {
                                code: 'INVALID_HANDSHAKE', retryable: false
                            });
                        }
                        // Only the first database_open grants a recovery budget.
                        // Repeated progress cannot extend this absolute deadline.
                        if (!recoveryStarted && handshake.stage !== 'database_open') {
                            throw new ChatDataServiceError('VCP-CDS startup progress is out of order.', {
                                code: 'INVALID_HANDSHAKE', retryable: false
                            });
                        }
                        if (!recoveryStarted) {
                            recoveryStarted = true;
                            armTimeout(this.recoveryTimeoutMs, true);
                        }
                        stage = handshake.stage;
                        const progress = { stage, elapsedMs: Date.now() - startedAt };
                        this.logger.info?.(`[VCP-CDS] startup stage=${stage} elapsedMs=${progress.elapsedMs}`);
                        this.emit('startup-progress', progress);
                        return;
                    }
                    validateHandshake(handshake);
                    this.authorityControl = new AuthorityControl(child, handshake, this.onAuthorityFault);
                    healthPending = true;
                    stage = 'health';
                    const client = new ChatDataServiceClient({
                        port: handshake.port,
                        authToken: handshake.authToken,
                        protocolVersion: PROTOCOL_VERSION
                    });
                    await client.health();
                    if (settled || this.stopping || this.process !== child) return;
                    handshakeReceived = true;
                    this.handshake = handshake;
                    settled = true;
                    clearTimeout(timeout);
                    resolve(client);
                } catch (error) {
                    fail(error instanceof ChatDataServiceError ? error : new ChatDataServiceError(
                        'VCP-CDS emitted an invalid handshake.',
                        { code: 'INVALID_HANDSHAKE', retryable: true, cause: error }
                    ));
                }
            });
            child.stderr.on('data', data => {
                const line = data.toString().trim();
                if (line) this.logger.info?.(`[VCP-CDS] ${line}`);
            });
            child.once('error', error => {
                fail(new ChatDataServiceError('Failed to launch VCP-CDS.', {
                    code: 'SPAWN_FAILED', retryable: true, cause: error
                }), false);
            });

            child.stdin.on('error', () => this.authorityControl?.disconnect());
            child.once('exit', (code, signal) => {
                this.authorityControl?.disconnect();
                this.authorityControl = null;
                clearTimeout(timeout);
                stdout.close();
                const wasReady = handshakeReceived;
                if (this.process === child) {
                    if (this.stabilityTimer) {
                        clearTimeout(this.stabilityTimer);
                        this.stabilityTimer = null;
                    }
                    this.process = null;
                    this.client = null;
                    this.handshake = null;
                }
                if (!settled) {
                    fail(new ChatDataServiceError(
                        `VCP-CDS exited before ready at ${stage} (code=${code}, signal=${signal}).`,
                        { code: 'EARLY_EXIT', retryable: true }
                    ), false);
                }
                this.emit('exit', { code, signal, wasReady, stopping: this.stopping });
                if (!this.stopping && this.enabled) {
                    if (this._blockNonRetryableRestart(this.lastStartError)) return;
                    this._scheduleRestart();
                }
            });
        });
    }

    _scheduleStabilityReset() {
        if (this.stabilityTimer) clearTimeout(this.stabilityTimer);
        this.stabilityTimer = setTimeout(() => {
            this.stabilityTimer = null;
            if (this.isReady) {
                this.restartAttempts = 0;
            }
        }, 60_000);
    }

    _blockNonRetryableRestart(error) {
        if (!error || error.retryable !== false) return false;
        this.circuitOpen = true;
        const code = error.code || 'UNKNOWN';
        const hint = code === 'PROTOCOL_MISMATCH' || code === 'SCHEMA_MISMATCH'
            ? 'CDS 二进制与插件协议版本不匹配——请重建（cargo build --release）并替换 bin 目录内的 CDS 可执行文件。'
            : code === 'RECOVERY_TIMEOUT'
                ? '数据库恢复超出预算；保留数据库和 WAL，检查磁盘 I/O 与完整性检查耗时后再手动重试，避免重复终止恢复。'
                : '请修复上述启动错误后重启应用。';
        this.logger.error?.(`[VCP-CDS] 启动失败且不可重试（${code}），本会话不再自动重启。${hint}`);
        this.emit('circuit-open', { attempts: this.restartAttempts, reason: code });
        return true;
    }

    _scheduleRestart() {
        if (this.restartTimer || this.circuitOpen) return;
        this.restartAttempts += 1;
        if (this.restartAttempts > this.maxRestarts) {
            this.circuitOpen = true;
            this.emit('circuit-open', { attempts: this.restartAttempts - 1 });
            this.logger.error?.('[VCP-CDS] Restart limit reached; shadow service disabled for this session.');
            return;
        }

        const delayMs = Math.min(30_000, 1000 * (2 ** (this.restartAttempts - 1)));
        this.emit('restart-scheduled', { attempt: this.restartAttempts, delayMs });
        this.restartTimer = setTimeout(async () => {
            this.restartTimer = null;
            try {
                await this.start();
            } catch (error) {
                this.logger.error?.('[VCP-CDS] Restart failed:', error);
                // start() 在 spawn 之前抛出的确定性失败（如 BINARY_NOT_FOUND）
                // 没有进程、不会触发 exit 事件，必须在这里同样熔断。
                if (this._blockNonRetryableRestart(error)) return;
                this._scheduleRestart();
            }
        }, delayMs);
    }

    async stop() {
        this.stopping = true;
        this.enabled = false;
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        if (this.stabilityTimer) {
            clearTimeout(this.stabilityTimer);
            this.stabilityTimer = null;
        }
        if (this.stopPromise) return this.stopPromise;

        this.stopPromise = (async () => {
            const child = this.process;
            if (!child) return;

            if (this.client) {
                try {
                    await this.client.shutdown();
                } catch (error) {
                    this.logger.warn?.('[VCP-CDS] Graceful shutdown request failed:', error.message);
                }
            }

            child.stdin.end();
            await stopOwnedChild(child, { graceMs: 3500 });
        })();

        try {
            await this.stopPromise;
        } finally {
            this.stopPromise = null;
        }
    }

    prepareHistoryAdmission(descriptor) {
        if (!this.authorityControl) throw new ChatDataServiceError('CDS authority unavailable.', { code: 'HISTORY_AUTHORITY_PENDING' });
        return this.authorityControl.prepare(descriptor);
    }
    activateHistoryAdmission(descriptor) {
        if (!this.authorityControl) throw new ChatDataServiceError('CDS authority unavailable.', { code: 'HISTORY_AUTHORITY_PENDING' });
        return this.authorityControl.activate(descriptor);
    }
    inspectHistoryAdmission() { return this.authorityControl?.inspect(); }
    resetCircuit() {
        this.circuitOpen = false;
        this.restartAttempts = 0;
        this.enabled = true;
    }
}


// This must finish under the Electron Profile lock before a Chromium
// Session can schedule its cleanup of the retired WebSQL directory.
function prepareProfileStorage(appDataPath, ownsProfileLock) {
    const legacy = path.join(appDataPath, LEGACY_STORAGE_DIRECTORY);
    const legacyMetadata = fs.lstatSync(legacy, { throwIfNoEntry: false });
    if (!legacyMetadata) return;
    if (!ownsProfileLock) throw Error('CDS legacy storage requires the Profile singleton lock');
    if (!legacyMetadata.isDirectory() || legacyMetadata.isSymbolicLink()) {
        throw Error('CDS legacy storage is not a physical directory');
    }
    const lock = fs.lstatSync(path.join(legacy, 'chat_data_service.lock'), { throwIfNoEntry: false });
    if (lock && (!lock.isFile() || lock.isSymbolicLink() || lock.nlink !== 1)) {
        throw Error('CDS legacy lock is not a physical single-link file');
    }
    const binary = resolveDefaultBinaryPath();
    verifyAuthorityBinarySync(binary);
    const result = spawnSync(binary, ['--app-data', appDataPath, '--prepare-profile-storage'], {
        encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0 || fs.lstatSync(legacy, { throwIfNoEntry: false })) {
        throw Error(`CDS legacy storage was not preserved: ${result.stderr?.trim() || result.status}`);
    }
}

// For a disabled CDS, only this trusted host path may attest the absence of a
// previous guarded writer. The app's single-instance lock must already be held.
async function verifyStoppedHistoryAuthority({ appDataPath, binaryPath = resolveDefaultBinaryPath(), authorityManifestPath }) {
    await verifyAuthorityBinary(binaryPath, authorityManifestPath);
    const root = path.resolve(appDataPath);
    if (await fs.promises.realpath(root) !== root) throw new ChatDataServiceError('History root alias.', { code: 'HISTORY_AUTHORITY_PENDING' });
    // Rust canonicalize returns the extended-length spelling on Windows.
    // Compare the exact canonical spelling; keep the alias and identity gates.
    const identityPath = process.platform === 'win32' ? path.toNamespacedPath(root) : root;
    if (fs.existsSync(path.join(root, LEGACY_STORAGE_DIRECTORY))) {
        throw new ChatDataServiceError('Legacy CDS storage is unverified.', { code: 'HISTORY_AUTHORITY_PENDING' });
    }
    const lock = path.join(root, CDS_STORAGE_DIRECTORY, 'chat_data_service.lock');
    try {
        const directory = await fs.promises.lstat(path.dirname(lock));
        if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('unsafe lock directory');
        const stat = await fs.promises.lstat(lock);
        if (!directory.isDirectory() || directory.isSymbolicLink() || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('unsafe lock');
    } catch (error) {
        // Guarded CDS obtains this never-deleted lock before reading the parent
        // pipe or accepting any grant. No lock therefore means no prior guard.
        if (error.code === 'ENOENT') return { noPriorGuard: true };
        throw new ChatDataServiceError('CDS ownership is unverified.', { code: 'HISTORY_AUTHORITY_PENDING' });
    }
    const child = spawn(binaryPath, ['--app-data', root, '--history-authority-probe'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let output = '';
    const { withDeadline } = require('../../bootstrap/startup-failure.cjs');
    try {
        const completion = new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('close', resolve);
            child.stdout.on('data', buffer => {
                if (output.length > 16384) return;
                output += buffer;
                if (output.length > 16384) reject(Error('CDS ownership probe output limit exceeded'));
            });
        });
        const code = await withDeadline(() => completion, 10_000, 'CDS ownership probe');
        const proof = JSON.parse(output);
        if (code === 0 && proof?.type === 'historyAuthorityProbe' && proof.authorityProtocol === 1 &&
            proof.settled === true && proof.rootIdentity?.realpath === identityPath) return proof;
    } catch (error) {
        await stopOwnedChild(child);
        throw new ChatDataServiceError('CDS ownership probe failed.', { code: 'HISTORY_AUTHORITY_PENDING', cause: error });
    }
    throw new ChatDataServiceError('Previous CDS remains unverified.', { code: 'HISTORY_AUTHORITY_PENDING' });
}

function validateHandshake(handshake) {
    if (!handshake || handshake.type !== 'ready') {
        throw new ChatDataServiceError('Unexpected VCP-CDS handshake type.', {
            code: 'INVALID_HANDSHAKE'
        });
    }
    if (handshake.protocolVersion !== PROTOCOL_VERSION) {
        throw new ChatDataServiceError(
            `VCP-CDS protocol mismatch: expected ${PROTOCOL_VERSION}, received ${handshake.protocolVersion}.`,
            { code: 'PROTOCOL_MISMATCH', retryable: false }
        );
    }
    if (handshake.schemaVersion !== SCHEMA_VERSION) {
        throw new ChatDataServiceError(
            `VCP-CDS schema mismatch: expected ${SCHEMA_VERSION}, received ${handshake.schemaVersion}.`,
            { code: 'SCHEMA_MISMATCH', retryable: false }
        );
    }
    if (!Number.isInteger(handshake.port) || !handshake.authToken || !handshake.instanceId) {
        throw new ChatDataServiceError('VCP-CDS handshake is incomplete.', {
            code: 'INVALID_HANDSHAKE'
        });
    }
}

function resolveRuntimeTarget(platform = process.platform, architecture = process.arch) {
    const supportedPlatforms = new Set(['win32', 'darwin', 'linux']);
    const supportedArchitectures = new Set(['x64', 'arm64']);
    if (!supportedPlatforms.has(platform)) {
        throw new ChatDataServiceError(
            `VCP-CDS does not provide a runtime for platform '${platform}'.`,
            { code: 'UNSUPPORTED_PLATFORM', retryable: false }
        );
    }
    if (!supportedArchitectures.has(architecture)) {
        throw new ChatDataServiceError(
            `VCP-CDS does not provide a runtime for architecture '${architecture}'.`,
            { code: 'UNSUPPORTED_ARCHITECTURE', retryable: false }
        );
    }

    return {
        directoryName: `${platform}-${architecture}`,
        binaryName: platform === 'win32'
            ? 'vcp_chat_data_service.exe'
            : 'vcp_chat_data_service'
    };
}

function resolveDefaultBinaryPath(platform = process.platform, architecture = process.arch) {
    const target = resolveRuntimeTarget(platform, architecture);
    const relativeParts = [
        'modules',
        'services',
        'chatDataService',
        'bin',
        target.directoryName,
        target.binaryName
    ];

    const asarMarker = `${path.sep}app.asar${path.sep}`;
    const markerIndex = __dirname.indexOf(asarMarker);
    if (markerIndex !== -1) {
        const resourcesPath = __dirname.slice(0, markerIndex);
        return path.join(resourcesPath, 'app.asar.unpacked', ...relativeParts);
    }

    return path.join(__dirname, 'bin', target.directoryName, target.binaryName);
}

module.exports = {
    verifyStoppedHistoryAuthority,
    prepareProfileStorage,
    CDS_STORAGE_DIRECTORY,
    ChatDataServiceLifecycle,
    PROTOCOL_VERSION,
    SCHEMA_VERSION,
    validateHandshake,
    resolveRuntimeTarget,
    resolveDefaultBinaryPath
};
