'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const server = process.env.VCP_TEST_SERVER || path.resolve(__dirname,'../../apps/server');
const { reviewVersion } = require(server + '/core/workRecovery');
const { hasUnresolvedAttempt, hasUnresolvedDelegation } = require(server + '/core/aaAttemptState');
const { Acceptance } = require(server + '/modules/commitments/acceptance');

function ledger(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE works(id,principal);
        CREATE TABLE core_aa_tasks(id,work_id,invocation_id,state,revision);
        CREATE TABLE core_aa_attempts(task_id,id,state);
        CREATE TABLE work_invocations(id,work_id,record_id,error_code,effect_evidence,result_json);
        INSERT INTO works VALUES ('w','r3:a'),('other','r3:b');
        INSERT INTO core_aa_tasks VALUES ('a','w','i','failed',1),('b','other','j','completed',1);
        INSERT INTO core_aa_attempts VALUES ('a','attempt','prepared'),('b','second','dispatched');`);
    return { db, version: () => reviewVersion({db,storageId:'synthetic'},{id:'w'},[],[]) };
}
for (const [from,to] of [['prepared','not_dispatched'],['dispatched','settled']]) test('review invalidated by '+from+' -> '+to,t=>{
    const {db,version}=ledger(t);
    const change=db.prepare("UPDATE core_aa_attempts SET state=? WHERE task_id='a'");
    change.run(from);
    const v=version();
    assert.equal(version(),v);
    change.run(to);
    assert.notEqual(version(),v);
});
test('review includes new attempts but excludes sibling work',t=>{
    const {db,version}=ledger(t);
    const v=version();
    db.exec("DELETE FROM core_aa_attempts WHERE task_id='b'");
    assert.equal(version(),v);
    db.exec("INSERT INTO core_aa_attempts VALUES ('a','new','prepared')");
    assert.notEqual(version(),v);
    db.exec("DELETE FROM core_aa_attempts WHERE id='new'");
    assert.equal(version(),v);
});
for (const state of ['prepared','dispatched','unexpected','settled','not_dispatched']) test('AA acceptance and delivery agree on '+state,t=>{
    const {db}=ledger(t);
    db.prepare("UPDATE core_aa_attempts SET state=? WHERE task_id='a'").run(state);
    const pending=!['settled','not_dispatched'].includes(state);
    assert.equal(hasUnresolvedAttempt(db,'a'),pending);
    assert.equal(hasUnresolvedDelegation(db,'r3:a'),pending);
    assert.ok(hasUnresolvedDelegation(db,'r3:b'));
    let next;
    const fake={ core:{db},engine:{core:{runner:{agentAssistant:{result:()=>({state:'failed',revision:1})}}},
        save:(_,reason)=>{next=reason;}},prepare:(_,phase)=>{next=phase;} };
    assert.ok(Acceptance.prototype.awaitReports.call(fake,{progress:{pending:{}}},{id:'w'}));
    assert.equal(next,pending?'unknown':'revise');
});
