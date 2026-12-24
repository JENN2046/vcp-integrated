"use strict";
const {randomBytes,createHash,timingSafeEqual}=require("node:crypto");

const AUDIENCE="r3-admin-panel";
const COOKIE="__Host-r3-admin";
const ISSUE_TTL=30_000;
const SESSION_TTL=10*60_000;
const SAFE_READ=new Set(["GET","HEAD"]);
const SAFE_MUTATION=new Set(["POST","PUT","PATCH","DELETE"]);
const BASE64=/^[A-Za-z0-9_-]{43}$/;
const ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const token=()=>randomBytes(32).toString("base64url");
const hash=x=>createHash("sha256").update(x).digest("hex");
const validToken=x=>typeof x==="string"&&BASE64.test(x);

function failure(code,status=403){return Object.assign(new Error(code),{code,status});}
function check(p,code,status){if(!p)throw failure(code,status);}
function sameHash(value,expected){
    const x=Buffer.from(hash(value),"hex"),y=Buffer.from(expected,"hex");
    return x.length===y.length&&timingSafeEqual(x,y);
}
function parseCookie(value){
    if(typeof value!=="string"||value.length>8192)return null;
    const candidates=value.split(";").map(part=>part.trim()).flatMap(part=>part.startsWith(COOKIE+"=")?[part.slice(COOKIE.length+1)]:[]);
    return candidates.length===1&&validToken(candidates[0])?candidates[0]:null;
}
function fixedOrigin(value){
    let u;
    try{u=new URL(value);}catch{}
    check(u&&u.protocol==="https:"&&u.origin===value&&!u.username&&!u.password,"R3_ADMIN_ORIGIN_INVALID");
    return value;
}
function cookie(value,until,now) {
    return COOKIE+"="+value+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="+Math.max(0,Math.floor((until-now)/1000));
}

/**
 * Protocol controller, not a web route. Deployment must pass a verified TLS
 * request bound to its own paired origin and use standard Core bearer lookup.
 * Owner must be an explicit, revocable durable Core grant, not inferred from
 * the generic config scope or supplied by desktop/UI.
 */
function createAdminHandoff({origin,workspace,storageId,resolvePair,liveOwner,now=Date.now,isDraining=()=>false}){
    fixedOrigin(origin);
    check(typeof workspace==="string"&&ID.test(workspace)&&typeof storageId==="string"&&ID.test(storageId)&&
        typeof resolvePair==="function"&&typeof liveOwner==="function","R3_ADMIN_BINDING_INVALID");
    const pending=new Map(),sessions=new Map();
    function prune(){
        for(const target of [pending,sessions])for(const [key,value] of target)if(value.expiresAt<=now())target.delete(key);
    }
    function binding(request,{originRequired=true}={}){
        // trustedTls must come from trusted listener metadata, never a request body
        // nor an untrusted forwarding header. No HTTP or generic origin fallback.
        check(request?.trustedTls===true&&request?.hostOrigin===origin&&
            ((!originRequired&&request?.origin===undefined)||request?.origin===origin),"R3_ADMIN_ORIGIN_DENIED");
        check(!request?.hasUrlCredentials,"R3_ADMIN_URL_CREDENTIALS_DENIED",400);
    }
    function trusted(record){
        check(record&&record.kind==="desktop"&&record.owner===true&&
            typeof record.deviceId==="string"&&ID.test(record.deviceId)&&
            Number.isSafeInteger(record.roleVersion)&&record.roleVersion>=1&&
            (record.grantGeneration===undefined||/^[a-f0-9]{64}$/.test(record.grantGeneration))&&
            Number.isSafeInteger(record.expiresAt)&&record.expiresAt>now()&&
            record.origin===origin&&record.workspace===workspace&&record.storageId===storageId,
            "R3_ADMIN_PAIRED_OWNER_REQUIRED",403);
        check(!isDraining(),"R3_ADMIN_HOST_DRAINING",503);
        return record;
    }
    function active(record){
        const current=trusted(liveOwner(record.deviceId));
        check(current.deviceId===record.deviceId&&current.roleVersion===record.roleVersion&&
            current.grantGeneration===record.grantGeneration,"R3_ADMIN_ROLE_CHANGED",403);
        return current;
    }
    function issue(request){
        binding(request);
        check(request.method==="POST"&&request.audience===AUDIENCE&&request.workspace===workspace&&
            request.storageId===storageId&&validToken(request.clientProof)&&validToken(request.deviceBearer),
            "R3_ADMIN_ISSUE_INVALID",400);
        const actor=trusted(resolvePair(request.deviceBearer));
        const current=active(actor);
        prune();
        check(pending.size<128&&[...pending.values()].filter(e=>e.deviceId===actor.deviceId).length<3,
            "R3_ADMIN_TICKET_LIMIT",429);
        const ticket=token();
        const expiresAt=Math.min(now()+ISSUE_TTL,actor.expiresAt,current.expiresAt);
        pending.set(hash(ticket),Object.freeze({deviceId:actor.deviceId,roleVersion:actor.roleVersion,grantGeneration:actor.grantGeneration,
            origin,workspace,storageId,audience:AUDIENCE,proofHash:hash(request.clientProof),expiresAt}));
        return {ticket,expiresAt,exchangePath:"/core/api/r3-admin/session/exchange"};
    }
    function exchange(request) {
        check(request?.method==="POST"&&validToken(request.ticket)&&validToken(request.clientProof),"R3_ADMIN_EXCHANGE_INVALID",410);
        const key=hash(request.ticket), entry=pending.get(key);
        check(entry,"R3_ADMIN_TICKET_USED_OR_INVALID",410);
        // Consume first and synchronously: no retry of an existing ticket on any outcome.
        pending.delete(key);
        binding(request);
        check(entry.audience===AUDIENCE&&entry.origin===origin&&entry.storageId===storageId&&
            request.audience===AUDIENCE&&sameHash(request.clientProof,entry.proofHash),"R3_ADMIN_TICKET_SCOPE_DENIED",410);
        check(entry.expiresAt>now(),"R3_ADMIN_TICKET_EXPIRED",410);
        const owner=active(entry);
        const expiresAt=Math.min(now()+SESSION_TTL,owner.expiresAt);
        prune();
        check(sessions.size<128,"R3_ADMIN_SESSION_LIMIT",429);
        const session=token(),csrf=token();
        sessions.set(hash(session),Object.freeze({deviceId:entry.deviceId,roleVersion:entry.roleVersion,grantGeneration:entry.grantGeneration,
            origin,workspace,storageId,audience:AUDIENCE,expiresAt,csrfHash:hash(csrf)}));
        return {setCookie:cookie(session,expiresAt,now()),expiresAt,csrf,landingPath:"/AdminPanel/base-config"};
    }
    function requireSession(request){
        const mutation=SAFE_MUTATION.has(request?.method);
        check(mutation||SAFE_READ.has(request?.method),"R3_ADMIN_METHOD_DENIED",405);
        binding(request,{originRequired:mutation});
        const present=parseCookie(request.cookie);
        check(present,"R3_ADMIN_SESSION_REQUIRED",401);
        const id=hash(present),entry=sessions.get(id);
        check(entry&&entry.expiresAt>now(),"R3_ADMIN_SESSION_EXPIRED",401);
        active(entry);
        if(mutation)check(validToken(request.csrf)&&sameHash(request.csrf,entry.csrfHash),"R3_ADMIN_CSRF_DENIED",403);
        return Object.freeze({coreAdminOwner:true,deviceId:entry.deviceId,workspace,storageId,origin,audience:AUDIENCE,expiresAt:entry.expiresAt});
    }
    function revoke(request){requireSession(request);sessions.delete(hash(parseCookie(request.cookie)));return cookie("",now(),now());}
    return Object.freeze({issue,exchange,requireSession,revoke});
}
module.exports={createAdminHandoff,AUDIENCE,COOKIE};
