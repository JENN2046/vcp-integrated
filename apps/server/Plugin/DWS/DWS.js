'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const native = require('../../modules/requestExecutionContext');
const { childResult } = require('../../modules/dwsCliProcess');
const { denied } = require('../../core/nativeCapabilityGrants');

const version = 'd59df15787f8044d2c9b7f5b188b4893318ef887';
const operations = new Set(['Schema', 'Preview', 'Execute', 'ExecuteConfirmed']);
const rawOperations = new Set(['OpenApiPreview', 'OpenApiRead', 'OpenApiConfirmed']);
const confirmedOperations = new Set(['ExecuteConfirmed', 'OpenApiConfirmed']);

function rawArgs(operation, args) {
    const { method, endpoint, query, body, fileField } = args;
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || typeof endpoint !== 'string') throw Error('DWS_OPENAPI_TARGET_INVALID');
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.search ||
        !['api.dingtalk.com', 'oapi.dingtalk.com'].includes(url.hostname) ||
        (url.hostname === 'api.dingtalk.com' && !/^\/v[12]\.0\/.+/.test(url.pathname))) throw Error('DWS_OPENAPI_TARGET_INVALID');
    if (operation === 'OpenApiRead' && method !== 'GET') throw Error('DWS_CONFIRMATION_REQUIRED');
    const argv = ['api', method, url.href];
    for (const [flag, value] of [['--params', query], ['--data', body]]) {
        if (value === undefined) continue;
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
            Object.keys(parsed).some(key => /(?:access.?token|client.?secret|app.?secret)/i.test(key))) throw Error('DWS_OPENAPI_INPUT_INVALID');
        argv.push(flag, JSON.stringify(parsed));
    }
    if (fileField !== undefined) {
        if (url.hostname !== 'oapi.dingtalk.com' || !/^[a-zA-Z0-9_]{1,64}$/.test(fileField) || args.stdin === undefined) {
            throw Error('DWS_OPENAPI_INPUT_INVALID');
        }
        argv.push('--file', fileField + '=-');
    }
    return argv;
}
const reserved = /^(?:profile|yes|dry-run|format|token|access-token|client-secret|config-dir)$/i;

// A DWS Profile grant governs DingTalk, not host file access. The native
// resource owner must supply data (e.g. via stdin). Do not interpret CLI path
// shortcuts as a substitute for a message attachment or a native file grant.
const localPathDescription = /本地.{0,18}(?:文件|目录|路径)|(?:文件|目录).{0,12}(?:本地|路径)|local.{0,18}(?:file|directory|path)|(?:file|directory) path/i;
const localOutput = /保存到.{0,10}(?:当前目录|本地|文件)|下载.{0,24}(?:到本地|本地文件)|写入.{0,10}(?:本地|文件|目录)|(?:save|write|download).{0,24}(?:local file|local directory|current directory)/i;
const fileFlag = /^(?:file|files|attachments?|[a-z-]+-file|file-path|filepath|local-path|[a-z-]*workdir|agent-cmd|script|script-path)$/i;
const outputFlag = /^(?:output(?:-dir|-file|-path)?|out|destination-file|download-dir|save-path)$/i;

function localReference(value) {
    if (typeof value !== 'string') return false;
    const term = value.trim();
    if (/^(?:@[^\s]|file:|[/\\]|~[/\\]|\.{1,2}[/\\]|[A-Za-z]:[/\\])/i.test(term)) return true;
    if (term.startsWith('{') || term.startsWith('[')) {
        let parsed;
        try { parsed = JSON.parse(term); } catch { return false; }
        const scan = node => node && typeof node === 'object' ? Object.values(node).some(scan) : localReference(node);
        return scan(parsed);
    }
    return false;
}

function checkLocalIO(schema, parameters, stdin) {
    // An omitted output may still write to the CLI's current directory.
    if (localOutput.test(schema.description || '')) throw denied();
    if (Object.keys(schema.parameters || {}).some(flag => outputFlag.test(flag))) throw denied();
    for (const [flag, value] of Object.entries(parameters)) {
        const description = schema.parameters?.[flag]?.description || '';
        const pathParameter = fileFlag.test(flag) || outputFlag.test(flag) || localPathDescription.test(description);
        const cloudPath = typeof value === 'string' && /^\/(?!\/)/.test(value) &&
            /钉盘路径|云端路径|remote path|DingTalk Drive path/i.test(description);
        const standardInput = value === '-' && stdin !== undefined && /stdin|标准输入/i.test(description);
        if (localReference(value) && !cloudPath || pathParameter && !standardInput) throw denied();
    }
}

function parseParameters(value) {
    const parameters = typeof value === 'string' ? JSON.parse(value) : value ?? {};
    if (!parameters || Array.isArray(parameters) || typeof parameters !== 'object') throw Error('DWS_PARAMETERS_INVALID');
    return parameters;
}

function createTool({ binary, configDir, profile, childEnv }) {
    if (![binary, configDir].every(value => value && path.isAbsolute(value)) || !profile || /\s/.test(profile)) {
        throw Error('DWS_TOOL_CONFIG_REQUIRED');
    }
    const env = { PATH: '/usr/bin:/bin', HOME: configDir, DWS_CONFIG_DIR: configDir,
        DWS_KEYCHAIN_DIR: path.join(configDir, 'keychain'), CI: '1', DWS_NO_UPDATE_CHECK: '1', ...childEnv };
    const invoke = async (args, input, options) => {
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-dws-tool-'));
        try {
            // A CLI default relative path must never resolve in the Profile store.
            assertScope();
            if (args.includes('--yes')) native.assertTrustedToolApproval();
            return await childResult(spawn(binary, ['--profile', profile, ...args], {
                env, cwd, stdio: ['pipe', 'pipe', 'pipe'], signal: native.currentSignal()
            }), input, 30000, options);
        } finally { await fs.rm(cwd, { recursive: true, force: true }); }
    };
    const assertScope = () => {
        const authority = native.currentCoreNativeAuthority();
        if (native.isCoreTurn()) {
            native.assertWorkCurrent();
            authority?.assert('dwsProfiles', createHash('sha256').update(profile).digest('hex'));
            if (!authority) throw Error('DWS_PROFILE_FORBIDDEN');
        }
    };
    async function leaf(cliPath) {
        if (typeof cliPath !== 'string' || !/^[a-z][a-z0-9-]*(?: \+?[a-z][a-z0-9-]*){1,6}$/.test(cliPath)) {
            throw Error('DWS_COMMAND_PATH_INVALID');
        }
        assertScope();
        const schema = await invoke(['schema', '--cli-path', cliPath, '--compact', '--format', 'json']);
        if (schema.cli_path !== cliPath || schema.availability !== 'available' || !schema.confirmation) throw Error('DWS_COMMAND_UNAVAILABLE');
        return schema;
    }

    return {
        async assertCoreAuthority(args) {
            assertScope();
            if (confirmedOperations.has(args.command) &&
                (typeof args.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(args.requestId))) throw Error('DWS_REQUEST_ID_REQUIRED');
            if (args.command === 'OpenApiConfirmed') rawArgs(args.command, args);
            if (operations.has(args.command) && args.command !== 'Schema') {
                const schema = await leaf(args.cliPath);
                const parameters = parseParameters(args.parameters);
                checkLocalIO(schema, parameters, args.stdin);
                if (args.command === 'ExecuteConfirmed' && schema.confirmation !== 'user_required') throw Error('DWS_CONFIRMATION_CONTRACT_MISMATCH');
            }
        },
        async execute(args) {
            const { command, cliPath } = args;
            if (args.stdin !== undefined && (typeof args.stdin !== 'string' || Buffer.byteLength(args.stdin) > 256 * 1024)) {
                throw Error('DWS_STDIN_INVALID');
            }
            if (rawOperations.has(command)) {
                const argv = rawArgs(command, args);
                assertScope();
                if (command === 'OpenApiPreview') argv.push('--dry-run');
                else if (command === 'OpenApiConfirmed') {
                    native.assertTrustedToolApproval();
                    argv.push('--yes');
                }
                return invoke([...argv, '--format', 'json'], args.stdin, { raw: true, dryRunText: command === 'OpenApiPreview' });
            }
            if (!operations.has(command)) throw Error('DWS_TOOL_ACTION_INVALID');
            const schema = await leaf(cliPath);
            if (command === 'Schema') return schema;
            const parameters = parseParameters(args.parameters);
            const argv = cliPath.split(' ');
            for (const [flag, value] of Object.entries(parameters)) {
                if (!Object.hasOwn(schema.parameters || {}, flag) || reserved.test(flag) ||
                    !['string', 'number', 'boolean'].includes(typeof value)) throw Error('DWS_PARAMETERS_INVALID');
                argv.push('--' + flag + '=' + value);
            }
            checkLocalIO(schema, parameters, args.stdin);
            if (command === 'Preview') argv.push('--dry-run');
            if (command === 'Execute' && schema.confirmation !== 'not_required') throw Error('DWS_CONFIRMATION_REQUIRED');
            if (command === 'ExecuteConfirmed') {
                if (schema.confirmation !== 'user_required') throw Error('DWS_CONFIRMATION_CONTRACT_MISMATCH');
                native.assertTrustedToolApproval();
                argv.push('--yes');
            }
            assertScope();
            return invoke([...argv, '--format', 'json'], args.stdin, { raw: true });
        }
    };
}
let instance;
function configured() {
    // A configured production profile is bound to Core's exact agent grants.
    // Legacy ToolBox invocations have no Core agent identity to check.
    if (!native.isCoreTurn()) throw denied();
    instance ||= createTool({ binary: process.env.VCP_DWS_TOOL_BINARY, configDir: process.env.VCP_DWS_TOOL_CONFIG_DIR,
        profile: process.env.VCP_DWS_TOOL_PROFILE });
    return instance;
}
module.exports = {
    version, createTool,
    describeScope() { return null; }, // A workspace grant does not include this resource.
    assertCoreAuthority: args => configured().assertCoreAuthority(args),
    async processToolCall(args) { return { status: 'success', result: await configured().execute(args) }; }
};
