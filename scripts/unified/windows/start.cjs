'use strict';
const fs=require('node:fs'),path=require('node:path'),https=require('node:https'),net=require('node:net');
const {fork,spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');
const sleep=require('node:timers/promises').setTimeout;
const {ownerOnly}=require('../../../packages/core-rules/windowsPrivate.cjs');
const source=path.resolve(__dirname,'../../..'),base=path.dirname(source);
const test=process.argv.includes('--probe');
const anchorBase=path.join(process.env.LOCALAPPDATA,'Nobao-R3-Anchor');
const anchor=path.join(anchorBase,test?'probe':'authority');
Object.assign(process.env,{R11_ROOT:path.join(base,test?'probe':'state'),R11_TLS_PORT:test?'21946':'21936',R11_HTTP_PORT:test?'21947':'21937'});
const {host,root,files,core,origin,http:port,model,tls}=require('../host/settings.cjs');
const profile=path.join(root,'profile'),server=path.join(source,'apps/server'),desktop=path.join(source,'apps/desktop');
const home=path.join(host,'responsibility'),pin=path.join(profile,'enrollment.fingerprint'),ready=path.join(profile,'enrollment.ready');
const exists=fs.existsSync,lock=net.createServer(s=>s.destroy());
const system=Object.fromEntries(['SystemRoot','WINDIR','ComSpec','PATHEXT','LOCALAPPDATA','APPDATA','USERPROFILE','ProgramFiles','ProgramData','USERNAME','USERDOMAIN','HOMEDRIVE','HOMEPATH'].map(k=>[k,process.env[k]]));
const env={...system,PATH:[path.dirname(process.execPath),path.join(system.SystemRoot,'System32'),system.SystemRoot].join(';'),
    TMP:path.join(root,'tmp'),TEMP:path.join(root,'tmp'),HOME:path.join(root,'home'),LANG:'zh_CN.UTF-8',TZ:'Asia/Taipei'};
function check(ok,code){if(!ok)throw Error(code);}
const log=(...args)=>console.log(...args);
function channel(){
    const lines=fs.readFileSync(path.join(system.USERPROFILE,'Desktop','凭据.evn'),'utf8').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
    check(lines.length===2 && /^[\x21-\x7e]+$/.test(lines[1]),'MODEL_FILE');
    const u=new URL(lines[0]);
    check(u.protocol==='https:' && !u.username && !u.password && !u.search && !u.hash && /^\/(v1\/?)?$/.test(u.pathname),'MODEL_ENDPOINT');
    return {key:lines[1],endpoint:{hostname:u.hostname,port:u.port||443},request:https.request};
}
const relay=require('../relay.cjs').relay({cloud:{models:[model,'doubao-seed-evolving','gemini-embedding-2'],connect:channel,
    record:({status,model,code})=>log('provider',model,status,code||'')}});
let worker,client,closeFront,vault,watcher,stopping=false;
const save=(file,data)=>fs.writeFileSync(file,data,{flag:'wx',flush:true});
function fingerprint(){
    check(ownerOnly(pin),'FINGERPRINT_ACL');
    const value=fs.readFileSync(pin,'ascii');
    check(/^[0-9a-f]{64}$/.test(value),'FINGERPRINT_INVALID');
    return value;
}
function stop(){
    if(stopping)return;
    stopping=true;
    watcher?.close();closeFront?.();
    if(worker?.connected)worker.send({kind:'r3:windows-stop'});
    else finish();
}
function finish(){
    if(vault)fs.rmSync(vault,{recursive:true,force:true});
    relay.server.close();lock.close();
    log('closed');
    process.exit(process.exitCode||0);
}
function fail(e){
    log('failed',e.code||e.message?.slice(0,90),e.stack?.split('\n')[1]?.slice(0,150));
    process.exitCode=1;stop();
}
async function start(){
    check(process.platform==='win32' && ownerOnly(base) && ownerOnly(anchorBase) &&
        fs.statSync(base).dev!==fs.statSync(anchorBase).dev,'PRIVATE_VOLUMES');
    lock.listen(tls+4,'127.0.0.1');
    try{await once(lock,'listening');}catch(e){
        if(!test && e.code==='EADDRINUSE' && exists(root) && ownerOnly(root)){
            fs.writeFileSync(path.join(root,'activate'),'focus');return;
        }
        throw e;
    }
    channel();
    const cfg=path.join(server,'config.env');
    if(!exists(cfg))save(cfg,'# R3 Windows isolated ToolBox');
    check(ownerOnly(cfg) && fs.readFileSync(cfg,'utf8').trim()==='# R3 Windows isolated ToolBox','UNEXPECTED_SERVER_CONFIG');
    const first=!exists(root);
    if(!first)check(ownerOnly(root) && ownerOnly(profile) && ownerOnly(host) &&
        exists(path.join(host,'core/core.sqlite')) && exists(path.join(host,'ca.pem')) &&
        exists(path.join(host,'tls.key')) && exists(files),'ORIGINAL_STATE_REQUIRED');
    for(const dir of [root,profile,env.TMP,env.HOME]){
        fs.mkdirSync(dir,{recursive:true});check(ownerOnly(dir),'PRIVATE_PROFILE');
    }
    const signed=exists(pin);
    const publicFile=path.join(profile,'enrollment.public.json');
    const pairedAdmin=!test;
    const signerBinding=!test && (!signed || exists(publicFile));
    function readBinding(value){
        if(!signerBinding)return {};
        check(ownerOnly(publicFile),'OWNER_BINDING_ACL');
        const {deviceId,origin:from,workspace,storageId,ownerId,fingerprint:key}=JSON.parse(fs.readFileSync(publicFile,'utf8'));
        check(key===value && from===origin && workspace===core.VCP_CORE_WORKSPACE && ownerId==='nobao' &&
            /^[0-9a-f-]{36}$/.test(deviceId) && /^[0-9a-f-]{36}$/.test(storageId),'OWNER_BINDING_CHANGED');
        return {deviceId,storageId,workspace,ownerId,origin};
    }
    if(signed)check(ownerOnly(home) && ownerOnly(anchor) && ownerOnly(path.join(anchor,'anchor.json')) &&
        ownerOnly(path.join(home,'signers/authority.json')),'ORIGINAL_AUTHORITY_REQUIRED');
    check(signed===exists(home) && signed===exists(anchor),'ORIGINAL_SIGNER_REQUIRED');
    const electron=path.join(desktop,'node_modules/electron/dist/electron.exe');
    const appEnv={...env,VCPCHAT_REPAIR11:'1',VCPCHAT_R3_ISOLATED:'1',VCPCHAT_APP_DATA_DIR:profile,
        VCPCHAT_R3_ENROLLMENT_FILE:pin,VCPCHAT_CORE_REMOTE_ORIGIN:origin,VCPCHAT_LOCAL_CORE_WORKSPACE:core.VCP_CORE_WORKSPACE,
        NODE_EXTRA_CA_CERTS:path.join(host,'ca.pem'),ALLOWED_DIRECTORIES:files,DEFAULT_DOWNLOAD_DIR:files,
        LOUDNESS_DB_PATH:path.join(profile,'loudness_cache.db')};
    if(signerBinding)appEnv.VCPCHAT_R3_SIGNER_BINDING='1';
    if(pairedAdmin){
        appEnv.VCPCHAT_R3_OWNER_BINDING='1';
        appEnv.VCPCHAT_R3_OPERATOR_NODE=process.execPath;
        appEnv.VCPCHAT_R3_OPERATOR_CORE=core.VCP_CORE_DATA_DIR;
    }
    const device=path.join(profile,'.vcp-core/device.json');
    check(exists(device)===exists(path.join(profile,'.vcp-core/profile.json')) && (!signed||exists(device)),'ORIGINAL_DEVICE_REQUIRED');
    if(exists(device)){
        const r=spawnSync(electron,[desktop],{env:{...appEnv,VCPCHAT_R3_CHECK_IDENTITY:'1'},cwd:profile,windowsHide:true,timeout:30000});
        check(r.status===0,'DPAPI_IDENTITY_CHECK');
    }
    fs.rmSync(ready,{force:true});
    relay.server.listen(0,'127.0.0.1');await once(relay.server,'listening');
    process.env.R11_API_URL='http://127.0.0.1:'+relay.server.address().port;
    process.env.R11_API_KEY=relay.token;
    vault=await require('../host/prepare.cjs')();
    const layout={env:{VCP_CORE_R3_HOME:home,VCP_CORE_R3_ANCHOR:anchor,VCP_CORE_R3_NATIVE_SPACE:files,
        VCP_CORE_R3_NATIVE_OWNER:'nobao',VCP_CORE_R3_REVIEW_MODEL:'doubao-seed-evolving',VCP_CORE_R3_PERSISTENT:'1',
        VCP_R3_ISOLATED_ENROLLMENT:'1',VCP_CORE_R3_STATUS_IPC:'1',...(signed&&{VCP_CORE_R3_FINGERPRINT:fingerprint()})}};
    const tools='ToolConfigs/dynamic_tool_bridge.config.json';
    const toolConfig=path.join(server,tools);
    if(!test && first && JSON.parse(fs.readFileSync(toolConfig)).useRagEmbeddings)
        fs.copyFileSync(path.join(host,'apps/server',tools),toolConfig);
    const seed=require('node:crypto').randomBytes(32);
    if(pairedAdmin){
        layout.env.VCP_R3_LOCAL_PAIRED_ADMIN='1';
        layout.env.VCP_R3_ADMIN_OWNER_READ='1';
        if(signerBinding)layout.env.VCP_R3_LOCAL_SIGNER_BINDING="1";
        if(signed && signerBinding)layout.env.VCP_CORE_R3_LOCAL_OWNER_ID=readBinding(fingerprint()).deviceId;
        layout.pairedAdmin={ownerPanel:true,sign:require('../../../apps/server/modules/modelConnections/adminIngress.cjs')
            .createSigner({origin,secret:seed})};
    }
    const childEnv={...env,...core,...layout.env,PORT:String(port),VCP_LOCAL_LISTEN_HOST:'127.0.0.1',
        NODE_OPTIONS:'--require="'+path.resolve(__dirname,'../host/loopback.cjs').split(path.sep).join('/')+'"',VCP_LOCAL_TRUST_DIR:vault,
        VCP_CORE_DEFAULT_AGENT_MODEL:model,VCP_CORE_RECOVERY_ADVICE:'1',VCP_CORE_CONTINUITY:'1',VCP_CORE_AA_HIGHLIGHTS:'1',
        VCP_CORE_CDS_BINARY:path.join(desktop,'modules/services/chatDataService/bin/win32-x64/vcp_chat_data_service.exe'),
        VCP_EMOJI_LIST_DIR:host+'/emoji',VCP_PLUGIN_DATA_DIR:host+'/plugins',VCP_NATIVE_PLUGIN_STATE_DIR:host+'/plugin-state',
        VCP_TOOL_CALL_RECORDS_CONFIG_PATH:host+'/tool-records.json',VCP_TOOL_CALL_RECORDS_DB_PATH:host+'/records.sqlite',
        AA_NATIVE_STATE_DIR:host+'/aa',RAG_NATIVE_STATE_DIR:host+'/rag',ONERING_NATIVE_STATE_DIR:host+'/onering',
        KNOWLEDGEBASE_ROOT_PATH:path.join(host,'diary'),KNOWLEDGEBASE_STORE_PATH:path.join(host,'vector'),
        WhitelistEmbeddingModel:'gemini-embedding-2',VECTORDB_DIMENSION:'3072',TDB_KNOWLEDGE_ENABLED:'false',
        ApiRetries:'1',MaxVCPLoopNonStream:'5',MaxVCPLoopStream:'5'};
    const fd=fs.openSync(path.join(root,'server.log'),'a');
    worker=fork(path.join(server,'server.js'),[],{cwd:server,windowsHide:true,env:childEnv,stdio:['ignore',fd,fd,'ipc']});fs.closeSync(fd);
    worker.once('exit',code=>{log('core exit',code);if(!stopping)process.exitCode=1;finish();});
    worker.on('message',m=>{
        if(m.kind==='registration-ready' && m.fingerprint===fingerprint() && !exists(ready))save(ready,m.fingerprint);
        if(m.kind==='r3:status-result')log('authority',m.health?.authority);
    });
    if(pairedAdmin)worker.send({kind:'r3-admin:bootstrap',origin,seed:seed.toString('base64url')});
    closeFront=require('../host/start.cjs').proxy(layout);
    const ca=fs.readFileSync(path.join(host,'ca.pem'));
    let online=false;
    for(let i=0;i<80&&!online;i++){
        await sleep(500);
        online=await new Promise(resolve=>{
            const req=https.get(origin+'/mobile/api/connection',{ca,timeout:2000},res=>{res.resume();resolve(res.statusCode===200);});
            req.on('timeout',()=>req.destroy()).on('error',()=>resolve(false));
        });
    }
    check(online,'CORE_NOT_READY');log('Core online',origin);
    let issued=false;
    watcher=setInterval(()=>{
        if(!issued&&exists(pin)){
            if(signerBinding && !exists(publicFile))return;
            issued=true;
            try{const value=fingerprint();worker.send({kind:'enrollment',fingerprint:value,...readBinding(value)});}
            catch{log('Owner binding unavailable');}
        }
    },400);
    if(test){
        const send=async(route,input)=>{
            const r=await fetch(process.env.R11_API_URL+route,{method:'POST',headers:{authorization:'Bearer '+relay.token,'content-type':'application/json'},body:JSON.stringify(input),signal:AbortSignal.timeout(65000)});
            check(r.ok,'PROBE_HTTP_'+r.status);return r.json();
        };
        const db=new (require('node:sqlite').DatabaseSync)(path.join(host,'core/core.sqlite'),{readOnly:true});
        const administer=require('../../../apps/server/core/pairDevice').administer;
        const code=administer(core,['pair','desktop-reader']).pairingCode;
        function post(route,body,headers={}){
            return new Promise((resolve,reject)=>{
                const req=https.request(origin+route,{method:'POST',ca,headers:{origin,'content-type':'application/json',...headers}},res=>{
                    let data='';res.on('data',c=>data+=c);res.on('end',()=>{
                        if(res.statusCode>=300)return reject(Error('CORE_API_'+res.statusCode));
                        try{resolve(JSON.parse(data));}catch{reject(Error('CORE_API_JSON'));}
                    });
                });
                req.on('error',reject);req.end(JSON.stringify(body));
            });
        }
        const pair=await post('/core/api/pair',{code});
        const headers={authorization:'Bearer '+pair.token,'x-vcp-core-storage-id':db.prepare("SELECT value FROM core_metadata WHERE key='storage_id'").get().value};
        const topic=require('../../../apps/server/core/localWorkspace').localTopicKey('agent','nobao','default');
        const route='/core/api/cold3/'+topic+'/';
        try{
            const work=await post(route+'send',{text:'这是独立的 Windows 连通性测试。请只回复 R3_OK，不调用工具。',requestId:require('node:crypto').randomUUID()},headers);
            let row;
            for(let n=0;n<120;n++){
                await sleep(500);
                row=db.prepare('SELECT status,error_code,reply_message_id FROM works WHERE id=?').get(work.id);
                if(!['queued','running'].includes(row?.status))break;
            }
            check(row?.status==='completed','WORK_'+row?.status+'_'+row?.error_code);
            check(db.prepare('SELECT content FROM messages WHERE id=?').get(row.reply_message_id).content.includes('R3_OK'),'CORE_REPLY');
            log('Core paired chat and history OK');
        }finally{
            db.close();
            if(pair.deviceId)administer(core,['revoke',pair.deviceId]);
        }

        const vectors=await send('/v1/embeddings',{model:'gemini-embedding-2',input:['Windows local R3 verification'],dimensions:3072});
        check(vectors.data?.[0]?.embedding?.length===3072,'EMBEDDING_DIMENSION');log('embedding OK');
        return stop();
    }
    const settings=path.join(profile,'settings.json');
    if(!exists(settings))save(settings,JSON.stringify({userName:'Jenn',nativeWsAuthMode:'core',enableDistributedServer:false,
        enableVcpNotifications:true,enableVcpToolInjection:true,assistantEnabled:false,
        workspaces:[{id:'cold3',alias:'诺宝本机工作区',path:files,enabled:true}],activeWorkspaceId:'cold3'}));
    if(!exists(device))appEnv.VCPCHAT_CORE_PAIR_CODE=require('../../../apps/server/core/pairDevice').administer(core,['pair','desktop','--notifications','--approve-tools']).pairingCode;
    function background(){
        if(client || stopping)return;
        const id=require('node:crypto').randomUUID();
        const timeout=setTimeout(()=>{worker.off('message',receive);if(!client)stop();},3000);
        function receive(m){
            if(m?.kind!=='r3:status-result' || m.id!==id)return;
            clearTimeout(timeout);worker.off('message',receive);
            if(client || stopping)return;
            const until=m.health?.backgroundUntil;
            if(m.health?.authority!=='enrolled'||!(until>Date.now()))return stop();
            setTimeout(background,Math.min(15000,until-Date.now())).unref();
        }
        worker.on('message',receive);
        worker.send({kind:'r3:status',id});
    }
    function openDesktop(){
    fs.rmSync(path.join(profile,'.keep-core'),{force:true});
    const out=fs.openSync(path.join(root,'desktop.log'),'a');
    client=spawn(electron,[desktop,'--disable-background-networking'],{cwd:profile,env:appEnv,stdio:['ignore',out,out]});fs.closeSync(out);
    delete appEnv.VCPCHAT_CORE_PAIR_CODE;
    client.once('error',fail);
    client.once('exit',code=>{
        client=null;log('desktop exit',code);
        if(code!==0 || !exists(path.join(profile,'.keep-core')))return stop();
        background();
    });
    }
    openDesktop();
    const request=path.join(root,'activate');
    const timer=setInterval(()=>{
        if(stopping)return clearInterval(timer);
        if(exists(request)){
            fs.unlinkSync(request);
            if(!client)openDesktop();
            else fs.writeFileSync(path.join(profile,'.launcher-request'),'focus');
        }
    },500);
}
process.on('SIGINT',stop);process.on('SIGTERM',stop);
start().catch(fail);
