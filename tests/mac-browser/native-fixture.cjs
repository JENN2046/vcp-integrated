'use strict';
// Kept out of the product. Never load or replace the installed Chrome registration.
const {randomBytes,randomUUID}=require('node:crypto');
const path=require('node:path'),fs=require('node:fs'),net=require('node:net');
const windows=process.platform==='win32';

function installFixture(t,src,base,profile) {
    const helper=process.env.BROWSER_TEST_HELPER;
    if (!helper || !path.isAbsolute(helper)) throw Error('Expected an isolated native helper');
    const staging=path.join(base,'fixture');
    fs.mkdirSync(staging,{mode:0o700});
    fs.cpSync(path.join(src,'extension'),path.join(staging,'extension'),{recursive:true});
    fs.copyFileSync(path.join(src,'registration.cjs'),path.join(staging,'registration.cjs'));
    if(windows){
        if(process.env.BROWSER_TEST_TEMP_HKCU!=='1')throw Error('Temporary HKCU registration not enabled');
        // Only the two endpoints' host name changes. Use a unique key even on
        // hosts which already have a production extension installed.
        const name='com.vcp.desktop.read.lab'+randomBytes(12).toString('hex');
        for(const file of ['registration.cjs','extension/share.js']){
            const dst=path.join(staging,file);
            fs.writeFileSync(dst,fs.readFileSync(dst,'utf8').replaceAll('com.vcp.desktop.read',name));
        }
    }
    const reg=require(path.join(staging,'registration.cjs'));
    const l=reg.layout({home:base,profile,daily:false,resources:path.join(base,'Resources')});
    if(windows&&!/^com\.vcp\.desktop\.read\.lab[a-f0-9]{24}$/.test(l.name))throw Error('Unexpected host');
    fs.mkdirSync(l.chrome,{recursive:true,mode:0o700});
    fs.mkdirSync(path.dirname(l.source),{recursive:true});
    fs.copyFileSync(helper,l.source);fs.chmodSync(l.source,0o700);
    reg.prepare(l);
    t.after(()=>reg.unregister(l));
    reg.prepare(l);
    return {id:l.origin.split('/')[2],origin:l.origin,root:l.root,ext:l.extension,chrome:l.chrome,
        remove(){reg.unregister(l);if(reg.inspect(l).registered)throw Error('Registration remains');}};
}

// GUI Electron on Windows cannot rely on redirected console input. This
// ephemeral pipe carries only loopback test commands, never a daily identity.
function fixturePipe(t){
    if(!windows)return null;
    const name='\\\\.\\pipe\\vcp-fixture-'+randomUUID();
    const server=net.createServer();
    const connected=new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{server.close();reject(Error('Fixture pipe timeout'));},15000);
        server.once('connection',socket=>{clearTimeout(timer);server.close();resolve(socket);});
        server.once('error',reject);
    });
    server.maxConnections=1;
    server.listen(name);
    t.after(()=>server.close());
    return {name,connected};
}
module.exports={installFixture,fixturePipe};
