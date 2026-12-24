'use strict';
const { generateKeyPairSync, createPrivateKey, sign } = require('node:crypto');

const denied = () => Object.assign(Error('PAIR_REQUIRED'), { code:'PAIR_REQUIRED', status:401 });
const protect = (storage, value) => storage.encryptString(value).toString('base64');

// Called locally by the device owner. Only the public point is registered on Core.
function createBinding(storage, {origin,storageId,deviceId}) {
    if (!storage.isEncryptionAvailable() || storage.getSelectedStorageBackend?.() === 'basic_text')
        throw Error('CORE_REMOTE_KEYRING_REQUIRED');
    const keys = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    const {x,y} = keys.publicKey.export({format:'jwk'});
    const recoveryPublicKey = Buffer.concat([Buffer.from([4]),Buffer.from(x,'base64url'),Buffer.from(y,'base64url')]).toString('base64url');
    return { origin, storageId, deviceId, recoveryPublicKey,
        protectedKey:protect(storage,keys.privateKey.export({type:'pkcs8',format:'pem'})) };
}

// Serialize renewal, never replay the application operation. A lost reply or
// failed atomic save leaves the original device key usable for another proof.
function desktopRenewal({binding, storage, request, commit, now = Date.now}) {
    const {origin,storageId,deviceId,recoveryPublicKey} = binding;
    let due = binding.renewAt || 0, pending, timer, stopped = false, rejected = false;
    async function rotate() {
        const challengeBody = {deviceId,recoveryPublicKey};
        const post = async (action,body) => (await request('/core/api/pair/'+action,{credential:null,body})).json();
        const {challenge} = await post('challenge',challengeBody);
        if (stopped || typeof challenge !== 'string' || !/^[\w-]{43}$/.test(challenge)) throw denied();
        const key = createPrivateKey(storage.decryptString(Buffer.from(binding.protectedKey,'base64')));
        const data = Buffer.from(JSON.stringify(['vcp-desktop-renew-v1',origin,storageId,deviceId,challenge]));
        const signature = sign('sha256',data,{key,dsaEncoding:'ieee-p1363'}).toString('base64url');
        const started = now();
        const result = await post('recover',{...challengeBody,challenge,signature});
        const ttl = result.expires - result.serverTime;
        if (stopped || result.deviceId!==deviceId || result.storageId!==storageId || result.origin!==origin ||
            typeof result.token!=='string' || !/^[\w-]{43}$/.test(result.token) ||
            !Number.isSafeInteger(ttl) || ttl < 60000) throw denied();
        const renewAt = started + Math.floor(ttl * 0.75);
        await commit(result.token,{encrypted:protect(storage,result.token),desktopRenewal:{...binding,renewAt}});
        due = renewAt;
    }
    function ensure(force=false) {
        if (stopped || rejected) throw denied();
        if (pending) return pending;
        if (!force && now()<due) return;
        pending = rotate().catch(error=>{
            if (error.status===401 || error.status===403) rejected=true;
            throw error;
        }).finally(()=>{ pending=null; });
        return pending;
    }
    function arm() {
        if (stopped) return;
        timer = setTimeout(async()=>{
            try { await ensure(); }
            catch (e) { if (e.status===401 || e.status===403) return; }
            arm();
        },Math.max(60000,Math.min(due-now(),24*3600000))).unref();
    }
    return {ensure,arm,stop(){stopped=true;clearTimeout(timer);return pending;}};
}
module.exports={createBinding,desktopRenewal};
