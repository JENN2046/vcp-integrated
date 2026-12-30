'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { BOX, coreFixture, host, localProvider } = require('./fixtures/coreSingleHarness.cjs');
const { CoreStore } = require(BOX + '/core/store');
const { fileEffect, localScope, projectEffect, delegatedEffect } = require(BOX + '/modules/fileOperationReceipt');
const fence = require(BOX + '/core/fileEffectFence');
const basePath = BOX + '/Plugin/FileOperator';
const plugin = () => ({...JSON.parse(fs.readFileSync(basePath+'/plugin-manifest.json.block')),basePath});

test('ordinary approvals cannot release a mixed file operation in another topic, even across a restart',async t=>{
    const provider = await localProvider(t);
    const {chat,pluginManager:pm} = host(provider);
    const f = await coreFixture(t,chat);
    const mobile = await f.mobile();
    const a = await f.define({topicId:'first'});
    const b = await f.define({topicId:'second'});
    const root = fs.mkdtempSync(f.root+'/files-');
    const other = fs.mkdtempSync(f.root+'/other-');
    const target = root+'/note.md';

    const service = plugin();
    service.pluginSpecificEnvConfig = {ALLOWED_DIRECTORIES:root+','+other};
    pm.plugins.set(service.name,service);
    t.after(()=>pm.plugins.delete(service.name));
    let approvals=0;
    pm.setWebSocketServer({cancelVcpLogApprovalCache(){},broadcast(frame){
        if(frame.type!=='tool_approval_request') return;
        assert.equal(frame.data.toolName,service.name);
        setImmediate(()=>{
            assert.ok(pm.handleCoreDeviceApprovalResponse('personal',frame.data.requestId,true));
            approvals++;
        });
    }});
    const inv = id => f.core.store.db.prepare('SELECT * FROM work_invocations WHERE work_id=?').all(id);
    async function request(topic,args) {
        const block = ['<<<[TOOL_REQUEST]>>>','tool_name:「始」'+service.name+'「末」,',
            ...Object.entries(args).map(([k,v])=>k+':「始」'+v+'「末」,'),'<<<[END_TOOL_REQUEST]>>>'].join('\n');
        let turns=0;
        provider.setReply((body,res)=>{
            const content = !turns++ ? block : JSON.stringify(body.messages).includes('FILE_WRITE_REVIEW_REQUIRED') ? 'held' : 'done';
            res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
        });
        const {id} = await mobile.call(topic.route+'/send',{requestId:randomUUID(),text:'synthetic request'},202);
        for(let i=0;i<500;i++){
            const row=f.core.store.work(id);
            if(['completed','review_required','failed'].includes(row.status))return row;
            await new Promise(resolve=>setTimeout(resolve,20));
        }
        assert.fail('file receipt did not settle');
    }
    const old = await request(a,{command1:'AppendFile',path1:target,content1:'-once',
        command2:'ReadFile',path2:root+'/absent.md'});
    assert.equal(old.status,'review_required');
    const [prior]=inv(old.id);
    assert.equal(prior.status,'unknown');
    assert.equal(prior.error_code,'TOOL_PARTIAL');
    assert.ok(prior.effect_scope_json && !prior.effect_scope_json.includes(root));
    const identity = fingerprint(target);
    const scope = JSON.parse(prior.effect_scope_json);
    assert.ok(scope.targets.includes(identity));
    assert.equal(scope.pending, undefined);
    assert.ok(!prior.result_json.includes(identity));
    assert.ok(!JSON.stringify(provider.calls).includes(identity));
    await f.restart();
    const read=await request(b,{command:'ReadFile',path:target});
    assert.equal(inv(read.id)[0].effect_evidence,1);
    assert.match(inv(read.id)[0].result_json,/-once/);
    const moved=root+'-moved';
    fs.renameSync(root,moved);
    service.pluginSpecificEnvConfig.ALLOWED_DIRECTORIES=other+','+moved;
    const note=moved+'/renamed.md';
    fs.renameSync(moved+'/note.md',note);
    const append={command:'AppendFile',filePath:pathToFileURL(note).href,content:'-new'};
    const blocked=await request(b,append);
    assert.equal(blocked.status,'completed');
    assert.deepEqual(inv(blocked.id),[]);
    assert.match(f.core.store.db.prepare('SELECT content FROM messages WHERE id=?').get(blocked.reply_message_id).content,/held/);
    assert.equal(fs.readFileSync(note,'utf8'),'-once');
    for (const dir of [moved,other]) {
        const side=dir+'/unrelated.md';
        await request(b,{command:'WriteFile',path:side,content:'permitted'});
        assert.equal(fs.readFileSync(side,'utf8'),'permitted');
    }
    const {recovery}=(await mobile.call(a.route+'/works')).works.find(w=>w.id===old.id);
    const release=await mobile.call(a.route+'/works/'+old.id+'/release',{requestId:randomUUID(),confirmed:true,
        evidenceVersion:recovery.evidenceVersion});
    assert.equal(release.status,'review_released');
    assert.equal(fs.readFileSync(note,'utf8'),'-once');
    await request(b,append);
    assert.equal(fs.readFileSync(note,'utf8'),'-once-new');
    assert.deepEqual(inv(old.id),[prior]);
    assert.equal(approvals,6);
});

test('legacy unbound edits stay held and validated signed scopes do not block different roots',t=>{
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'effect-'));
    const project=fs.mkdtempSync(root+'/project-');
    const other=fs.mkdtempSync(root+'/other-');
    const store=new CoreStore(root+'/core.sqlite');
    const db=store.db;
    t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
    const local=localScope(plugin(),()=>({ALLOWED_DIRECTORIES:root}));
    const edit=dir=>fileEffect(local,{command:'EditFile',path:dir+'/original.md'});
    const read=fileEffect(local,{command:'ReadFile',path:project+'/original.md'});
    assert.equal(read,false);
    const grant={space:project,access:'edit'};
    assert.equal(delegatedEffect(grant,{space:project,access:'read'},null,{}),false);
    const forge=require(BOX+'/Plugin/ProjectForge/index.cjs');
    const signed={...grant,build:forge.build};
    const args={command:'Develop',operation:'check'};
    assert.equal(delegatedEffect(signed,grant,forge,args),false);
    assert.deepEqual(delegatedEffect(signed,grant,{build:forge.build},args),projectEffect(project));
    db.exec(`INSERT INTO conversations VALUES('topic','personal','owner');
        INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,created_at)
        VALUES ('old','topic','r3:signature','request','review_required',1,'{"nativeWorkspace":true}',1);
        INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES ('legacy','old','arbitrary','unknown')`);
    const prior={store:{prior:id=>id==='signature'?{background:grant}:null}};
    assert.throws(()=>fence.check(store,edit(project),prior),{code:'FILE_WRITE_REVIEW_REQUIRED'});
    fence.check(store,edit(other),prior);
    fence.check(store,read);
    assert.throws(()=>fence.check(store,edit(other)),{code:'FILE_WRITE_REVIEW_REQUIRED'});
    const mixed=fileEffect(local,{command1:'ReadFile',path1:other+'/irrelevant',command2:'MoveFile',
        sourcePath2:project+'/original.md',destinationPath2:other+'/moved.md'});
    assert.throws(()=>fence.check(store,mixed,prior),{code:'FILE_WRITE_REVIEW_REQUIRED'});
});

test('auto-created filenames, remote scopes and legacy mixed receipts keep conservative bounds',t=>{
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'file-hold-'));
    const store=new CoreStore(root+'/core.sqlite');
    const db=store.db;
    t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
    const scope=localScope(plugin(),()=>({ALLOWED_DIRECTORIES:root}));
    const append=path=>fileEffect(scope,{command:'AppendFile',path});
    const folder=fs.mkdtempSync(root+'/pending-');
    const auto=fileEffect(scope,{command:'WriteFile',filePath:folder+'/item.md'});
    const remote={state:'ready',revision:scope.revision};
    const remoteEdit=fileEffect(remote,{command:'AppendFile',filePath:root+'/sibling.md'});
    db.exec(`INSERT INTO conversations VALUES('topic','personal','owner');
        INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,created_at)
        VALUES ('old','topic','desktop:test','request','running',1,'{"toolBindings":{"registered":"prior"}}',1)`);
    fence.record(store,{id:'old'},{invocationId:'write',pluginName:'registered',recordId:null,effectScope:auto});
    store.review('old','TOOL_EXECUTION_UNCONFIRMED');
    assert.throws(()=>fence.check(store,append(folder+'/item(19).md')),{code:'FILE_WRITE_REVIEW_REQUIRED'});
    // A missing receipt cannot prove which inode was allocated. The
    // directory is held, but an independent directory remains writable.
    assert.throws(()=>fence.check(store,append(folder+'/renamed.md')),{code:'FILE_WRITE_REVIEW_REQUIRED'});
    fence.check(store,append(root+'/sibling.md'));
    assert.throws(()=>fence.check(store,remoteEdit),{code:'FILE_WRITE_REVIEW_REQUIRED'});
    fence.check(store,fileEffect(remote,{command:'ReadFile',filePath:root+'/item.md'}));
    db.exec("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES ('legacy','old','registered','unknown')");
    assert.throws(()=>fence.check(store,append(root+'/sibling.md')),{code:'FILE_WRITE_REVIEW_REQUIRED'});
});

function fingerprint(target) {
    const stat=fs.lstatSync(target,{bigint:true});
    return require(BOX+'/modules/approvalReceiptAuthority').digest(
        [String(stat.dev),String(stat.ino),String(stat.birthtimeNs)]);
}

test('stdio identifies the actual auto-renamed destination only for private partial settlement',t=>{
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'identity-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const file=root+'/item.md';
    fs.writeFileSync(file,'existing');
    const scope=localScope(plugin(),()=>({ALLOWED_DIRECTORIES:root}));
    const invoke=(core, name) => {
        const input={command1:'WriteFile',path1:name,content1:'new',objectIdentity1:'f'.repeat(64),
            command2:'ReadFile',path2:root+'/missing'};
        const output=require('node:child_process').execFileSync(process.execPath,[basePath+'/FileOperator.js'],{
            env:{...process.env,ALLOWED_DIRECTORIES:root,VCP_FILE_SCOPE:scope.revision,
                VCP_CAPTURE_FILE_IDENTITY:core?'1':'0'},
            encoding:'utf8',input:JSON.stringify(input)+'\n',timeout:15000
        });
        return JSON.parse(output);
    };
    const partial=invoke(true,file);
    assert.equal(partial.status,'error');
    const identity=fingerprint(root+'/item(1).md');
    assert.equal(partial.fileItems[0].objectIdentity,identity);
    assert.ok(!JSON.stringify(partial.result||{}).includes(identity));
    assert.equal(fs.readFileSync(file,'utf8'),'existing');
    const ordinary=invoke(false,file);
    assert.equal(ordinary.status,'error');
    assert.ok(!JSON.stringify(ordinary).includes('objectIdentity'));
    assert.ok(!JSON.stringify(ordinary).includes(fingerprint(root+'/item(2).md')));
});

for(const legacy of [false,true])test('a completed parent cannot release its timed write with no confirmed receipt, legacy='+legacy,t=>{
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'timer-hold-'));
    const store=new CoreStore(root+'/core.sqlite');
    const db=store.db;
    t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
    const scope=localScope(plugin(),()=>({ALLOWED_DIRECTORIES:root}));
    const append=path=>fileEffect(scope,{command:'AppendFile',path});
    db.exec(`INSERT INTO conversations VALUES('topic','personal','owner');
        INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,created_at)
        VALUES ('parent','topic','desktop:test','request','completed',1,'{"toolBindings":{"registered":"prior"}}',1)`);
    if(legacy){
        db.exec("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES ('timer','parent','registered','dispatched')");
    }else{
        fence.record(store,{id:'parent'},{invocationId:'timer',pluginName:'registered',recordId:null,effectScope:append(root+'/new.md')});
    }
    const receipt=store.control('topic','desktop:test',randomUUID(),'parent','release');
    assert.equal(receipt.status,'completed');
    assert.equal(db.prepare("SELECT status FROM work_invocations WHERE id='timer'").get().status,'dispatched');
    assert.throws(()=>fence.check(store,append(root+'/renamed.md')),{code:'FILE_WRITE_REVIEW_REQUIRED'});
    fence.check(store,fileEffect(scope,{command:'ReadFile',path:root+'/renamed.md'}));
});

test('a signed new private server project does not settle or inherit an older remote hold',
    {skip:process.platform!=='linux'},t=>{
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'private-effect-'));
    const project=fs.mkdtempSync(root+'/personal-');
    const store=new CoreStore(root+'/core.sqlite'),db=store.db;
    t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
    const name='ProjectForge',id='old-remote-work',notice='notice_'+id;
    const past=Math.floor(fs.statSync(project).birthtimeMs)-20000;
    const binding=JSON.stringify({toolBindings:{ProjectForge:randomUUID()}});
    db.exec("INSERT INTO conversations VALUES('prior','personal','another')");
    db.prepare("INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,created_at) VALUES (?,'prior','desktop:original','req','review_required',1,?,?)")
        .run(id,binding,past-5000);
    db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES ('legacy',?,?,'unknown')").run(id,name);
    const policy={project,nativeOwner:true,spaceIdentity:fingerprint(project)};
    const item={policy,owner:'self'},work={principal:'r3:activity:fixture',created_at:Date.now()+10};
    const progress={activity:{load:()=>({item}),projectOffer:()=>project},spaceIdentity:()=>fingerprint(project)};
    const check=()=>fence.check(store,projectEffect(project),progress,work,name);
    const held=(probe=check)=>assert.throws(probe,{code:'FILE_WRITE_REVIEW_REQUIRED'});
    held();
    const save=at=>db.prepare("INSERT OR REPLACE INTO idempotency_receipts VALUES ('internal:work-advice-v1',?,'example',?)")
        .run(notice,JSON.stringify({at,status:'review_required',workId:id}));
    save(Date.now()+1);held();
    save(past);check();
    const runtime=require(BOX+'/modules/requestExecutionContext');
    progress.spaceOwner='self';
    const chat=(changes={},clientKind='desktop',target=project,plugin=name)=>runtime.runCoreTurn({
        workId:'new',clientKind,privateOwnerTurn:true,currentOwnerInput:'fixture',ownerProject:()=>project,
        coreNativeAuthority:{agentId:'self'},...changes
    },()=>fence.check(store,projectEffect(target),progress,
        {id:'new',principal:clientKind+':paired',created_at:work.created_at},plugin));
    chat();chat({},'mobile');
    for(const changes of [{workId:'different'},{readOnlyNow:true},{privateOwnerTurn:false},{currentOwnerInput:null},
        {inlineAssistant:true},{delegation:{}},{ownerProject:()=>undefined},{ownerProject:()=>root},
        {coreNativeAuthority:{agentId:'another'}}])held(()=>chat(changes));
    held(()=>chat({},'desktop',root));held(()=>chat({},'desktop',project,'FileOperator'));
    save(Date.now()+1);held(()=>chat());save(past);
    db.exec("UPDATE conversations SET owner_id='self'");held(()=>chat());
    db.exec("UPDATE conversations SET owner_id='another'");chat();
    assert.throws(()=>fence.check(store,projectEffect(project)),{code:'FILE_WRITE_REVIEW_REQUIRED'});
    assert.throws(()=>fence.check(store,projectEffect(root),progress,work,name),{code:'FILE_WRITE_REVIEW_REQUIRED'});
    item.owner='another';held();item.owner='self';
    policy.spaceIdentity=fingerprint(root);held();policy.spaceIdentity=fingerprint(project);
    const change=cfg=>db.prepare("UPDATE works SET frozen_config_json=? WHERE id=?").run(cfg,id);
    change(JSON.stringify({toolBindings:{ProjectForge:'local'}}));held();change(binding);
    db.exec("UPDATE work_invocations SET effect_scope_json='{}'");held();
    db.exec("UPDATE work_invocations SET effect_scope_json=NULL,status='dispatched'");held();
    db.exec("UPDATE work_invocations SET status='unknown'");check();
    assert.equal(store.work(id).status,'review_required');
    assert.equal(db.prepare("SELECT status FROM work_invocations").get().status,'unknown');
});

test('owner review separates only the attested invocation and local project inode',t=>{
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'review-scope-'));
    const project=fs.mkdtempSync(root+'/project-');
    const store=new CoreStore(root+'/core.sqlite'),db=store.db;
    t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
    db.exec(`INSERT INTO conversations VALUES('a','personal','self');
        INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,created_at)
        VALUES('old','a','desktop:old','req','review_required',1,'{"toolBindings":{"peer":"older"}}',1);
        INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES('one','old','peer','unknown')`);
    const progress={spaceOwner:'self',activity:{projectOffer:()=>project},spaceIdentity:()=>fingerprint(project)};
    const probe=(p=project,name='ProjectForge')=>fence.check(store,projectEffect(p),progress,{},name);
    const held=fn=>assert.throws(fn,{code:'FILE_WRITE_REVIEW_REQUIRED'});
    held(probe);
    const row={work_id:'old',invocation_id:'one',principal:'desktop:old',plugin_name:'peer',created_at:1};
    const receipt=fence.projectExclusion(store.storageId,row,'self',progress.spaceIdentity());
    store.command(...receipt,()=>({disjoint:true}));
    probe();
    held(()=>probe(root));held(()=>probe(project,'ServerFileOperator'));
    fs.renameSync(project,project+'-old');fs.mkdirSync(project,{mode:0o700});held(probe);
    fs.rmdirSync(project);fs.renameSync(project+'-old',project);probe();
    db.exec("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES('two','old','peer','unknown')");
    held(probe);
    assert.equal(store.work('old').status,'review_required');
    assert.equal(db.prepare("SELECT count(*) n FROM work_invocations WHERE status='unknown'").get().n,2);
});
