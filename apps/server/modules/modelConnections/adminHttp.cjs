"use strict";

const {AUDIENCE}=require("./adminHandoff.cjs");
const BEARER=/^Bearer ([A-Za-z0-9_-]{43})$/;

function fail(code,status=403){return Object.assign(new Error(code),{code,status});}
function exact(body,keys){
    if(!body||Array.isArray(body)||typeof body!=="object"||Object.keys(body).sort().join(",")!==keys)
        throw fail("R3_ADMIN_REQUEST_INVALID",400);
    return body;
}
function value(req,key){return req.get?.(key)??req.headers?.[key];}

/**
 * Staged HTTP adapter. The caller must supply the trusted listener binding;
 * req.headers (including X-Forwarded-* and Host) are not a TLS assertion.
 * This adapter must not be placed before the existing legacy AdminPanel guard
 * or used as an auth fallback. Integration chooses legacy or paired auth at
 * the protected application boundary, not inside these exchange routes.
 */
function createAdminProtocol({handoff,listener,workspace,storageId}){
    if(!handoff||typeof listener!=="function")throw fail("R3_ADMIN_TRANSPORT_UNBOUND",503);
    const ingressForRequest=new WeakMap();
    function info(req,allowPanelQuery=false){
        // The private proxy proof is single-use, but long-running protected
        // model work must recheck this same request's live Owner repeatedly.
        const t=ingressForRequest.get(req)??listener(req);
        if(!t||t.trustedTls!==true||typeof t.hostOrigin!=="string")throw fail("R3_ADMIN_TRANSPORT_UNBOUND",403);
        ingressForRequest.set(req,t);
        const target=String(req.originalUrl??req.url??req.path??"");
        // Endpoints for this protocol never accept query params/fragments,
        // which prevents bad integrations from stashing a ticket in the URL.
        const hasUrlCredentials=(!allowPanelQuery && target.includes("?"))||target.includes("#");
        return {method:req.method,trustedTls:true,hostOrigin:t.hostOrigin,
            origin:value(req,"origin"),hasUrlCredentials,
            cookie:value(req,"cookie"),csrf:value(req,"x-r3-admin-csrf")};
    }
    function api(fn){
        return (req,res)=>{
            res.set("Cache-Control","no-store");
            res.set("Referrer-Policy","no-referrer");
            try{return fn(req,res);}
            catch(e){
                // A framework/native SDK failure might include credentials or request
                // content in its exception. Only stable protocol codes cross.
                const known=typeof e?.code==="string"&&/^R3_ADMIN_[A-Z0-9_]+$/.test(e.code);
                return res.status(known?e.status??403:500).json({code:known?e.code:"R3_ADMIN_UNAVAILABLE"});
            }
        };
    }
    const issue=api((req,res)=>{
        const v=exact(req.body,"audience,clientProof");
        const deviceBearer=BEARER.exec(value(req,"authorization")||"")?.[1];
        if(value(req,"x-vcp-core-storage-id")!==storageId)throw fail("R3_ADMIN_BINDING_INVALID");
        const result=handoff.issue({...info(req),audience:v.audience,clientProof:v.clientProof,
            deviceBearer,workspace,storageId});
        return res.status(200).json(result);
    });
    const exchange=api((req,res)=>{
        const v=exact(req.body,"audience,clientProof,ticket");
        if(value(req,"authorization")!==undefined)throw fail("R3_ADMIN_EXCHANGE_AUTH_HEADER_DENIED",400);
        const result=handoff.exchange({...info(req),audience:v.audience,clientProof:v.clientProof,ticket:v.ticket});
        res.set("Set-Cookie",result.setCookie);
        return res.status(200).json({landingPath:result.landingPath,csrf:result.csrf,expiresAt:result.expiresAt});
    });
    function authority(req){
        const kind=require("./adminIngress.cjs").route(req.originalUrl??req.url,req.method,req.headers);
        return handoff.requireSession(info(req,kind==="asset"||kind==="state"));
    }
    function notificationAuthority(req){
        const session=info(req,true);
        const check=()=>handoff.requireSession(session);
        check();
        return check;
    }
    function nativeAuthority(req,res,next){
        try {
            const ingress=require("./adminIngress.cjs");
            const read=ingress.nativeRead(req.originalUrl,req.method,req.headers);
            if(!read&&!ingress.nativeManagement(req.originalUrl,req.method,req.headers))return res.sendStatus(403);
            if(!handoff.requireSession(info(req,true)).coreAdminOwner)return res.sendStatus(403);
        } catch {return res.status(403).json({code:"R3_ADMIN_OWNER_REQUIRED"});}
        res.locals.vcpAdminName="R3 Owner";
        res.set("Cache-Control","no-store");
        return next();
    }
    const status=api((req,res)=>{
        const a=authority(req);
        return res.status(200).json({pairedOwner:true,workspace:a.workspace,expiresAt:a.expiresAt,audience:AUDIENCE});
    });
    const logout=api((req,res)=>{
        res.set("Set-Cookie",handoff.revoke(info(req)));
        return res.status(200).json({ok:true});
    });
    return Object.freeze({nativeAuthority,notificationAuthority,issue,exchange,status,logout,authority});
}
module.exports={createAdminProtocol};
