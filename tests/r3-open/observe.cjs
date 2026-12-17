'use strict';
// Read existing evidence only. No material, keys, model output or titles.
const {hostname,userInfo}=require('node:os');
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
assert.equal(hostname(),'r3-open-qa');
assert.equal(userInfo().username,'lab');
const base='/srv/r3data/private/product',root=base+'/state/host/';
const db=new DatabaseSync(root+'core/core.sqlite',{readOnly:true});
const r=new DatabaseSync(root+'responsibility/responsibilities.sqlite',{readOnly:true});
const short=s=>s?.slice(0,10);
const all=sql=>db.prepare(sql).all();
const one=sql=>db.prepare(sql).get();
const tasks=all(`SELECT substr(id,1,10) work,substr(conversation_id,1,17) topic,CASE
 WHEN principal GLOB 'r3:activity:*' THEN 'self' WHEN principal GLOB 'r3:assent:*' THEN 'assent'
 WHEN principal GLOB 'r3:*' THEN 'duty' ELSE 'chat' END origin,
 created_at,dispatched,status,substr(user_message_id,1,10) source,substr(reply_message_id,1,16) reply,error_code,
 json_extract(frozen_config_json,'$.phase') phase,json_extract(frozen_config_json,'$.model') model FROM works ORDER BY rowid`);
const reads=all(`SELECT substr(work_id,1,10) work,plugin_name,status,result_json IS NOT NULL retained,error_code FROM work_invocations`);
const duties=r.prepare('SELECT body FROM responsibilities').all().map(row=>{
    const d=JSON.parse(row.body),p=d.progress;
    return {id:short(d.id),owner:d.owner,state:d.state,version:d.version,until:p?.policy.until,access:p?.policy.access,
        watch:p?.policy.watch,progress:p?.state,due:p?.due,pending:!!p?.pending,error:p?.error,
        author:short(p?.last?.work),review:short(p?.delivery?.reviewId),reply:p?.last?.reply?.slice(0,16),at:p?.last?.at};
});
const activity=r.prepare('SELECT body FROM activity').all().map(row=>{
    const {id,owner,version,state,policy,event,last,outcome,pending}=JSON.parse(row.body);
    return {id:short(id),owner,version,state,until:policy.until,at:event?.at,cause:event?.cause,condition:short(event?.key),
        outcome,consumed:short(last?.key),work:short(last?.work),settled:last?.at,pending:!!pending};
});
const agreements=r.prepare('SELECT decision FROM commands').all().map(row=>{
    const d=JSON.parse(row.decision);
    return {id:short(d.id),kind:d.kind,scope:d.scope,expected:d.expected,assent:d.assent?.choice,by:short(d.assent?.work),at:d.at};
});
const messages=all("SELECT substr(id,1,16) id,role,substr(source_work_id,1,10) work,created_at,deleted FROM messages ORDER BY created_seq");
const other={};
for(const {name} of all("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%flow%' OR name LIKE '%assistant%' OR name LIKE '%timed%')"))
    other[name]=one('SELECT count(*) n FROM "'+name+'"').n;
console.log(JSON.stringify({at:new Date().toISOString(),version:fs.readFileSync(base+'/current/VERSION','utf8').trim(),
    storage:short(one("SELECT value FROM core_metadata WHERE key='storage_id'").value),tasks,reads,duties,activity,agreements,messages,other}));
db.close();r.close();
