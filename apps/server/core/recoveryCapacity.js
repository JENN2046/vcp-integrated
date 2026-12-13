'use strict';

// One process-wide cap for optional recovery work. Do not queue stale
// capabilities or charge another model attempt on a refresh.
const limit = 3;
let active = 0;
async function withRecoveryCapacity(signal, run) {
    signal.throwIfAborted();
    if (active >= limit) throw Object.assign(Error('RECOVERY_BUSY'),{code:'RECOVERY_BUSY',status:503});
    active++;
    try { return await run(); }
    finally { active--; }
}

module.exports = {withRecoveryCapacity};
