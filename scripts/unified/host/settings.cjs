'use strict';
const path = require('node:path');
const cloud=process.env.R3_CLOUD_INSTANCE==='cloudnext';
const { R11_ROOT: root, R11_TLS_PORT = '19836', R11_HTTP_PORT = '19837' } = process.env;
if (!root || !path.isAbsolute(root) || path.resolve(root) !== root || root === '/' || /[\n\r,#"]/.test(root) || (process.platform!=="win32" && root.includes("\\")))
    throw Error('Private absolute R11_ROOT required');
const tls = Number(R11_TLS_PORT), http = Number(R11_HTTP_PORT);
if (http >= 65535 || tls === http + 1 || tls === http || ![tls, http].every(n => Number.isInteger(n) && n >= 1024 && n <= 65535)) throw Error('Invalid ports');
const host = path.join(root, 'host');
const origin = 'https://127.0.0.1:' + tls;
const core = {
    VCP_CORE_DATA_DIR: path.join(host, 'core'), VCP_CORE_REMOTE_ORIGIN: origin,
    VCP_CORE_MODE: 'remote', VCP_CORE_WORKSPACE: cloud?'cloudnext':'cold3'
};
// Both launchers construct a clean child environment. Leave unset values
// to the native server's config.env and handler defaults.
for (const key of ['MaxVCPLoopStream', 'MaxVCPLoopNonStream']) {
    if (process.env[key] !== undefined) core[key] = process.env[key];
}
const testPort = Number(process.env.R11_TEST_PORT);
const qa = Number.isInteger(testPort) && testPort >= 1024 && testPort <= 65535;
if(cloud && (qa || tls!==20156 || http!==20157 || root!==require('../../cloud/volumes.cjs').root))throw Error('CLOUD_INSTANCE_MISMATCH');
module.exports = { cloud, qa, root, host, core, origin, tls, http, model: 'doubao-seed-2.1-pro', files: path.join(root, 'workspace') };
