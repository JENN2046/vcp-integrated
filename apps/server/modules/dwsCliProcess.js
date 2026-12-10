'use strict';

const maxEnvelope = 256 * 1024;
const processError = code => Object.assign(new Error(code), { code, status: 503 });

function childResult(child, input, budget = 15000, { raw = false, dryRunText = false } = {}) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0, overflow = false;
        const timer = setTimeout(() => child.kill(), budget);
        timer.unref();
        child.stderr.resume();
        child.stdout.on('data', chunk => {
            size += chunk.length;
            if (size <= maxEnvelope) chunks.push(chunk);
            else { overflow = true; child.kill(); }
        });
        child.stdin.on('error', () => {});
        child.once('error', () => { clearTimeout(timer); reject(processError('DWS_PROCESS_UNCONFIRMED')); });
        child.once('close', code => {
            clearTimeout(timer);
            if (code !== 0 || overflow) return reject(processError('DWS_PROCESS_UNCONFIRMED'));
            try {
                const output = Buffer.concat(chunks).toString();
                if (dryRunText && output.startsWith('=== Dry Run ===\n')) {
                    resolve({ dryRun: true, executed: false, preview: output.trimEnd() });
                    return;
                }
                const value = JSON.parse(output);
                if (value.ok === false || value.success === false) throw Error();
                resolve(raw ? value : value.data ?? value);
            } catch { reject(processError('DWS_RECEIPT_INVALID')); }
        });
        child.stdin.end(input);
    });
}

module.exports = { childResult, maxEnvelope };
