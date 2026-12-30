"use strict";

const {randomBytes}=require("node:crypto");
const {connect}=require("node:tls");
const AUDIENCE="r3-admin-panel";
const ISSUE="/core/api/r3-admin/handoff";
const EXCHANGE="/core/api/r3-admin/session/exchange";
const LANDING="/AdminPanel/base-config";
const COOKIE="__Host-r3-admin";
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
const ID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const LEAF=/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/;
const fail=code=>Object.assign(Error(code),{code});

function checkedIdentity(identity,profile) {
    let url;
    try{url=new URL(identity?.origin);}catch{}
    const remoteOwner=process.env.VCPCHAT_R3_ADMIN_ORIGIN;
    const bound=remoteOwner && remoteOwner===identity?.origin &&
        remoteOwner===process.env.VCPCHAT_CORE_REMOTE_ORIGIN &&
        identity.storageId===process.env.VCPCHAT_CORE_EXPECTED_STORAGE_ID &&
        identity.workspace===process.env.VCPCHAT_LOCAL_CORE_WORKSPACE;
    const daily=profile?.remote===true && profile.origin===identity?.origin &&
        profile.storageId===identity?.storageId && profile.workspace===identity?.workspace;
    const trusted=profile ? daily : remoteOwner ? bound : url?.hostname==="127.0.0.1";
    if(!url||url.origin!==identity.origin||url.protocol!=="https:"||!trusted||
        !/^[a-zA-Z0-9_-]{1,96}$/.test(identity.workspace||"")||
        !ID.test(identity.storageId||"")||!ID.test(identity.deviceId||""))throw fail("R3_ADMIN_PAIR_REQUIRED");
    return url;
}

// Observe a leaf through normal Node TLS verification and the already
// authorized isolated CA if one was explicitly embedded in the app.
// A new TLS socket may be dropped before the handshake. Only retry that
// unauthenticated probe, never a certificate refusal or a handoff request.
const transient = new Set(['ECONNRESET','ETIMEDOUT','EPIPE','EAI_AGAIN','ERR_TLS_HANDSHAKE_TIMEOUT']);
function observeLeaf(endpoint, ca) {
    return new Promise((resolve,reject)=>{
        const socket=connect({
            host:endpoint.hostname, port:Number(endpoint.port||443),
            ...(require('node:net').isIP(endpoint.hostname)?{}:{servername:endpoint.hostname}),
            rejectUnauthorized:true, ...(ca && {ca})
        });
        const timer=setTimeout(()=>socket.destroy(fail('ETIMEDOUT')),5000);
        socket.once('error',reject);
        socket.once('close',()=>{
            clearTimeout(timer);
            reject(fail('ECONNRESET'));
        });
        socket.once('secureConnect',()=>{
            const leaf=socket.getPeerCertificate()?.fingerprint256;
            if(socket.authorized && LEAF.test(leaf||'')) resolve(leaf);
            else reject(fail('R3_ADMIN_TLS_UNVERIFIED'));
            socket.destroy();
        });
    });
}
async function verifyLeaf(origin,ca) {
    const endpoint=new URL(origin);
    for(let attempt=0;;attempt++){
        try { return await observeLeaf(endpoint,ca); }
        catch(error) {
            const code=error?.code;
            if(!attempt && transient.has(code)) continue;
            if(code==='ETIMEDOUT' || code==='ERR_TLS_HANDSHAKE_TIMEOUT') throw fail('R3_ADMIN_TLS_TIMEOUT');
            if(transient.has(code) || ['ECONNREFUSED','ENOTFOUND','ENETUNREACH','EHOSTUNREACH'].includes(code))
                throw fail('R3_ADMIN_TLS_CONNECTION_FAILED');
            throw fail('R3_ADMIN_TLS_UNVERIFIED');
        }
    }
}
function parseCookie(response,at){
    const values=response.headers.getSetCookie?.()??[];
    const matching=values.length===1&&/^__Host-r3-admin=([A-Za-z0-9_-]{43}); Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=(\d+)$/.exec(values[0]);
    if(!matching||Number(matching[2])<=0||Number(matching[2])>600)throw fail("R3_ADMIN_INVALID_SESSION");
    return {value:matching[1],expiresAt:at+Number(matching[2])*1000};
}
async function json(response) {
    if(!response?.ok||!response.headers.get("content-type")?.startsWith("application/json")||
        Number(response.headers.get("content-length")||0)>4096||!response.body)
        throw fail("R3_ADMIN_INVALID_SESSION");
    const reader=response.body.getReader();
    const chunks=[];
    let size=0;
    try {
        for(;;){
            const {value,done}=await reader.read();
            if(done)break;
            size+=value.byteLength;
            if(size>4096){await reader.cancel();throw fail("R3_ADMIN_INVALID_SESSION");}
            chunks.push(Buffer.from(value));
        }
        const v=JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if(!v||typeof v!=="object"||Array.isArray(v))throw fail("R3_ADMIN_INVALID_SESSION");
        return v;
    } catch { throw fail("R3_ADMIN_INVALID_SESSION"); }
    finally { reader.releaseLock(); }
}
function deadline(value,time,limit,response,started) {
    // Compare the server's timestamp to its HTTPS Date, not the workstation
    // clock. Round to the end of that second and charge the entire round trip.
    const date=response.headers.get("date");
    const remaining=date===null ? value-time : value-(Date.parse(date)+999);
    const local=date===null ? value : started+remaining;
    if(!Number.isSafeInteger(value)||!Number.isSafeInteger(local)||remaining<=0||
        remaining>limit||local<=time||local>time+limit)throw fail("R3_ADMIN_INVALID_SESSION");
    return local;
}

// All session secrets stay within the native main process. The menu supplies
// no URL, device id, bearer, ticket, cookie or flags from renderer input.
async function beginPairedAdmin({identity,profile,assertCurrent,request,certificate,clock=Date.now}) {
    const origin=checkedIdentity(identity,profile).origin;
    assertCurrent();
    try {
        const leaf=await certificate(origin);
        if(!LEAF.test(leaf||""))throw fail("R3_ADMIN_TLS_UNVERIFIED");
        assertCurrent();
        const clientProof=randomBytes(32).toString("base64url"), body={audience:AUDIENCE,clientProof};
        const started=clock(), offer=await request(ISSUE,body,true);
        const issue=await json(offer);
        assertCurrent();
        if(issue?.exchangePath!==EXCHANGE||!TOKEN.test(issue.ticket||""))throw fail("R3_ADMIN_INVALID_SESSION");
        deadline(issue.expiresAt,clock(),30000,offer,started);
        const exchanging=clock();
        const response=await request(EXCHANGE,{...body,ticket:issue.ticket},false);
        assertCurrent();
        const exchange=await json(response),time=clock();
        const cookie=parseCookie(response,time);
        if(exchange?.landingPath!==LANDING||!TOKEN.test(exchange.csrf||""))throw fail("R3_ADMIN_INVALID_SESSION");
        const expiresAt=Math.min(deadline(exchange.expiresAt,time,600000,response,exchanging),cookie.expiresAt);
        assertCurrent();
        return Object.freeze({identity:Object.freeze({...identity}),assertCurrent,leaf,origin,landingUrl:origin+LANDING,
            cookie:cookie.value,csrf:exchange.csrf,expiresAt});
    } catch(error) {
        // Never propagate callbacks' messages/request bodies to IPC or stdout.
        if(['R3_ADMIN_TLS_UNVERIFIED','R3_ADMIN_TLS_TIMEOUT','R3_ADMIN_TLS_CONNECTION_FAILED'].includes(error?.code) ||
            error?.code==="R3_ADMIN_INVALID_SESSION"||
            error?.code==="R3_ADMIN_PAIR_REQUIRED"||error?.code==="R3_ADMIN_CONNECTION_CHANGED")throw fail(error.code);
        throw fail(error?.status===401||error?.status===403 ? "R3_ADMIN_OWNER_REQUIRED" : "R3_ADMIN_UNAVAILABLE");
    }
}
// Both remote windows use the same TLS pin, but have separate partitions
// and navigation boundaries. VTrade renews through the desktop session.
function pinPartition(partition,access){
    const {X509Certificate}=require("node:crypto");
    const host=new URL(access.origin).hostname;
    partition.setCertificateVerifyProc((request,done)=>{
        let leaf;
        try{leaf=new X509Certificate(request.certificate.data).fingerprint256;}catch{}
        done(request.hostname===host&&leaf&&leaf===access.leaf?0:-2);
    });
    partition.setPermissionCheckHandler(()=>false);
    partition.setPermissionRequestHandler((_contents,_permission,done)=>done(false));
}
function sessionHeaders(access,method,source={},attachCookie=true){
    access.assertCurrent();
    if(access.expiresAt<=Date.now())throw fail("R3_ADMIN_SESSION_EXPIRED");
    const headers={...source};
    const write=!["GET","HEAD"].includes(method);
    for(const key of Object.keys(headers)){
        const name=key.toLowerCase();
        if(name==="authorization"||name==="x-r3-admin-csrf"||(attachCookie&&name==="cookie"))delete headers[key];
        if(write&&name==="origin"){
            if(headers[key]!==access.origin)throw fail("R3_ADMIN_ORIGIN_DENIED");
            delete headers[key];
        }
    }
    if(attachCookie)headers.Cookie=COOKIE+"="+access.cookie;
    if(write){
        headers.Origin=access.origin;
        headers["X-R3-Admin-CSRF"]=access.csrf;
    }
    return headers;
}
module.exports={beginPairedAdmin,verifyLeaf,COOKIE,pinPartition,sessionHeaders};
