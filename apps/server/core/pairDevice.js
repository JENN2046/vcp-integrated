'use strict';

// Deployment operator entry point. Only the server account can open the Core database.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { PairedSessions } = require('../Plugin/NativeSync/mobile/pairedSessions');
const { remoteOrigin } = require('./remoteAccess');
const { WS_SCOPES } = require('./wsTickets');

function administer(env, [command, value, ...options]) {
    const [setting] = options;
    const directory = env.VCP_CORE_DATA_DIR;
    const origin = remoteOrigin(env.VCP_CORE_REMOTE_ORIGIN).origin;
    if (!directory || !path.isAbsolute(directory)) throw Error('CORE_DATA_DIRECTORY_REQUIRED');
    const file = path.join(directory, 'core.sqlite');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('CORE_DATA_FILE_ALIAS');
    const db = new DatabaseSync(file);
    try {
        db.exec('PRAGMA busy_timeout=5000');
        const entries = Object.fromEntries(db.prepare('SELECT key,value FROM core_metadata').all().map(row => [row.key, row.value]));
        if (entries.authority !== 'local' || !entries.local_workspace || entries.remote_origin !== origin) {
            throw Error('CORE_REMOTE_AUTHORITY_NOT_INITIALIZED');
        }
        if (command === 'list' && value === undefined && !options.length) return db.prepare('SELECT id,expires,scopes FROM mobile_sessions WHERE expires>? OR recovery_public_key IS NOT NULL ORDER BY expires').all(Date.now());
        if (command === 'revoke' && !options.length && /^[0-9a-f-]{36}$/.test(value || '')) {
            return { revoked: Boolean(db.prepare('DELETE FROM mobile_sessions WHERE id=?').run(value).changes) };
        }
        if (command === 'desktop-renewal') {
            const { desktopKey, recoveryPublicKey } = require('../Plugin/NativeSync/mobile/pairRecovery');
            const [target,storageId,key] = options;
            if (options.length !== 3 || ![origin,env.VCP_CORE_PUBLIC_ORIGIN].includes(target) ||
                storageId !== entries.storage_id || !recoveryPublicKey(key)) throw Error('INVALID_DESKTOP_BINDING');
            const binding = desktopKey({origin:target,storageId,deviceId:value}, key);
            const row = db.prepare('SELECT scopes FROM mobile_sessions WHERE id=?').get(value);
            const scopes = row && JSON.parse(row.scopes);
            if (!scopes?.includes('desktop') || !scopes.includes('shared:'+entries.local_workspace+':read') ||
                !db.prepare(`UPDATE mobile_sessions SET recovery_public_key=?
                    WHERE id=? AND scopes=? AND expires>? AND recovery_public_key IS NULL`)
                    .run(binding,value,row.scopes,Date.now()).changes) throw Error('DESKTOP_BINDING_UNAVAILABLE');
            return { enrolled:true };
        }
        if (command === 'owner') {
            const [decision, workspace, storageId] = options;
            if (options.length !== 3 || !['on','off'].includes(decision) || !/^[0-9a-f-]{36}$/.test(value || '') ||
                workspace !== entries.local_workspace || !storageId || storageId !== entries.storage_id)
                throw Error('CORE_OWNER_TARGET_INVALID');
            const row = db.prepare('SELECT expires,scopes FROM mobile_sessions WHERE id=?').get(value);
            if (!row || row.expires <= Date.now()) throw Error('PAIR_REQUIRED');
            const scopes = JSON.parse(row.scopes);
            if (!scopes.includes('desktop') || (decision === 'on' &&
                !['read','config'].every(s => scopes.includes('shared:'+workspace+':'+s))))
                throw Error('CORE_OWNER_DESKTOP_REQUIRED');
            const prefix = 'core-owner:'+workspace+':';
            const next = scopes.filter(s => !s.startsWith(prefix));
            const enabled = decision === 'on';
            if ((next.length !== scopes.length) !== enabled) {
                // A new grant must not revive cookies issued before a revocation.
                if (enabled) next.push(prefix+require('node:crypto').randomInt(1,2**48-1));
                if (!db.prepare('UPDATE mobile_sessions SET scopes=? WHERE id=? AND scopes=? AND expires=? AND expires>?')
                    .run(JSON.stringify(next),value,row.scopes,row.expires,Date.now()).changes)
                    throw Error('CORE_DEVICE_GRANTS_CHANGED');
            }
            return {deviceId:value,enabled};
        }
        if (command === 'agent-create' && options.length === 1 && /^[0-9a-f-]{36}$/.test(value || '') && ['on', 'off'].includes(setting)) {
            const prefix = 'shared:' + entries.local_workspace + ':';
            const grant = prefix + 'create-agent';
            const row = db.prepare('SELECT scopes FROM mobile_sessions WHERE id=?').get(value);
            const scopes = row ? JSON.parse(row.scopes) : [];
            if (scopes.includes('desktop') || !['read', 'execute'].every(scope => scopes.includes(prefix + scope))) {
                throw Error('CORE_MOBILE_EXECUTION_DEVICE_REQUIRED');
            }
            // Match the previous scopes so a concurrent revoke cannot recreate a session.
            const next = scopes.filter(scope => scope !== grant);
            if (setting === 'on') next.push(grant);
            if (!db.prepare('UPDATE mobile_sessions SET scopes=? WHERE id=? AND scopes=?')
                .run(JSON.stringify(next), value, row.scopes).changes) throw Error('CORE_DEVICE_GRANTS_CHANGED');
            return { deviceId: value, createAgent: setting === 'on' };
        }
        if (command === 'ws-grant') {
            const [scope, decision] = options;
            if (options.length !== 2 || !/^[0-9a-f-]{36}$/.test(value || '') ||
                !WS_SCOPES.includes(scope) || !['on', 'off'].includes(decision)) throw Error('CORE_WS_GRANT_INVALID');
            const prefix = 'shared:' + entries.local_workspace + ':';
            const row = db.prepare('SELECT expires,scopes FROM mobile_sessions WHERE id=?').get(value);
            const now = Date.now();
            if (!row || row.expires <= now) throw Error('PAIR_REQUIRED');
            const scopes = JSON.parse(row.scopes);
            if (!scopes.includes('desktop') || !scopes.includes(prefix + 'read')) throw Error('CORE_DESKTOP_DEVICE_REQUIRED');
            const grant = prefix + scope;
            if (scopes.includes(grant) === (decision === 'on'))
                return { deviceId: value, scope, enabled: decision === 'on' };
            const next = scopes.filter(item => item !== grant);
            if (decision === 'on') next.push(grant);
            // Compare both fields and the live deadline. A revoke or concurrent
            // grant change cannot be undone by this update.
            // Change the scope and invalidate outstanding browser approvals in one SQLite write.
            const update = scope === 'browser-read' ? 'scopes=?, browser_grant_version=browser_grant_version+1' : 'scopes=?';
            if (!db.prepare('UPDATE mobile_sessions SET '+update+' WHERE id=? AND scopes=? AND expires=? AND expires>?')
                .run(JSON.stringify(next), value, row.scopes, row.expires, Date.now()).changes) throw Error('CORE_DEVICE_GRANTS_CHANGED');
            return { deviceId: value, scope, enabled: decision === 'on' };
        }
        const grants = {
            desktop: ['read', 'execute', 'config'], 'desktop-reader': ['read', 'execute'],
            mobile: ['read', 'execute'], 'mobile-reader': ['read']
        };
        const flags = { '--notifications': 'notifications', '--distributed': 'distributed-node', '--approve-tools': 'approve-tools' };
        if (command !== 'pair' || !Object.hasOwn(grants, value) ||
            options.some(flag => !Object.hasOwn(flags, flag)) ||
            new Set(options).size !== options.length || (options.length && !value.startsWith('desktop'))) {
            throw Error('Use pair desktop|desktop-reader [--notifications] [--distributed] [--approve-tools], pair mobile|mobile-reader, list, revoke DEVICE_ID, agent-create DEVICE_ID on|off, or ws-grant DEVICE_ID SCOPE on|off');
        }
        const scopes = [...grants[value], ...options.map(flag => flags[flag])].map(permission => 'shared:' + entries.local_workspace + ':' + permission);
        if (value.startsWith('desktop')) scopes.push('desktop');
        return new PairedSessions(db, origin).createCode(scopes);
    } finally {
        db.close();
    }
}

if (require.main === module) {
    try { process.stdout.write(JSON.stringify(administer(process.env, process.argv.slice(2))) + '\n'); }
    catch (error) { process.stderr.write((error.code || error.message) + '\n'); process.exitCode = 1; }
}
module.exports = { administer };
