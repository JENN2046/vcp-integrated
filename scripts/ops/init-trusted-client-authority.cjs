'use strict';

const { TrustedClientAuthorityStore } = require('../../apps/server/modules/trustedClientAuthorityStore');

const [, , registryRoot, anchorRoot, ...extra] = process.argv;
if (!registryRoot || !anchorRoot || extra.length) {
    process.stderr.write('Usage: node scripts/ops/init-trusted-client-authority.cjs REGISTRY_ROOT ANCHOR_ROOT\n');
    process.exitCode = 2;
} else {
    try {
        TrustedClientAuthorityStore.initialize({ registryRoot, anchorRoot });
        process.stdout.write('TRUSTED_CLIENT_AUTHORITY_INITIALIZED\n');
    } catch (error) {
        process.stderr.write((error.code || 'TRUSTED_CLIENT_AUTHORITY_INITIALIZATION_FAILED') + '\n');
        process.exitCode = 1;
    }
}
