'use strict';
const { core } = require('./settings.cjs');
const { administer } = require('../../../apps/server/core/pairDevice');
try {
    console.log(JSON.stringify(administer(core, process.argv.slice(2))));
} catch (error) {
    console.error(error.code || error.message);
    process.exitCode = 1;
}
