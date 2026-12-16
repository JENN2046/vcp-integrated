'use strict';
const path = require('node:path');
const { R11_ROOT: root, R11_TLS_PORT = '19443', R11_HTTP_PORT = '19005' } = process.env;
if (!root || !path.isAbsolute(root) || path.resolve(root) !== root || root === '/' || /[\n\r,#"\\]/.test(root))
    throw Error('Private absolute R11_ROOT required');
const tls = Number(R11_TLS_PORT), http = Number(R11_HTTP_PORT);
if (http >= 65535 || tls === http + 1 || tls === http || ![tls, http].every(n => Number.isInteger(n) && n >= 1024 && n <= 65535)) throw Error('Invalid ports');
const host = path.join(root, 'host');
const origin = 'https://127.0.0.1:' + tls;
const core = {
    VCP_CORE_DATA_DIR: path.join(host, 'core'), VCP_CORE_REMOTE_ORIGIN: origin,
    VCP_CORE_MODE: 'remote', VCP_CORE_WORKSPACE: 'repair11'
};
const testPort = Number(process.env.R11_TEST_PORT);
const qa = Number.isInteger(testPort) && testPort >= 1024 && testPort <= 65535;
module.exports = { qa, root, host, core, origin, tls, http, model: 'doubao-seed-2.1-pro', files: path.join(root, 'workspace') };
