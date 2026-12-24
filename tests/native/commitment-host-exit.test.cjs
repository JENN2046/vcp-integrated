'use strict';
// An observer must close the resources it owns. Core.close() alone must not
// take down shared host plugins that another conversation may still be using.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { BOX, host, coreFixture, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

async function exercise() {
    const actions = [], t = { after: fn => actions.unshift(fn) };
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    const watcher = pluginManager.toolApprovalManager.watcher;
    try {
        const f = await coreFixture(t, chat);
        const topic = await f.define({ ownerId:'nobao',topicId:'exit' });
        const desk = await f.pair('desktop',['read','execute']);
        const response = await f.request('/core/api/personal/'+topic.key+'/send',{
            headers:{authorization:'Bearer '+desk.token,'x-vcp-core-storage-id':f.core.store.storageId},
            body:{text:'合成退出测试',requestId:randomUUID()}
        });
        assert.ok(response.ok);
        const {id} = await response.json();
        await wait(()=>f.core.store.work(id)?.status==='completed','completed');
        assert.equal(provider.calls.length,1);
    } finally {
        try {
            for(const close of actions) await close();
            assert.equal(watcher.closed,false);
            await pluginManager.shutdownAllPlugins();
            assert.equal(watcher.closed,true);
        } finally {
            // Keep failing runs diagnosable without force-exiting the process.
            await pluginManager.toolApprovalManager.shutdown();
            require(BOX+'/modules/toolCallRecordStore').shutdown();
        }
    }
    process.once('beforeExit',()=>console.log('host-drained'));
}

if (process.argv[2]==='isolated-host') {
    require('../integration/restrict-network.cjs').restrictNodeNetwork();
    exercise().catch(e=>{console.error(e);process.exitCode=1;});
} else test('an isolated observation host exits naturally after Core and plugin shutdown',async()=>{
    assert.ok(process.env.VCP_TEST_SERVER);
    const proc = spawn(process.execPath,[__filename,'isolated-host'],
        {stdio:['ignore','pipe','pipe']});
    let out='';
    for (const stream of [proc.stdout,proc.stderr])stream.on('data',b=>out+=b);
    const [code,signal]=await once(proc,'close');
    assert.equal(signal,null);
    assert.equal(code,0,out);
    assert.match(out,/host-drained/);
});
