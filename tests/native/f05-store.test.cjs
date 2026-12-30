'use strict';
const test=require('node:test'), assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {BOX}=require('./fixtures/coreSingleHarness.cjs');
test('F05 optional store defaults, field versus text redaction, auth expansion, read and cleanup',async t=>{
 assert.ok(process.env.VCP_TEST_SERVER);
 const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'record-synthetic-'));
 process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH=dir+'/synthetic.json';
 process.env.VCP_TOOL_CALL_RECORDS_DB_PATH=dir+'/synthetic.sqlite';
 const store=require(BOX+'/modules/toolCallRecordStore');
 const exec=require(BOX+'/modules/requestExecutionContext');
 store.initialize();t.after(()=>store.shutdown());
 const read=()=>store.queryRecords({detail:true}).total;
 const cfg=store.getConfig();
 t.diagnostic(JSON.stringify({enabled:cfg.enabled,retention:cfg.retentionDays,auto:cfg.autoCleanupEnabled}));
 assert.equal(cfg.enabled,false);assert.equal(cfg.retentionDays,30);
 const call={toolName:'SyntheticEcho',args:{authCode:'INVALID_FIELD_A',tool_password:'INVALID_FIELD_B',
   box:{USER_AUTH_CODE:'INVALID_FIELD_C',apiKey:'INVALID_UNLISTED_D',token:'INVALID_UNLISTED_E',password:'INVALID_UNLISTED_F'},
   command:'Read',order:'ORD-123',note:'authCode=INVALID_TEXT_G',misc:'Error: token=INVALID_TEXT_U; valid=ok',
   header:'transport: Authorization: Basic INVALID_BASIC_V\nrequest Cookie: a=INVALID_COOKIE_W; b=INVALID_COOKIE_X',
   maid:'user auth_code=INVALID_MAID_Y',pages:[{url:'data:image/png;base64,QUJD'}],
   extra:[{accessToken:'INVALID_TOKEN_K',Cookie:'INVALID_COOKIE_L',Authorization:'Bearer INVALID_AUTH_M',token_count:345,
     privateKey:'INVALID_KEY_N',nested:'{"authCode":"INVALID_JSON_O","order":127}',
     headers:'Authorization: Bearer INVALID_BEARER_P',url:'https://example.invalid/r?token=INVALID_QUERY_Q&order=4'}]}};
 assert.equal(store.beginRecord(call),null);
 store.saveConfig({enabled:true,autoCleanupEnabled:false});
 const result={adminCode:'INVALID_FIELD_H',note:'token=INVALID_RESULT_I',value:'kept',
   detail:'prefix apiKey="INVALID_QUOTE_R with spaces" ok=1',summary:'token:「始」INVALID_VCP_S「末」',
   url:'https://example.invalid/r?password=INVALID_URL_T&name=order'};
 const inputs=structuredClone({call,result});
 const finish=()=>{const h=store.beginRecord(call);
   store.finishRecord(h,{success:false,result,error:new Error('validation failed: authCode=INVALID_ERROR_J; retry=0')});
   return h.id;};
 const a=finish();
 const b=exec.runCoreTurn({workId:'synthetic'},()=>{exec.markAuthExpansion();assert.equal(exec.authExpanded(),true);return finish()});
 const db=new (require(BOX+'/node_modules/better-sqlite3'))(store.DB_PATH);t.after(()=>db.close());
 const row=id=>db.prepare('select * from tool_call_records where id=?').get(id);
 const scan=v=>JSON.stringify(v).match(/INVALID_[A-Z]+_[A-Z]/g)||[];
 const one=row(a);
 t.diagnostic(JSON.stringify({args:scan(one.call_content_json),returned:scan(one.return_content_json),error:scan(one.error_text),expanded:scan(row(b))}));
 assert.deepEqual(scan(one),[]);
 assert.deepEqual({call,result},inputs);
 const saved=JSON.parse(one.call_content_json).arguments,returned=JSON.parse(one.return_content_json);
 assert.equal(saved.command,'Read');assert.equal(saved.order,'ORD-123');
 assert.equal(saved.extra[0].token_count,345);
 assert.equal(JSON.parse(saved.extra[0].nested).order,127);
 assert.ok(saved.extra[0].url.endsWith('&order=4'));
 assert.equal(returned.value,'kept');assert.ok(returned.detail.endsWith(' ok=1'));
 assert.ok(returned.url.endsWith('&name=order'));
 assert.match(one.error_text,/^validation failed: .*retry=0$/);
 assert.equal(saved.pages[0].url,'data:image/png;base64,QUJD');
 assert.ok(saved.misc.endsWith('valid=ok'));
 assert.ok(one.caller_signature.startsWith('user '));
 assert.deepEqual(scan(store.getRecordById(a)),[]);
 assert.deepEqual(scan(store.queryRecords({detail:true})),[]);
 assert.deepEqual(scan(row(b)),[]);assert.equal(row(b).error_text,'[REDACTED]');
 store.saveConfig({enabled:false});
 assert.equal(store.beginRecord(call),null);assert.equal(read(),2);
 t.diagnostic(JSON.stringify({disabledRows:read(),disabledDetail:scan(store.getRecordById(a)),receiptWhileDisabled:store.readToolReceipt(a,call.toolName)}));
 db.prepare('update tool_call_records set started_at_ms=? where id=?').run(Date.now()-31*86400000,a);
 assert.equal((await store.cleanupExpired()).deleted,1);
 assert.equal(store.getRecordById(a),null);assert.equal(read(),1);
 assert.equal((await store.clearAll()).deleted,1);assert.equal(read(),0);
 t.diagnostic('synthetic maintenance: 31-day record expired, other record retained until clearAll, final count 0');
});
