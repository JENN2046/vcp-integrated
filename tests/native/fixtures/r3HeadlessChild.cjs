'use strict';

// Started only by the isolated parent test, with a synthetic workspace and
// an already-enrolled session authority. No bootstrap or client secrets here.
if(!process.send || !process.env.VCP_TEST_SERVER)throw Error('isolated IPC fixture required');
require('../../integration/restrict-network.cjs').restrictNodeNetwork();
const {BOX,host}=require('./coreSingleHarness.cjs');
const {startCoreHost}=require(BOX+'/core/host');
process.once('message',({env,url})=>{
    const {chat,pluginManager}=host({url});
    const core=startCoreHost({env,chat,pluginManager,listenHost:'127.0.0.1',serverKey:'fixture'});
    process.once('disconnect',async()=>{
        await core.close();
        pluginManager.toolApprovalManager.shutdown();
        require(BOX+'/modules/toolCallRecordStore').shutdown();
    });
    process.send('ready');
});
