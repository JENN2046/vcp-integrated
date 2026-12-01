'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const OPS=path.resolve(__dirname,'../../scripts/ops/ncc-05');
const os=require('node:os');
const test=require('node:test');
const { BOX }=require('./fixtures/coreSingleHarness.cjs');
require(BOX+'/modules/dotenvPatch');
const parse=require(BOX+'/node_modules/dotenv').parse;
const {buildFragment,stage}=require(path.join(OPS,'restoreNativeGuidance.cjs'));
const defaults=parse(fs.readFileSync(path.join(OPS,'native-guidance.env.example')));
const native={VarHome:'合成+环境',VarUser:'Fixture User',DEFAULT_TIMEZONE:'Asia/Shanghai',
    REPORT_TIMEZONE:'Asia/Singapore',VarRendering:'原生桌面交互渲染',
    JEV_API_KEY:'SYNTHETIC_DO_NOT_COPY',VCP_Key:'SYNTHETIC_DO_NOT_COPY'};
test('restore only verified noncredential descriptions, rebind actual environment, preserve deny-all policy',()=>{
    const plan=buildFragment({native,current:{Unrelated:'keep'},defaults,parse});
    assert.equal(plan.values.VarHome,native.VarHome);
    assert.equal(plan.values.VarUser,native.VarUser);
    assert.equal(plan.values.DEFAULT_TIMEZONE,'Asia/Shanghai');
    assert.equal(plan.values.REPORT_TIMEZONE,'Asia/Singapore');
    assert.equal(plan.values.VCP_CORE_JEV_TOOL_ALLOWLIST,'');
    assert.equal(plan.values.JEV_THIRD_PARTY_EXP,'false');
    assert.doesNotMatch(plan.fragment,/SYNTHETIC_DO_NOT_COPY|JEV_API_KEY=|VCP_Key=|原生桌面交互渲染/);
    assert.deepEqual(parse(plan.fragment),plan.additions);
    assert.deepEqual(plan.report.restoredPrivateKeys,['VarHome','VarUser']);
});
test('restore rejects conflicts, unreviewed credentials, malformed private text and profile drift without copying',()=>{
    for(const [input,code] of [
        [{current:{VarHome:'Other'}},'RESTORE_CURRENT_CONFIG_CONFLICT_VarHome'],
        [{current:{JEV_API_KEY:'fixture'}},'RESTORE_JEV_CREDENTIAL_STATE_CHANGED'],
        [{native:{...native,VarHome:'{{VCPChatWorkSpace}}'}},'RESTORE_PRIVATE_DESCRIPTION_REVIEW_REQUIRED_VarHome'],
        [{native:{...native,VarUser:'secret: fixture'}},'RESTORE_PRIVATE_DESCRIPTION_REVIEW_REQUIRED_VarUser'],
        [{native:{...native,VarHome:'home;other'}},'RESTORE_PRIVATE_DESCRIPTION_REVIEW_REQUIRED_VarHome'],
        [{native:{...native,REPORT_TIMEZONE:'invalid/zone'}},'RESTORE_NATIVE_TIMEZONE_REVIEW_REQUIRED'],
        [{defaults:{...defaults,Image_Key:'fixture'}},'RESTORE_PUBLIC_PROFILE_KEY_DRIFT'],
        [{defaults:{...defaults,JEV_THIRD_PARTY_EXP:'true'}},'RESTORE_PUBLIC_ADMISSION_DRIFT']
    ])assert.throws(()=>buildFragment({native,current:{},defaults,parse,...input}),{code});
});
test('stage creates private addition-only files, checks actual native parser readback, never overwrites sources',t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'ncc-restore-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const n=path.join(root,'native.env'),c=path.join(root,'core.env'),tvs=path.join(root,'TVStxt'),tools=path.join(root,'ToolConfigs'),out=path.join(root,'stage');
    fs.writeFileSync(n,"VarHome='合成+环境'\nVarUser='Fixture User'\nDEFAULT_TIMEZONE=Asia/Shanghai\nJEV_API_KEY=SYNTHETIC_DO_NOT_COPY\n",{mode:0o600});
    fs.writeFileSync(c,'Unrelated=SYNTHETIC_CORE_VALUE\n',{mode:0o600});
    fs.mkdirSync(tvs);fs.mkdirSync(tools);
    fs.writeFileSync(path.join(tvs,'original.txt'),'keep');
    const args={nativeFile:n,currentFile:c,publicRoot:BOX,tvsRoot:tvs,toolConfigRoot:tools,output:out,parse};
    const before=[fs.readFileSync(n),fs.readFileSync(c)];
    const report=stage(args);
    assert.equal(report.status,'PASS_PRIVATE_GUIDANCE_STAGED_NOT_LIVE');
    assert(report.privateValuesReadbackEqual);
    assert.equal(fs.statSync(out).mode&0o777,0o700);
    const fragment=fs.readFileSync(path.join(out,'core-guidance.env'),'utf8');
    assert.equal(parse(fragment).VarUser,'Fixture User');
    assert.equal(fs.statSync(path.join(out,'core-guidance.env')).mode&0o777,0o600);
    assert.doesNotMatch(fragment,/SYNTHETIC_DO_NOT_COPY|SYNTHETIC_CORE_VALUE/);
    assert.doesNotMatch(JSON.stringify(report),/Fixture User|合成\+环境/);
    assert.deepEqual(fs.readFileSync(n),before[0]);
    assert.deepEqual(fs.readFileSync(c),before[1]);
    assert.deepEqual(fs.readdirSync(tvs),['original.txt']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out,'ToolConfigs/jev_third_party_policy.json'))),{mode:'selected',allowlist:[]});
    assert.throws(()=>stage(args),{code:'EEXIST'});
    fs.writeFileSync(path.join(tvs,'CoreJevStatus.txt'),'conflict');
    assert.throws(()=>stage({...args,output:path.join(root,'conflicting')}),{code:'RESTORE_TVS_CONFLICT_CoreJevStatus.txt'});
    assert(!fs.existsSync(path.join(root,'conflicting')));
});
