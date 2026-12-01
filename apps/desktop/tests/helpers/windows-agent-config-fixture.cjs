'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// Exercise the production manager and real filesystem. On non-Windows hosts
// only the manager's platform branch is simulated; native Windows tests run it unchanged.
function windowsAgentConfigManager() {
    const file = path.resolve(__dirname, '../../modules/utils/agentConfigManager.js');
    if (process.platform === 'win32') return require(file);
    const mod = { exports: {} };
    const winProcess = Object.create(process);
    Object.defineProperty(winProcess, 'platform', { value: 'win32' });
    const load = vm.runInThisContext('(function(require,module,exports,process){' +
        fs.readFileSync(file, 'utf8') + '\n})', { filename: file });
    load(createRequire(file), mod, mod.exports, winProcess);
    return mod.exports;
}
module.exports = { windowsAgentConfigManager };
