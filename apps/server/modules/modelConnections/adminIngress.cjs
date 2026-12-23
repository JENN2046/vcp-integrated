"use strict";

const {createHmac,randomBytes,timingSafeEqual}=require("node:crypto");
const HEADER="x-r3-admin-ingress";
const LOOPBACK=new Set(["127.0.0.1","::1","::ffff:127.0.0.1"]);
const CORE=/^\/core\/api\/r3-admin\/(?:handoff|session(?:\/exchange)?|logout)$/;
const {BROWSER_NOTIFICATION_PATH}=require("../browserNotificationTicket");
const MODEL=/^\/admin_api\/model-connections(?:\/(?:default|catalog-consent|catalog-refresh|secure-editor))?$/;
const OWNER_COOKIE=/(?:^|;)\s*__Host-r3-admin(?:=|;|$)/;
const hasOwnerCookie=headers=>OWNER_COOKIE.test(String(headers.cookie??""));

// Keep the exact same path and query in the signature and in the native
// router. Credentials belong to the session, never to an admin URL.
function panelPath(raw){
    if(typeof raw!=="string"||!raw.startsWith("/")||/[#\\\x00-\x1f]/.test(raw))return null;
    try{
        const url=new URL(raw,"https://127.0.0.1");
        if(url.pathname!==raw.split("?")[0])return null;
        for(const name of url.searchParams.keys())
            if(/^(?:token|ticket|auth|password|secret|credential|proof|session|csrf|bearer|api[_-]?key|access_token|clientProof)$/i.test(name))return null;
        return url.pathname;
    }catch{return null;}
}
function nativeApi(url,headers){
    if(headers.authorization!==undefined||!hasOwnerCookie(headers))return false;
    const pathname=panelPath(url);
    return !!pathname && pathname.startsWith("/admin_api/") &&
        !/^\/admin_api\/(?:model-connections|verify-login|logout|check-auth)(?:\/|$)/i.test(pathname);
}
function nativeRead(url,method,headers){
    return ["GET","HEAD"].includes(method)&&nativeApi(url,headers);
}
function nativeManagement(url,method,headers){
    return ["POST","PUT","PATCH","DELETE"].includes(method)&&nativeApi(url,headers);
}
function route(url,method,headers){
    if(typeof url!=="string")return null;
    if(CORE.test(url)&&["GET","HEAD","POST"].includes(method))return "core";
    if(!hasOwnerCookie(headers)||headers.authorization!==undefined)return null;
    if(method==="GET"&&url.startsWith(BROWSER_NOTIFICATION_PATH+"?"))return "notifications";
    if(url==="/admin_api/logout"&&method==="POST")return "logout";
    if(nativeManagement(url,method,headers))return "manage";
    if(["GET","HEAD"].includes(method)){
        const path=panelPath(url);
        if(path==="/admin_api/check-auth")return "state";
        if(path==="/AdminPanel"||path?.startsWith("/AdminPanel/"))return "asset";
    }
    if(MODEL.test(url)&&["GET","HEAD","POST"].includes(method))return "model";
    return null;
}
function protocolOrigin(origin,pairedOrigin){
    const u=new URL(origin);
    if(u.origin!==origin||u.protocol!=="https:"||(u.hostname!=="127.0.0.1"&&origin!==pairedOrigin))throw Error("R3_ADMIN_PRIVATE_ORIGIN_REQUIRED");
    return u;
}
function value(headers,name){return typeof headers[name]==="string"&&headers[name].length<=8192?headers[name]:"";}
function target(req,origin){
    const {headers,method}=req,url=req.originalUrl??req.url;
    const kind=route(url,method,headers)||(nativeRead(url,method,headers)?"read":null);
    if(!kind||headers.host!==origin.host) return null;
    const from=value(headers,"origin");
    if (from && from!==origin.origin) return null;
    return [kind,method,url,origin.origin,from,value(headers,"cookie"),
        value(headers,"authorization"),value(headers,"x-r3-admin-csrf"),
        value(headers,"x-vcp-core-storage-id"),value(headers,"content-type")];
}
function mac(secret,parts,stamp,nonce){
    return createHmac("sha256",secret).update(JSON.stringify([stamp,nonce,...parts])).digest();
}
function validSecret(secret){return Buffer.isBuffer(secret)&&secret.length===32;}
function createSigner({origin,secret,pairedOrigin,clock=Date.now}){
    const u=protocolOrigin(origin,pairedOrigin);
    if(!validSecret(secret))throw Error("R3_ADMIN_TRANSPORT_UNBOUND");
    const key=Buffer.from(secret);
    return req=>{
        if(req.socket?.encrypted!==true||!LOOPBACK.has(req.socket?.remoteAddress))return null;
        const parts=target(req,u);
        if(!parts)return null;
        const at=String(clock()),nonce=randomBytes(16).toString("hex");
        return at+"."+nonce+"."+mac(key,parts,at,nonce).toString("hex");
    };
}
function createVerifier({origin,secret,pairedOrigin,clock=Date.now}){
    const u=protocolOrigin(origin,pairedOrigin);
    if(!validSecret(secret))throw Error("R3_ADMIN_TRANSPORT_UNBOUND");
    const key=Buffer.from(secret), used=new Map();
    return req=>{
        if(!LOOPBACK.has(req.socket?.remoteAddress))return null;
        const parts=target(req,u), proof=/^(\d{13})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(value(req.headers,HEADER));
        if(!parts||!proof)return null;
        const [,at,nonce,actual]=proof,time=clock();
        if(Math.abs(time-Number(at))>5000||used.has(nonce)||!timingSafeEqual(mac(key,parts,at,nonce),Buffer.from(actual,"hex")))return null;
        // Proxies and Core run on the same host. Keep a short, bounded replay cache.
        for(const [id,until] of used)if(until<time)used.delete(id);
        if(used.size>=2048)return null;
        used.set(nonce,time+10001);
        return {trustedTls:true,hostOrigin:u.origin};
    };
}
// Separate PM2 processes use the same ingress proof as the parent/child
// launcher. Only a private operator directory can supply the shared key.
function privateIngressKey(directory){
    const fs=require("node:fs"),path=require("node:path");
    const fail=()=>{throw Error("R3_ADMIN_TRANSPORT_UNBOUND");};
    if(process.platform!=="linux" || !directory || !path.isAbsolute(directory) ||
        fs.realpathSync(directory)!==directory)fail();
    const dir=fs.statSync(directory);
    if(!dir.isDirectory()||dir.uid!==process.getuid()||(dir.mode&0o077))fail();
    const fd=fs.openSync(path.join(directory,"paired-ingress.key"),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try{
        const st=fs.fstatSync(fd);
        if(!st.isFile()||st.uid!==dir.uid||st.nlink!==1||(st.mode&0o077)||st.size!==32)fail();
        return fs.readFileSync(fd);
    }finally{fs.closeSync(fd);}
}
function fromParent(process,origin){
    const pairedOrigin=process.env?.VCP_R3_ADMIN_ORIGIN;
    if(pairedOrigin){
        if(pairedOrigin!==origin)throw Error("R3_ADMIN_PRIVATE_ORIGIN_REQUIRED");
        const secret=privateIngressKey(process.env.VCP_LOCAL_TRUST_DIR);
        const verify=createVerifier({origin,pairedOrigin,secret});
        Object.defineProperty(verify,"ready",{value:()=>true});
        return verify;
    }
    let verify;
    if(!process.connected)return ()=>null;
    const init=msg=>{
        if(msg?.kind!=="r3-admin:bootstrap"||msg?.origin!==origin||
            typeof msg?.seed!=="string"||!/^[A-Za-z0-9_-]{43}$/.test(msg.seed))return;
        try {
            verify=createVerifier({origin,secret:Buffer.from(msg.seed,"base64url")});
            process.off("message",init);
        } catch { /* not an eligible isolated ingress */ }
    };
    process.on("message",init);
    const ingress=req=>verify?.(req)??null;
    Object.defineProperty(ingress,"ready",{value:()=>Boolean(verify)});
    return ingress;
}
function routeProxy(req,url,headers,pairedAdmin){
    delete headers[HEADER];
    const ingressRoute=route(req.url,req.method,req.headers)||
        ((pairedAdmin?.ownerPanel||pairedAdmin?.ownerRead) && nativeRead(req.url,req.method,req.headers)?"read":null);
    if(["manage","notifications","logout"].includes(ingressRoute)&&!pairedAdmin?.ownerPanel)return "deny";
    const ownerSession=hasOwnerCookie(headers);
    const adminRequest=url.pathname===BROWSER_NOTIFICATION_PATH||/^\/(AdminPanel|admin_api)(\/|$)/.test(url.pathname);
    if(url.pathname===BROWSER_NOTIFICATION_PATH&&ingressRoute!=="notifications")return "deny";
    if(ingressRoute==="core"||(ownerSession&&adminRequest)){
        // Paired credentials have no Basic-auth fallback and can never land on +1.
        const proof=ingressRoute&&pairedAdmin?.sign(req);
        if(!proof)return "deny";
        headers[HEADER]=proof;
        return "core";
    }
    if(ownerSession){
        const remaining=String(headers.cookie).split(";").filter(c=>!/^\s*__Host-r3-admin(?:=|$)/.test(c)).join(";");
        if(remaining)headers.cookie=remaining;
        else delete headers.cookie;
    }
    return url.pathname.startsWith("/AdminPanel")?"legacy":"core";
}
module.exports={privateIngressKey,hasOwnerCookie,nativeRead,nativeManagement,HEADER,route,createSigner,createVerifier,fromParent,routeProxy};
