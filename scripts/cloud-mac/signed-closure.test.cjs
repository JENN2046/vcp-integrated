'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const desktop = require('node:module').createRequire(path.resolve(__dirname,'../../apps/desktop/package.json'));
const {runtimeExecutableRelative,sha256Buffer} = desktop('./modules/bootstrap/runtime-closure');
const {signPackage,verify} = require('./signed-closure.cjs');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'cloudnext-sign-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const app = path.join(root,'CloudNext.app');
    const resources = path.join(app,'Contents','Resources');
    const unpacked = path.join(resources,'app.asar.unpacked');
    const binary = runtimeExecutableRelative('darwin','arm64');
    const original = Buffer.alloc(1024);
    const sourceSha256 = 'a'.repeat(64);
    const authority = Buffer.from(JSON.stringify({authorityProtocol:1,birthState:'unknown',
        sourceSha256,binarySha256:sha256Buffer(original)}));
    const files = [[binary,original],[binary+'.authority.json',authority],
        ['native.node',original],['main.js',Buffer.from('original')]]
        .map(([name,data])=>{
            const file=path.join(unpacked,name);
            fs.mkdirSync(path.dirname(file),{recursive:true});
            fs.writeFileSync(file,data);
            return {path:name,size:data.length,sha256:sha256Buffer(data)};
        });
    fs.writeFileSync(path.join(resources,'vcp-runtime-closure.json'),
        JSON.stringify({platform:'darwin',arch:'arm64',rustRuntime:binary,files}));
    return {app,resources,unpacked,binary:path.join(unpacked,binary),sourceSha256};
}

test('real osx-sign traversal with synthetic binary changes seals before the final bundle command',async t=>{
    const {app,resources,unpacked,binary,sourceSha256}=fixture(t);
    const signed=[];
    t.mock.method(desktop('@electron/osx-sign/dist/cjs/util'),'execFileAsync',async(command,args)=>{
        assert.equal(command,'codesign');
        if (args[0]!=='--sign') return '';
        const file=args.at(-1);
        signed.push(file);
        if (file===app) await verify(resources);
        else fs.appendFileSync(file,'changed by test');
        return '';
    });
    await signPackage(app,desktop('@electron/osx-sign').signAsync,'fixture.plist');
    assert.equal(signed.at(-1),app);
    assert.ok(signed.includes(binary) && signed.includes(path.join(unpacked,'native.node')));
    const authority=JSON.parse(fs.readFileSync(binary+'.authority.json'));
    assert.equal(authority.sourceSha256,sourceSha256);
    assert.equal(authority.binarySha256,sha256Buffer(fs.readFileSync(binary)));
    fs.appendFileSync(binary,'post-sign mutation');
    await assert.rejects(verify(resources),{code:'HISTORY_AUTHORITY_BUILD_UNVERIFIED'});
});

test('neither stale input nor unrelated file drift can be reissued as a signed baseline',async t=>{
    const {app,unpacked,binary}=fixture(t);
    await assert.rejects(signPackage(app,async({optionsForFile})=>{
        optionsForFile(binary);
        fs.appendFileSync(path.join(unpacked,'main.js'),'unexpected');
        optionsForFile(app);
    }),/main.js/);
    fs.appendFileSync(binary,'invalid input');
    await assert.rejects(signPackage(app,async()=>assert.fail('must not sign')),{code:'HISTORY_AUTHORITY_BUILD_UNVERIFIED'});
});
