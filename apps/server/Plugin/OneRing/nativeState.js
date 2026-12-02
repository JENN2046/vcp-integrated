'use strict';

const path = require('node:path');

module.exports = function nativeStatePath(projectBasePath, name) {
    const directory = process.env.ONERING_NATIVE_STATE_DIR ||
        (projectBasePath ? path.join(projectBasePath, 'Plugin', 'OneRing') : __dirname);
    return path.join(directory, name);
};
