#!/usr/bin/env bash
# Isolated development check, scripted responses only.
set -euo pipefail
umask 077
here=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
dev=$(cd "$here/../.." && pwd -P)
export PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$PATH"
node=$(command -v node)
test "$("$node" -p 'process.versions.node.split(".")[0]')" = 24
root="$(mktemp -d -t vcp-check.XXXXXXXX)"
trap 'rm -rf -- "$root"' EXIT
mkdir "$root"/{home,tmp,src}
cd "$dev"
git checkout-index -a --prefix="$root/src/"
for asset in apps/{desktop,server}/node_modules apps/server/Plugin/FileOperator/node_modules apps/server/Plugin/NativeSync/mobile-dist apps/server/rust-vexus-lite/vexus-lite.linux-x64-gnu.node apps/desktop/modules/services/chatDataService/bin/linux-x64 apps/desktop/VCPDistributedServer/Plugin/ProjectForge/bin/linux-x64; do
    mkdir -p "$root/src/$(dirname "$asset")"
    ln -s "$dev/$asset" "$root/src/$asset"
done
cd "$root/src"
export PATH="$(dirname "$node"):/usr/bin:/bin"

fresh="$(mktemp -d "$root/tmp/bootstrap.XXXXXXXX")"
env -i HOME="$root/home" PATH="$PATH" TMPDIR="$root/tmp" LANG=C.UTF-8 VCP_CORE_CDS_BINARY="$root/src/apps/desktop/modules/services/chatDataService/bin/linux-x64/vcp_chat_data_service" R11_ROOT="$fresh" R11_API_URL=http://127.0.0.1:18932 R11_API_KEY=synthetic timeout 100 "$node" - <<'JS' 2>&1 | grep -E "^(REG |TOOLS |OUTCOME |RESUMED |PASSED |VECTORS |✔|✖|ℹ |.*Error:|.*failed permanently|.*missing embeddings|.*Rust ingestion committed)"
const fs=require('fs'),assert=require('assert/strict'),prepare=require('./scripts/unified/host/prepare.cjs');
(async()=>{
require('./tests/integration/restrict-network.cjs').restrictNodeNetwork();
const {host,files,core}=require('./scripts/unified/host/settings.cjs');
let vectors=0;
const stub=require('node:http').createServer(async(req,res)=>{
if(req.url!=='/v1/embeddings')return res.writeHead(404).end();
let raw='';for await(const chunk of req)raw+=chunk;
const {input}=JSON.parse(raw);
const data=[].concat(input).map((str,index)=>({index,embedding:Array.from({length:3072},(_,i)=>i===(str.length%3072)?1:0)}));
vectors+=data.length;res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data}));
});
await new Promise(r=>stub.listen(0,'127.0.0.1',r));
process.env.R11_API_URL='http://127.0.0.1:'+stub.address().port;
Object.assign(process.env,{WhitelistEmbeddingModel:'gemini-embedding-2',VECTORDB_DIMENSION:'3072'});
const vault=await prepare();
Object.assign(process.env,core,{VCP_CORE_R3_NATIVE_SPACE:files,VCP_CORE_R3_NATIVE_OWNER:'nobao',VCP_LOCAL_TRUST_DIR:vault,VCP_PLUGIN_DATA_DIR:host+'/plugins',AA_NATIVE_STATE_DIR:host+'/aa',RAG_NATIVE_STATE_DIR:host+'/rag',ONERING_NATIVE_STATE_DIR:host+'/onering',KNOWLEDGEBASE_ROOT_PATH:host+'/diary',KNOWLEDGEBASE_STORE_PATH:host+'/vector',VCP_TOOL_CALL_RECORDS_CONFIG_PATH:host+'/tool-records.json',VCP_TOOL_CALL_RECORDS_DB_PATH:host+'/tool-records.sqlite',TDB_KNOWLEDGE_ENABLED:'false'});
require('./apps/server/modules/trustRuntime').bootstrapTrust(host+'/apps/server');
process.chdir('./apps/server');
const {test}=require('node:test');
const {setup}=require('./tests/native/fixtures/commitmentSession.cjs');
const {wait}=require('./tests/native/fixtures/coreSingleHarness.cjs');
const {randomUUID}=require('node:crypto');
test('loaded path',async t=>{t.after(()=>stub.close());
const {f,provider,control,a,ctx,mount}=await setup(t,true,undefined,false,true);
await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',systemPrompt:'Synthetic isolated owner.'}},()=>{});
const grant=JSON.parse(fs.readFileSync(host+'/core/native-capability-grants.json'));
fs.writeFileSync(f.directory+'/native-capability-grants.json',JSON.stringify({...grant,workspace:f.workspace}),{mode:0o600});
const pm=require('./apps/server/Plugin');
pm.setProjectBasePath(process.cwd());
const kb=require('./apps/server/KnowledgeBaseManager');await kb.initialize();pm.setVectorDBManager(kb);
await pm.loadPlugins();
for(const [name,plugin] of pm.plugins)console.log('REG',name,plugin.communication.protocol,!!pm.getServiceModule(name),!!pm.messagePreprocessors.get(name),pm.toolAvailability(plugin).issue||'ok');
const tool=(tool_name,params)=>['<<<[TOOL_REQUEST]>>>',...Object.entries({tool_name,...params}).map(([k,v])=>k+':「始」'+v+'「末」, '),'<<<[END_TOOL_REQUEST]>>>'].join('\n');
fs.writeFileSync(files+'/probe.js','module.exports="BOUND_SOURCE";');
Object.assign(ctx,{VCP_CORE_R3_NATIVE_SPACE:files,VCP_CORE_R3_NATIVE_OWNER:'nobao',VCP_CORE_R3_REVIEW_MODEL:'review'});
const answers=[tool('ProjectForge',{command:'ReadCode',path:'probe.js'}),tool('DailyNote',{command:'create',Content:'LONG_LIVED_TEST',Tag:'test'}),tool('DailyNoteManager',{command:'list',startDate:'2000-01-01',endDate:'2099-12-31'}),'{"choice":"rest","minutes":1}',tool('R3Source',{command:'Read',path:'M1'}),'今天到这里。'];
provider.setReply((body,res)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:answers.shift()||'unexpected'}}]})));
const progress=f.core.commitments.progress;
progress.space=files;
const item=()=>f.core.commitments.progress.activity.get('nobao');
await control(a,{kind:'activityGrant',expected:0,operationId:randomUUID(),nativeOwner:true,until:8640000000000000,at:Date.now()+900});
await wait(()=>item()?.outcome,'owner wake');
console.log('OUTCOME',item()?.outcome,provider.calls.length);
const names=JSON.parse(provider.calls[0].messages[0].content.split('\n').at(-1)).tools.map(t=>t.name);
console.log('TOOLS',names.join(','));
assert(!names.includes('AgentAssistant'));
assert.equal(item().outcome,'rest');
const next=item().event;
await f.restart();mount();
assert.equal(item().event.key,next.key);
await new Promise(r=>setTimeout(r,Math.max(0,next.at-Date.now()-500)));
assert.equal(provider.calls.length,4);
await wait(()=>item().outcome==='done','resumed personal activity');
assert.equal(item().event,undefined);
assert.equal(item().last.key,next.key);
assert.equal(provider.calls.length,6);
assert(JSON.stringify(provider.calls[5].messages.at(-1)).includes('LONG_LIVED_TEST'));
console.log('RESUMED same event, native RAG recall, six model requests, no re-write');
assert(JSON.stringify(provider.calls[1].messages.at(-1)).includes('BOUND_SOURCE'));
assert(JSON.stringify(provider.calls[3].messages.at(-1)).includes('LONG_LIVED_TEST'));
assert.equal(fs.readdirSync(host+'/diary/nobao').length,1);
console.log('PASSED managed discovery, project read, personal write, range read, natural finish');
console.log('VECTORS',vectors);assert(vectors>0);await pm.shutdownAllPlugins();await kb.shutdown();stub.close();
});
})().catch(e=>{console.error(e.stack);process.exit(1)});
JS
