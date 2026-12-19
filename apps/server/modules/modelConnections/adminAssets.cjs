"use strict";

const express=require("express");
const {route}=require("./adminIngress.cjs");

/**
 * The same Admin Vue build, through a narrow additional route, not a
 * replacement for the standalone Admin Server's existing auth middleware.
 * Pair authority is held in Core. Never forward a paired cookie to port+1.
 */
function createAdminAssets({authority,assetRoot,models}){
    const serve=express.static(assetRoot,{dotfiles:"deny",fallthrough:false,redirect:false,index:"index.html",cacheControl:false});
    return function isolatedPairedAdmin(req,res,next) {
        const kind=route(req.originalUrl,req.method,req.headers);
        if(!["asset","state","model"].includes(kind))return next();
        res.set("Cache-Control","no-store");
        res.set("Referrer-Policy","no-referrer");
        res.set("X-Content-Type-Options","nosniff");
        res.set("X-Frame-Options","DENY");
        res.set("Content-Security-Policy","default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; connect-src 'self'");
        try{authority(req);}catch(e){
            return res.status(e.status??403).json({code:/^R3_ADMIN_[A-Z0-9_]+$/.test(e.code||"")?e.code:"R3_ADMIN_SESSION_DENIED"});
        }
        if(kind==="state")return res.status(200).json({authenticated:true,user:{username:"R3 Owner",role:"r3-model-owner"}});
        if(kind==="model")return models?models(req,res):res.status(404).json({code:"R3_ADMIN_MODEL_CONNECTIONS_NOT_ENABLED"});
        const saved=req.url;
        req.url=["/AdminPanel/base-config","/AdminPanel/dashboard"].includes(req.originalUrl)?"/index.html":req.originalUrl.slice("/AdminPanel".length);
        return serve(req,res,error=>{
            req.url=saved;
            return res.status(error?.status===404?404:503).json({code:"R3_ADMIN_ASSET_UNAVAILABLE"});
        });
    };
}
module.exports={createAdminAssets};
