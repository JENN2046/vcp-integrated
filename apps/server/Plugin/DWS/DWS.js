'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const native = require('../../modules/requestExecutionContext');
const { childResult } = require('../../modules/dwsCliProcess');

const version = 'd59df15787f8044d2c9b7f5b188b4893318ef887';
const operations = new Set(['Schema', 'Preview', 'Execute', 'ExecuteConfirmed']);
const reserved = /^(?:profile|yes|dry-run|format|token|access-token|client-secret|config-dir)$/i;

function createTool({ binary, configDir, profile, childEnv }) {
    if (![binary, configDir].every(value => value && path.isAbsolute(value)) || !profile || /\s/.test(profile)) {
        throw Error('DWS_TOOL_CONFIG_REQUIRED');
    }
    const env = { PATH: '/usr/bin:/bin', HOME: configDir, DWS_CONFIG_DIR: configDir,
        DWS_KEYCHAIN_DIR: path.join(configDir, 'keychain'), CI: '1', ...childEnv };
    const invoke = (args, input) => childResult(spawn(binary, ['--profile', profile, ...args], {
        env, cwd: configDir, stdio: ['pipe', 'pipe', 'pipe'], signal: native.currentSignal()
    }), input, 30000);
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
            if (args.command === 'ExecuteConfirmed') {
                if (typeof args.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(args.requestId)) throw Error('DWS_REQUEST_ID_REQUIRED');
                const schema = await leaf(args.cliPath);
                if (schema.confirmation !== 'user_required') throw Error('DWS_CONFIRMATION_CONTRACT_MISMATCH');
            }
        },
        async execute(args) {
            const { command, cliPath } = args;
            if (!operations.has(command)) throw Error('DWS_TOOL_ACTION_INVALID');
            const schema = await leaf(cliPath);
            if (command === 'Schema') return schema;
            const parameters = typeof args.parameters === 'string' ? JSON.parse(args.parameters) : args.parameters ?? {};
            if (!parameters || Array.isArray(parameters) || typeof parameters !== 'object') throw Error('DWS_PARAMETERS_INVALID');
            const argv = cliPath.split(' ');
            for (const [flag, value] of Object.entries(parameters)) {
                if (!Object.hasOwn(schema.parameters || {}, flag) || reserved.test(flag) ||
                    !['string', 'number', 'boolean'].includes(typeof value)) throw Error('DWS_PARAMETERS_INVALID');
                argv.push('--' + flag + '=' + value);
            }
            if (command === 'Preview') argv.push('--dry-run');
            if (command === 'Execute' && schema.confirmation !== 'not_required') throw Error('DWS_CONFIRMATION_REQUIRED');
            if (command === 'ExecuteConfirmed') {
                if (schema.confirmation !== 'user_required') throw Error('DWS_CONFIRMATION_CONTRACT_MISMATCH');
                native.assertTrustedToolApproval();
                argv.push('--yes');
            }
            if (args.stdin !== undefined && (typeof args.stdin !== 'string' || Buffer.byteLength(args.stdin) > 256 * 1024)) {
                throw Error('DWS_STDIN_INVALID');
            }
            assertScope();
            return invoke([...argv, '--format', 'json'], args.stdin);
        }
    };
}
let instance;
function configured() {
    instance ||= createTool({ binary: process.env.VCP_DWS_TOOL_BINARY, configDir: process.env.VCP_DWS_TOOL_CONFIG_DIR,
        profile: process.env.VCP_DWS_TOOL_PROFILE });
    return instance;
}
module.exports = {
    version, createTool,
    assertCoreAuthority: args => configured().assertCoreAuthority(args),
    async processToolCall(args) { return { status: 'success', result: await configured().execute(args) }; }
};
