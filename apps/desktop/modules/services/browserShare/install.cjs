'use strict';
// Developer setup. Only fresh, explicitly selected user-data directories.
const fs=require('node:fs'), path=require('node:path'),crypto=require('node:crypto');
function install(root, chromeData) {
    if(!path.isAbsolute(root)||!path.isAbsolute(chromeData)||root===chromeData||process.platform!=='darwin')
        throw Error('EXPECTED_ISOLATED_MAC_DIRECTORIES');
    for(const dir of [root,chromeData]){
        if(fs.realpathSync(path.dirname(dir))!==path.dirname(dir))throw Error('NON_CANONICAL_PATH');
        fs.mkdirSync(dir,{mode:0o700});
    }
    const ext=path.join(root,'extension');
    fs.cpSync(path.join(__dirname,'extension'),ext,{recursive:true});
    const id=crypto.createHash('sha256').update(ext).digest('hex').slice(0,32).replace(/./g,c=>'abcdefghijklmnop'[parseInt(c,16)]);
    const origin='chrome-extension://'+id+'/';
    const name='com.vcp.desktop.read';
    for(const file of ['host.cjs','frames.cjs'])fs.copyFileSync(path.join(__dirname,file),path.join(root,file));
    fs.writeFileSync(path.join(root,'host.json'),JSON.stringify({origin}),{mode:0o600});
    const launch=path.join(root,'launch');
    const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
    fs.writeFileSync(launch,'#!/bin/sh\nexec /usr/bin/env -i '+quote(process.execPath)+' '+quote(path.join(root,'host.cjs'))+' "$@"\n',{mode:0o700});
    const registry=path.join(chromeData,'NativeMessagingHosts');
    fs.mkdirSync(registry,{mode:0o700});
    fs.writeFileSync(path.join(registry,name+'.json'),JSON.stringify({name,description:'VCPChat tab sharing',type:'stdio',
        path:launch,allowed_origins:[origin]}),{mode:0o600,flag:'wx'});
    return {ext,id,origin};
}
if(require.main===module)console.log(JSON.stringify(install(...process.argv.slice(2))));
module.exports={install};
