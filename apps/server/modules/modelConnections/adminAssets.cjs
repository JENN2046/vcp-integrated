"use strict";

const express=require("express");
const path=require("node:path");
const {route}=require("./adminIngress.cjs");

/**
 * The same Admin Vue build, through a narrow additional route, not a
 * replacement for the standalone Admin Server's existing auth middleware.
 * Pair authority is held in Core. Never forward a paired cookie to port+1.
 */
function createAdminAssets({authority,assetRoot,logout}){
    const serve=express.static(assetRoot,{dotfiles:"deny",fallthrough:false,redirect:false,index:"index.html",cacheControl:false,
        setHeaders(res,file){
            const name=path.relative(assetRoot,file).split(path.sep).join("/");
            // Only Vite content-addressed files. HTML, authorization and all
            // administrative data are reloaded and reauthorized on every open.
            if(/^assets\/(?:js\/|css\/)?[\w.-]+-[\w-]{8}\.(?:js|css|woff2?|png|svg|webp)$/i.test(name))
                res.setHeader("Cache-Control","private, max-age=86400, immutable");
        }});
    return function isolatedPairedAdmin(req,res,next) {
        const kind=route(req.originalUrl,req.method,req.headers);
        if(kind==="logout")return logout?logout(req,res):res.sendStatus(403);
        if(!["asset","state"].includes(kind))return next();
        res.set("Cache-Control","no-store");
        res.set("Referrer-Policy","no-referrer");
        res.set("X-Content-Type-Options","nosniff");
        res.set("X-Frame-Options","DENY");
        res.set("Content-Security-Policy","default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; connect-src 'self'");
        try{authority(req);}catch(e){
            return res.status(e.status??403).json({code:/^R3_ADMIN_[A-Z0-9_]+$/.test(e.code||"")?e.code:"R3_ADMIN_SESSION_DENIED"});
        }
        if(kind==="state")return res.status(200).json({authenticated:true,user:{username:"R3 Owner",role:"admin"}});
        const saved=req.url;
        // History-mode Vue routes (including plugin/:name/config) all use
        // the same application shell. Static files stay inside the Vue dist.
        const relative=req.originalUrl.split("?")[0].slice("/AdminPanel".length);
        const extension=path.posix.extname(relative);
        if(extension&&!/^\.(?:html|js|mjs|css|svg|png|gif|webp|ico|woff2?|ttf|eot)$/i.test(extension))return res.sendStatus(404);
        req.url=extension?relative:"/index.html";
        return serve(req,res,error=>{
            req.url=saved;
            return res.status(error?.status===404?404:503).json({code:"R3_ADMIN_ASSET_UNAVAILABLE"});
        });
    };
}
module.exports={createAdminAssets};
