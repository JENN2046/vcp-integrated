'use strict';

// A finished capture and a successful command are separate observations.
module.exports = function commandReceipt(state, receipt) {
    const code = receipt.nativeExitCode;
    const failed = receipt.terminatingError || receipt.errorCount > 0 || (Number.isInteger(code) && code !== 0);
    const outcome = state === 'cancelled' ? 'cancelled' : state !== 'completed' ? 'unknown'
        : failed ? 'failed' : code === 0 ? 'success' : 'unknown';
    const integrity = receipt.truncated ? 'truncated' : receipt.truncated === false ? 'complete' : 'unknown';
    return `[execution=${state}; output=${integrity}; errors=${receipt.errorCount}; terminatingError=${receipt.terminatingError}; nativeExit=${code ?? 'n/a'}; durationMs=${receipt.durationMs}; command=${outcome}]\n`;
};
