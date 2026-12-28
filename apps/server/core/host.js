'use strict';

function startCoreHost({ app, r3AdminTlsIngress, dailyAdminSocket, chat, listenHost, serverKey, modelCatalog, nativeStickers, pluginManager, timedQueue,
    env = process.env }, jsoDingTalk) {
    const directory = env.VCP_CORE_DATA_DIR, configuredWorkspace = env.VCP_CORE_WORKSPACE;
    if (!directory && !configuredWorkspace && !env.VCP_CORE_MODE) return null;
    if (!directory || env.VCP_CORE_MODE && !['local', 'remote'].includes(env.VCP_CORE_MODE)) {
        throw new Error('CORE_DEVELOPMENT_CONFIGURATION_REQUIRED');
    }
    const remote = env.VCP_CORE_MODE === 'remote';
    if (remote && (!['127.0.0.1', '::1'].includes(listenHost) ||
        !/^[a-zA-Z0-9_-]{1,96}$/.test(configuredWorkspace || 'personal'))) {
        throw new Error('CORE_REMOTE_REQUIRES_LOOPBACK_PROXY');
    }
    const remoteOrigin = remote && require('./remoteAccess').remoteOrigin(env.VCP_CORE_REMOTE_ORIGIN).origin;
    const hours = Number(env.VCP_CORE_REMOTE_SESSION_HOURS || 8);
    if (remote && (!Number.isInteger(hours) || hours < 1 || hours > 720)) throw new Error('INVALID_MOBILE_SESSION_DURATION');
    if (!['127.0.0.1', '::1'].includes(listenHost) || typeof serverKey !== 'string' || !serverKey.trim()) {
        throw new Error('CORE_LOCAL_REQUIRES_AUTHENTICATED_LOOPBACK');
    }
    const { CoreService } = require('./service');
    const speech = remote ? require('../modules/speech/localSpeech').localSpeechConfig(env) : null;
    let orderChat = null;
    try { orderChat = require('./orderChat').orderChatConfig(env); }
    catch { console.warn('[Core] ORDER_CHAT_CONFIG_INVALID; private order entry disabled'); }
    let studioCoordination = null;
    try { studioCoordination = require('./studioCoordination').studioCoordinationConfig(env); }
    catch { console.warn('[Core] STUDIO_COORDINATION_CONFIG_INVALID; coordination entry disabled'); }
    const { dwsEmployeeConfig } = require('./dwsEmployee');
    let dwsEmployee = null;
    try { dwsEmployee = dwsEmployeeConfig(env); }
    catch { console.warn('[Core] DWS_CONFIG_INVALID; private DWS entry disabled'); }
    const core = new CoreService({ orderChat, studioCoordination, dwsEmployee, jsoDingTalk, directory, workspace: configuredWorkspace || 'personal', chat, modelCatalog,
        delegateHighlights: env.VCP_CORE_AA_HIGHLIGHTS === '1',
        continuity: env.VCP_CORE_CONTINUITY === '1',
        recoveryAdvice: env.VCP_CORE_RECOVERY_ADVICE === '1',
        defaultAgentModel: env.VCP_CORE_DEFAULT_AGENT_MODEL,
        ...(remote && { remoteConfig: { origin: remoteOrigin, publicOrigin: env.VCP_CORE_PUBLIC_ORIGIN, hours, speech }, nativeStickers }) });
    if (remote && env.VCP_CORE_R3_NATIVE_OWNER && !env.VCP_CORE_PUBLIC_ORIGIN) {
        if (pluginManager) pluginManager.scopedChatRoomViewer = true;
        core.clientEnvironment = require('./clientEnvironment').forOwner(core, env.VCP_CORE_R3_NATIVE_OWNER);
    }
    if (timedQueue && pluginManager) {
        const fs = require('node:fs');
        const path = require('node:path');
        const state = fs.realpathSync(directory);
        let queue;
        try { queue = fs.realpathSync(timedQueue); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        // A versioned cloud install has a read-only release tree. Keep Core
        // jobs with the persistent database, not inside a replaceable version.
        if (env.VCP_CORE_R3_PERSISTENT==='1' && queue && path.relative(path.dirname(state),queue).startsWith('..')) {
            const dir=path.join(state,'timed-contacts');
            fs.mkdirSync(dir,{recursive:true,mode:0o700});
            queue=fs.realpathSync(dir);
            if(queue!==dir)throw Error('INVALID_CORE_TIMED_QUEUE');
        }
        const relative = queue && path.relative(path.dirname(state), queue);
        const scoped = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
        if (scoped) {
            core.timedTasks = require('./timedTasks').createTimedTasks({
                queue, results: path.join(state, 'timed-results'), pluginManager,
                getActivity:()=>core.commitments?.progress?.activity,
                resolveTopic: (work, speaker) => core.resolveAcceptedTopic(work, speaker), findWork: id => core.store.work(id),
                findInvocation: (id, workId) => core.store.db.prepare(
                    'SELECT plugin_name, status FROM work_invocations WHERE id=? AND work_id=?'
                ).get(id, workId),
                readNativeGrants: core.readNativeGrants, grantsForTopic: topic => core.grantsForTopic(topic),
                nativeContext: (work, topic, signal, fence, { config, agent }) => ({
                    ...(!config.game && !config.sponsoredByWorkId && {
                        coreSponsor: (invocation, args) => core.deliverSponsoredMessage(work, invocation, args, agent, fence)
                    }),
                    coreMemory: (name, args, config) => core.memoryTool(topic, name, args, config),
                    coreAA: core.runner.assistantContext(work, topic, signal, fence)
                }),
                recordDispatch: (work, event) => require('./fileEffectFence').record(core.store, work, event, core.commitments?.progress),
                settleDispatch: (work, event) => {
                    const saved = core.store.db.prepare(
                        "UPDATE work_invocations SET status=?,result_json=?,error_code=?,effect_scope_json=coalesce(?,effect_scope_json) WHERE id=? AND work_id=? AND status='dispatched'"
                    ).run(event.outcome, event.value === undefined ? null : JSON.stringify(event.value),
                        event.errorCode, event.fileEffect ? JSON.stringify(event.fileEffect) : null, event.invocationId, work.id);
                    if (saved.changes !== 1) throw require('./store').failure('TOOL_SETTLEMENT_FENCED');
                },
                observe: (key, type, value) => core.runner.publish(key, type, value),
                canDispatch: () => !core.runner.draining
            });
            core.runner.timedTasks = core.timedTasks;
            core.runner.scheduleTimed = (work, task, requestId) => core.timedTasks.scheduleNative(work, task, requestId);
        }
    }
    if (remote) {
        try {
            const trustedHuman = require('./trustedHuman').createTrustedHuman({
                origin: remoteOrigin, env, pluginManager, workspace: core.workspace
            });
            if (trustedHuman) {
                core.unregisterTrustedHuman = pluginManager.registerTrustedHumanAuthority(core.workspace, trustedHuman.authority);
                core.remote.trustedHuman = trustedHuman;
            }
        } catch (error) {
            // Authority recovery failure must close only the trusted surface.
            console.error('[Core] Trusted client admission unavailable:', error.code || error.message);
        }
        if (env.VCP_R3_ANCHOR_LOST==='1') core.commitmentUnavailable=true;
        const localEnrollment = env.VCP_R3_ISOLATED_ENROLLMENT==='1' && env.VCP_CORE_R3_DEVICE_ID===undefined &&
            env.VCP_CORE_R3_HOME && process.send &&
            !env.VCP_CORE_PUBLIC_ORIGIN && !env.VCP_CORE_TRUSTED_CLIENT_REGISTRY;
        function bindAdmin(){
            // The listener verifies either private launcher IPC or the bound PM2 ingress.
            const publicOrigin = dailyAdminSocket && env.VCP_CORE_PUBLIC_ORIGIN;
            if (!publicOrigin && (env.VCP_R3_LOCAL_PAIRED_ADMIN!=='1' || env.VCP_CORE_PUBLIC_ORIGIN ||
                typeof r3AdminTlsIngress!=='function')) return;
            const protocol=require('../modules/modelConnections/pairedAdmin.cjs').attachCoreOwnerAdmin(
                core.remote,{listener:publicOrigin ? dailyAdminSocket.verify : r3AdminTlsIngress,publicOrigin});
            if(!protocol)return;
            if (publicOrigin) core.remote.dailyAdmin={origin:publicOrigin,verify:dailyAdminSocket.verify};
            core.remote.pairedAdmin=protocol;
            core.pairedAdminNative=protocol.nativeAuthority;
            core.pairedAdminAssets=require('../modules/modelConnections/adminAssets.cjs').createAdminAssets({
                authority:protocol.authority,logout:protocol.logout,assetRoot:require('node:path').join(__dirname,'../AdminPanel-Vue/dist')
            });
        }
        if (env.VCP_CORE_R3_DAILY_SIGNERS) core.dailyResponsibilityOwner=env.VCP_CORE_R3_NATIVE_OWNER;
        let enrollmentFailure;
        if (env.VCP_CORE_R3_HOME && (!localEnrollment || env.VCP_CORE_R3_FINGERPRINT)) {
            try { require('../modules/commitments/host').attach(core,remoteOrigin,env); }
            catch (error) {
                core.commitmentUnavailable = true;
                // Preserve independent revocation if only the responsibility database
                // is absent. A rejected authority pair or source cannot report ready.
                if (error.code!=='COMMITMENT_STORE_MISSING') enrollmentFailure='identity-mismatch';
                console.warn('[Core] R3 chat unavailable', error.code || error.name);
            }
        }
        if (localEnrollment) {
            // Only the private launcher pipe can propose the public fingerprint.
            // The native keyring holder must still prove possession over HTTPS.
            core.remote.isolatedEnrollment = true;
            let fingerprint=env.VCP_CORE_R3_FINGERPRINT;
            const listen=msg=>{
                if (!process.connected || core.runner.draining) return;
                if (msg?.kind==='enrollment' && /^[a-f0-9]{64}$/.test(msg.fingerprint)) {
                    try {
                        if (!fingerprint && !core.commitmentUnavailable && !core.commitments && !core.remote.trustedHuman) {
                            const native=require('../modules/commitments/host');
                            let device;
                            if(env.VCP_R3_LOCAL_SIGNER_BINDING==='1'){
                                if(msg.storageId!==core.store.storageId || msg.workspace!==core.workspace ||
                                    msg.ownerId!==env.VCP_CORE_R3_NATIVE_OWNER || msg.origin!==remoteOrigin)throw Error('R3_OWNER_SCOPE');
                                device={deviceId:msg.deviceId,ownerId:msg.ownerId};
                                for(const scope of ['read','execute','config'])core.remote.live('desktop:'+device.deviceId,scope);
                            }
                            native.provision(core,remoteOrigin,env.VCP_CORE_R3_HOME,env.VCP_CORE_R3_ANCHOR,
                                msg.fingerprint,undefined,env.VCP_CORE_R3_PERSISTENT==='1',device);
                            fingerprint=msg.fingerprint;
                            native.attach(core,remoteOrigin,{...env,VCP_CORE_R3_FINGERPRINT:fingerprint,
                                ...(device && {VCP_CORE_R3_LOCAL_OWNER_ID:device.deviceId})});
                            core.remoteDesktopRouter=core.remote.router('desktop');
                        }
                        // A verified signer can revoke itself even when the separate
                        // responsibility store is unavailable. Never open a new enrollment then.
                        if(fingerprint===msg.fingerprint && (core.commitments ||
                            core.remote.trustedHuman?.admission.store.enrollmentStatus(fingerprint,'vcp_chat.c2.r3')==='enrolled'))
                            process.send({kind:'registration-ready',fingerprint});
                    } catch(error) {
                        core.commitmentUnavailable=true;
                        enrollmentFailure='identity-mismatch';
                        console.error('[Core] Isolated enrollment unavailable', error.code||error.name);
                    }
                } else if (msg?.kind==='r3:status' && /^[0-9a-f-]{36}$/.test(msg.id)) {
                    const health=require('../modules/commitments/health').readHealth(core,fingerprint);
                    if(enrollmentFailure)health.authority=enrollmentFailure;
                    else if(!fingerprint)health.authority='not-enrolled';
                    else if(env.VCP_CORE_R3_PERSISTENT==='1' && health.authority==='not-enrolled'){
                        try{
                            if(core.remote.trustedHuman?.admission.store.snapshot().clients.some(client=>
                                client.publicKeyFingerprint===fingerprint && client.enrollmentState==='REVOKED'))
                                health.authority='revoked';
                        }catch{health.authority='unverified';}
                    }
                    process.send({kind:'r3:status-result',id:msg.id,health});
                }
            };
            process.on('message',listen);
            core.closeIsolatedStatus=()=>process.off('message',listen);
        } else if (env.VCP_CORE_R3_STATUS_IPC === '1' && env.VCP_CORE_R3_HOME && process.send &&
            !env.VCP_CORE_PUBLIC_ORIGIN && !env.VCP_CORE_TRUSTED_CLIENT_REGISTRY) {
            core.closeIsolatedStatus = require('../modules/commitments/health').listen(core, env.VCP_CORE_R3_FINGERPRINT);
        }
        if (core.remote.dailySigners) {
            if (pluginManager) pluginManager.scopedChatRoomViewer = true;
            core.clientEnvironment = require('./clientEnvironment').forOwner(core, core.remote.dailySigners.ownerId);
        }
        bindAdmin();
        core.remoteDesktopRouter = core.remote.router('desktop');
        core.remoteMobileRouter = core.remote.router('mobile');
    }
    if (orderChat) core.orderChatRouter = core.orderChat.router();
    if (studioCoordination) core.studioCoordinationRouter = core.studioCoordination.router();
    if (!remote) app.use('/api/core', core.router(req => {
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
            req.headers.authorization !== 'Bearer ' + serverKey) {
            throw Object.assign(new Error('CORE_LOCAL_ACCESS_REQUIRED'), { code: 'CORE_LOCAL_ACCESS_REQUIRED', status: 403 });
        }
        core.checkStorage(req);
        return core.local.actor;
    }));
    try { core.dws?.listen(); }
    catch (error) { console.warn('[Core] DWS entry unavailable', error.code || error.name); }
    return core;
}

async function startServerCoreHost(options, streamDependencies) {
    const env = options.env ?? process.env;
    const jsoDingTalk = env.VCP_JSO_DINGTALK_ENABLED === '1'
        ? require('../modules/jsoDingTalkStartup').jsoDingTalkStartupConfig(env, streamDependencies) : undefined;
    const core = startCoreHost(options, jsoDingTalk);
    if (!core) return core;
    try {
        core.local.ruleAuthoring.ensureDeployed(core.historyDeleted);
        if (jsoDingTalk) await core.jsoDingTalk.startStream();
        return core;
    } catch (error) {
        await core.close();
        throw error;
    }
}

module.exports = { startCoreHost, startServerCoreHost };
