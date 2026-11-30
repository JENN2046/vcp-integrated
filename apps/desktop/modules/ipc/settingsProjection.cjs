'use strict';

// Keep the native WS credential in the main-process settings owner. Revisions
// still identify the complete durable settings; this is only an IPC projection.
function settingsForRenderer(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return settings;
    const { vcpLogKey: _nativeWebSocketKey, ...visible } = settings;
    return visible;
}

function settingsResultForRenderer(result) {
    if (!result || typeof result !== 'object' || !Object.hasOwn(result, 'settings')) return result;
    return { ...result, settings: settingsForRenderer(result.settings) };
}

module.exports = { settingsForRenderer, settingsResultForRenderer };
