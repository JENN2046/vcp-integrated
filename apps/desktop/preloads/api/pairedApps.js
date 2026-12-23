'use strict';

const { invoke, on, send } = require('../core/define');
module.exports = {
    handlers: ['modules/services/pairedDesktopApps.cjs'],
    roles: ['utility', 'chat', 'desktop'],
    api: {
        openNativeObserver: invoke('native-app:observer').roles('utility'),
        onNativeInfo: on('native-app:info').roles('utility'),
        nativeAppRequest: invoke('native-app:request','options'),
        cancelNativeAppRequest: send('native-app:cancel','id'),
        onNativeAppChunk: on('native-app:chunk')
    }
};
