'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

test('formal desktop reads real Provider attempts, tool rounds and usage from the restored native trajectory', async t => {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    const fixture = await coreFixture(t, chat);
    const config = { name: 'Trajectory', model: 'synthetic', systemPrompt: 'Actual outbound system prompt.',
        streamOutput: true, executionPolicy: { enableVcpToolInjection: true } };
    const { key, route, descriptor } = await fixture.define({ config });
    const other = await fixture.define({ ownerId: 'another-owner', config });
    const sender = await fixture.pair('desktop', ['read','execute','config']);
    const desktop = await fixture.desktop('A',sender);
    const peer = await fixture.pair('desktop', ['read','execute','config']);
    const setOwner=(grant,on)=>{
        const db=fixture.core.store.db, row=fixture.core.remote.sessions.sessionForToken(grant.token);
        const scopes=JSON.parse(db.prepare("SELECT scopes FROM mobile_sessions WHERE id=?").get(row.id).scopes)
            .filter(s=>!s.startsWith('core-owner:'));
        if(on)scopes.push('core-owner:personal:42');
        db.prepare("UPDATE mobile_sessions SET scopes=? WHERE id=?").run(JSON.stringify(scopes),row.id);
    };
    const page=async(query='')=>{
        const response=await fixture.request('/core/api/personal/'+key+'/model-trajectory'+query,{headers:{Authorization:'Bearer '+peer.token}});
        assert.equal(response.status,200);
        return response.json();
    };
    const reader = await fixture.pair('desktop', ['read']);
    const phone = await fixture.mobile(['read']);
    const tool = 'CoreTrajectoryFixture';
    const image = 'https://vcp.example.invalid/pw=synthetic-image-key/images/fixture.png';
    const file = 'https://vcp.example.invalid/pw=synthetic-file-key/files/sample-output.txt';
    pluginManager.plugins.set(tool, { name: tool, pluginType: 'hybridservice', communication: { protocol: 'direct' } });
    let executions = 0;
    pluginManager.serviceModules.set(tool, { module: { async processToolCall() {
        return { content: 'Native tool result ' + (++executions) + ' ' + image, password: 'isolated-tool-result-secret' };
    } } });
    t.after(() => {
        pluginManager.serviceModules.delete(tool);
        pluginManager.plugins.delete(tool);
    });

    let releaseFinal;
    const frame = (res, delta, finishReason) => res.write('data: ' + JSON.stringify({
        model: 'synthetic', choices: [{ index: 0, delta, finish_reason: finishReason }]
    }) + '\n\n');
    const finish = (res, reason) => {
        frame(res, {}, reason);
        res.end('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":4,"total_tokens":24}}\n\ndata: [DONE]\n\n');
    };
    provider.setReply((_body, res) => {
        const number = provider.calls.length;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (number <= 2) {
            const call = id => ({ tool_calls: [{ index: 0, ...id }] });
            frame(res, call({ id: 'call_' + number, type: 'function', function: {
                name: 'vcptools', arguments: '{"tool_name":"' + tool + '","api_'
            } }));
            frame(res, call({ function: { arguments: 'key":"isolated-tool-argument-secret"}' } }));
            return finish(res, 'tool_calls');
        }
        frame(res, { reasoning_content: 'Provider reasoning. ' });
        releaseFinal = () => { frame(res, { content: 'Actual completed reply. ' + file }); finish(res, 'stop'); };
    });

    const sent = await desktop.runtime.coreSingle.send(descriptor,
        { id: 'trajectory-user', role: 'user', content: 'Inspect the real call chain.' });
    const workId = sent.serverSession.executionId;
    await wait(() => releaseFinal, 'two real native tool rounds reached the Provider again');
    setOwner(sender,true);setOwner(peer,true);
    const observed=await page();
    assert.equal(observed.records.at(-1).status,'running');
    assert.equal(observed.records.at(-1).otherDesktop,true);
    setOwner(peer,false);setOwner(sender,false);
    const live = await desktop.runtime.coreSingle.modelTrajectory(descriptor, 20);
    assert.equal(live.records.at(-1).status, 'running');
    assert.ok(live.records.at(-1).request.messages.length > 0);
    releaseFinal();
    await wait(() => fixture.core.store.work(workId)?.status === 'completed', 'formal Work completed');
    assert.equal(executions, 2);
    const replyId = 'reply_' + workId;
    const settled = await desktop.runtime.coreSingle.modelTrajectory(descriptor, 20, replyId);
    const { records } = settled;
    assert.equal(records.length, 3);
    assert.ok(records.every(row => row.requestId && row.replyMessageId === replyId && row.source.workId === workId &&
        row.source.topicKey === key && row.source.agentId === 'fixture' && row.status === 'completed' &&
        typeof row.durationMs === 'number' && row.response.usage.totalTokens === 24));
    assert.match(JSON.stringify(records[0].request.messages), /Actual outbound system prompt/);
    assert.match(JSON.stringify(records[1].request.messages), /Native tool result 1/);
    assert.match(JSON.stringify(records[2].request.messages), /Native tool result 2/);
    assert.equal(records[0].response.toolCalls[0].toolName, 'vcptools');
    assert.equal(records[2].response.reasoningText.trim(), 'Provider reasoning.');
    assert.equal(records[2].response.text, 'Actual completed reply. ' + file.replace('synthetic-file-key', '[REDACTED]'));
    assert.doesNotMatch(JSON.stringify(records), /synthetic-(?:image|file)-key/);
    assert.doesNotMatch(JSON.stringify(records), /isolated-tool-(?:argument|result)-secret/);

    assert.deepEqual((await desktop.runtime.coreSingle.modelTrajectory(other.descriptor, 20)).records, []);
    const sibling = await fixture.request('/core/api/personal/' + key + '/model-trajectory', {
        headers: { Authorization: 'Bearer ' + reader.token }
    });
    assert.equal(sibling.status, 200);
    assert.deepEqual((await sibling.json()).records, []);
    await phone.call(route + '/model-trajectory', undefined, 403);

    assert.deepEqual((await page()).records,[]);
    setOwner(peer,true);
    assert.deepEqual((await page()).records,[]);
    setOwner(sender,true);
    const shared=await page('?replyId='+replyId);
    assert.deepEqual(shared.records,records.map(r=>({...r,otherDesktop:true})));
    assert.deepEqual((await page('?replyId=unrelated')).records,[]);
    assert.deepEqual((await page('?limit=1')).records,[shared.records.at(-1)]);
    const recorder=fixture.core.trajectory;
    const list=recorder.list;
    recorder.list=async function(...args){
        const result=await list.apply(this,args);
        setOwner(sender,false);
        return result;
    };
    const revoked=await fixture.request('/core/api/personal/'+key+'/model-trajectory',{headers:{Authorization:'Bearer '+peer.token}});
    recorder.list=list;
    assert.equal(revoked.status,403);
    assert.deepEqual((await page()).records,[]);
    setOwner(sender,true);
    setOwner(peer,false);
    assert.deepEqual((await page()).records,[]);
    setOwner(peer,true);
    await desktop.close();
    await fixture.restart();
    const reopened = await fixture.desktop();
    const afterRestart = await reopened.runtime.coreSingle.modelTrajectory(descriptor, 20, replyId);
    assert.deepEqual(afterRestart.records, records);
    assert.deepEqual((await page()).records,shared.records);
});

test('background metadata is Owner-only, scoped, and private even in pending, streaming and failed calls',async t=>{
    const provider=await localProvider(t);
    const fixture=await coreFixture(t,host(provider).chat);
    const {key}=await fixture.define({});
    const peer=await fixture.pair('desktop',['read','config','execute']);
    const other=await fixture.define({ownerId:'elsewhere'});
    const db=fixture.core.store.db;
    const {id}=fixture.core.remote.sessions.sessionForToken(peer.token);
    const read=async(topic=key)=>{
        const res=await fixture.request('/core/api/personal/'+topic+'/model-trajectory',{headers:{Authorization:'Bearer '+peer.token}});
        assert.equal(res.status,200);
        return (await res.json()).records;
    };
    const trace=require('../../apps/server/modules/nativeModelTrajectory');
    const principal='r3:activity:synthetic';
    const scope=fixture.core.trajectory.scope({actor:{kind:'activity',principal},key:'private',grantTopic:key},{principal,id:'w'});
    const marker='private-canary';
    const begin=()=>trace.beginAttempt({...scope,pending:new Set(),requestId:marker},
        JSON.stringify({model:'safe',requestId:marker,messages:[{role:'system',content:marker}],tools:[marker]}));
    const attempt=begin();
    assert.deepEqual(await read(),[]);
    const scopes=db.prepare('SELECT scopes FROM mobile_sessions WHERE id=?').get(id).scopes;
    const set=db.prepare('UPDATE mobile_sessions SET scopes=? WHERE id=?');
    set.run(JSON.stringify([...JSON.parse(scopes),'core-owner:personal:42']),id);
    const response={ok:true};
    trace.acceptResponse(attempt,response);
    trace.streamChunk(response,{model:marker,choices:[{delta:{content:marker,reasoning_content:marker,
        tool_calls:[{function:{name:marker,arguments:marker}}]},finish_reason:marker}],usage:{prompt_tokens:9,completion_tokens:1,detail:marker}});
    const pending=await read();
    assert.equal(pending[0].status,'running');
    assert.ok(!JSON.stringify(pending).includes(marker));
    trace.endStream(response);
    trace.finish(begin(),marker);
    const rows=await read();
    assert.deepEqual(rows.map(r=>r.status),['completed','error']);
    assert.equal(rows[0].response.usage.totalTokens,10);
    assert.ok(!JSON.stringify(rows).includes(marker));
    assert.deepEqual(await read(other.key),[]);
    set.run(scopes,id);
    assert.deepEqual(await read(),[]);
});
