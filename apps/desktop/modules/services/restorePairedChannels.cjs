'use strict';

// Only migrate an explicitly selected but unusable direct connection to the
// same authenticated Core. In particular, don't treat built-in defaults as consent.
async function restorePairedChannels(manager, getAccess) {
    const settings = await manager.readSettings();
    if (settings.nativeWsAuthMode !== 'legacy' || settings.vcpLogKey || !settings.vcpLogUrl) return false;
    const core = await getAccess();
    if (!core?.authenticated || !core.deviceId || core.version !== 1 ||
        typeof core.openSocket !== 'function' || !core.origin?.startsWith('https://')) return false;
    const expected = 'wss://' + new URL(core.origin).host;
    const raw = JSON.parse(await require('node:fs/promises').readFile(manager.settingsPath,'utf8'));
    if (raw.nativeWsAuthMode !== 'legacy' || raw.vcpLogKey ||
        ![expected,expected+'/',core.origin,core.origin+'/'].includes(raw.vcpLogUrl) ||
        typeof raw.enableDistributedServer !== 'boolean' || typeof raw.enableVcpNotifications !== 'boolean' ||
        (!raw.enableDistributedServer && !raw.enableVcpNotifications) ||
        (raw.enableDistributedServer && !core.distributed) ||
        (raw.enableVcpNotifications && !core.notifications)) return false;
    const result = await manager.updateSettings(current => {
        if (['nativeWsAuthMode','vcpLogKey','vcpLogUrl','enableDistributedServer','enableVcpNotifications']
            .some(k=>current[k]!==settings[k] || (k!=='vcpLogKey' && raw[k]!==current[k])))
            throw Error('SETTINGS_CONFLICT');
        return {...current,nativeWsAuthMode:'core'};
    },{expectedRevision:manager.getRevision(settings)});
    return result?.success===true;
}
module.exports={restorePairedChannels};
