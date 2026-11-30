const native = require('./ecosystem.config.js');
module.exports = {
    apps: native.apps.map(app => ({
        ...app, cwd: __dirname, instances: 1, exec_mode: 'fork',
        watch: false, kill_timeout: app.name === 'vcp-main' ? 75000 : 20000
    }))
};
