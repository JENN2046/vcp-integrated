'use strict';
// Run via the staged Electron binary (ELECTRON_RUN_AS_NODE=1).
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict');
const resourcesDirectory=path.resolve(process.argv[2]), manifest=JSON.parse(fs.readFileSync(path.join(resourcesDirectory,'vcp-runtime-closure.json')));
const pkg=path.join(resourcesDirectory,'app.asar');
const policy=require(path.join(pkg,'modules/bootstrap/runtime-closure.js'));
const verify=require(path.join(pkg,'modules/bootstrap/packed-runtime.js'));
const asar={extractFile:(archive,file)=>fs.readFileSync(path.join(archive,file))};
(async()=>{
 assert.equal(manifest.buildId,require('./patch.json').buildId);
 assert.equal(manifest.platform,process.platform);assert.equal(manifest.arch,process.arch);
 assert.deepEqual(policy.validateRuntimePolicy(manifest).failures,[]);
 assert.deepEqual(verify.verifyPackagedRuntime({resourcesDirectory,manifest,asar}).failures,[]);
 await verify.verifyPackagedCdsAuthority({resourcesDirectory,manifest});
 console.log(JSON.stringify({build:manifest.buildId,cds:true,closure:manifest.files.length}));
})().catch(e=>{console.error(e.message);process.exitCode=1;});
