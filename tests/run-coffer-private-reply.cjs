'use strict';

const { fork } = require('node:child_process');
const { resolve } = require('node:path');
const { names, providerPreflight } = require('./native/fixtures/jsoAgentProvider.cjs');

const inputs = ['VCP_JSO_DINGTALK_ENABLED', 'VCP_JSO_DINGTALK_CORP_ID', 'VCP_JSO_DINGTALK_ROBOT_CODE',
    'VCP_JSO_DINGTALK_CHATBOT_USER_ID', 'VCP_JSO_DINGTALK_CLIENT_ID', 'VCP_JSO_DINGTALK_CLIENT_SECRET',
    'VCP_JSO_DINGTALK_ROUTE'];
const usage = 'Node 24: node tests/run-coffer-private-reply.cjs <mode> <held hold.json>. ' +
    'Modes: --dry-run, --live, --agent-dry-run, --agent-dry-run-unknown, --agent-live, --agent-resume-check, --agent-resume-live. ' +
    'Resume modes require <source run basename> <original Work ID>. Use --agent-preflight without a hold.';
const [mode, hold, ...extra] = process.argv.slice(2);
const liveAgent = mode === '--agent-live' || mode === '--agent-resume-live';
const live = mode === '--live' || liveAgent;
const resumeDry = ['--agent-resume-dry-run', '--agent-resume-dry-run-unknown'].includes(mode);

const resumeTarget = resumeDry || ['--agent-resume-check', '--agent-resume-live'].includes(mode);
if (!mode) {
    console.log('Coffer acceptance is closed. ' + usage);
} else if (mode === '--agent-preflight' && !hold && process.versions.node.split('.')[0] === '24') {
    const { url, model, ready } = providerPreflight(process.env);
    console.log(JSON.stringify({ event: 'provider-preflight', [names.url]: url, [names.model]: model,
        [names.apiKey]: 'unchecked', network: 'unchecked', ready }));
    process.exitCode = ready ? 0 : 1;
} else if (!(resumeDry || ['--dry-run', '--live', '--agent-dry-run', '--agent-dry-run-unknown', '--agent-dry-run-first',
    '--agent-live', '--agent-resume-check', '--agent-resume-live'].includes(mode)) || !hold ||
    (resumeTarget ? extra.length !== 2 || !/^coffer-reply-[A-Za-z0-9]+$/.test(extra[0]) || !/^[a-f0-9-]{36}$/.test(extra[1]) : extra.length) ||
    process.versions.node.split('.')[0] !== '24') {
    console.error(usage);
    process.exitCode = 1;
} else if (liveAgent && !providerPreflight(process.env).ready) {
    console.error('JSOBoard launch requires approved isolated Provider configuration. Run --agent-preflight.');
    process.exitCode = 1;
} else if (live && (process.env.VCP_JSO_DINGTALK_ENABLED !== '1' || inputs.some(key => !process.env[key]))) {
    console.error('Coffer launch requires VCP_JSO_DINGTALK_ENABLED=1 and all runtime inputs.');
    process.exitCode = 1;
} else {
    const keys = ['SystemRoot', 'TEMP', 'TMP', 'TMPDIR', ...(live ? inputs : []),
        ...(liveAgent ? Object.values(names) : [])];
    const child = fork(resolve(__dirname, 'native/fixtures/cofferPrivateReply.cjs'), [mode, resolve(hold), ...extra], {
        env: Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]])),
        // SDK diagnostics can contain URLs with tickets. Relay only the worker's explicit receipts.
        execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    let grace, settled = false;
    const stop = () => {
        if (grace) return;
        if (child.connected) child.send('stop', () => {});
        grace = setTimeout(() => child.kill(), 10000);
    };
    const deadline = setTimeout(stop, 120000);
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    child.on('message', receipt => {
        console.log(JSON.stringify(receipt));
        if (receipt.event === 'closed') settled = true;
    });
    function finish(code) {
        clearTimeout(deadline);
        clearTimeout(grace);
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        process.exitCode = code === 0 && settled ? 0 : 1;
        if (!settled) console.error('Coffer worker exited without a close receipt. Preserve the run database for inspection.');
    }
    child.once('error', () => finish(1));
    child.once('exit', finish);
}
