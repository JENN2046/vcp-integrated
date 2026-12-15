'use strict';
const { readState } = require('../../ShootingOperationsPackages/JsoAgentAdapter/readState.cjs');

async function run() {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
        bytes += chunk.length;
        if (bytes > 270336) throw Error('REQUEST_TOO_LARGE');
        chunks.push(chunk);
    }
    return readState(JSON.parse(Buffer.concat(chunks)), process.env.VCP_EXECUTION_CONTEXT);
}
run().catch(() => ({ ok: false, code: 'LOCAL_AGENT_BINDING_OR_ARGUMENTS_INVALID' }))
    .then(result => process.stdout.write(JSON.stringify({ status: result.ok ? 'success' : 'error', result }) + '\n'));
