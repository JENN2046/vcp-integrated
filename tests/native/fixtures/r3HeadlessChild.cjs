'use strict';

// Started only by the isolated parent test, with a synthetic workspace and
// an already-enrolled session authority. No bootstrap or client secrets here.
if(!process.send || !process.env.VCP_TEST_SERVER)throw Error('isolated IPC fixture required');
require('../../integration/restrict-network.cjs').restrictNodeNetwork();
const {BOX,host}=require('./coreSingleHarness.cjs');
const {startCoreHost}=require(BOX+'/core/host');
process.once('message',async({env,url,serveTLS=false})=>{
    const {chat,pluginManager}=host({url});
    const core=startCoreHost({env,chat,pluginManager,listenHost:'127.0.0.1',serverKey:'fixture'});
    let server;
    if(serveTLS){
        const origin=new URL(env.VCP_CORE_REMOTE_ORIGIN);
        if(origin.hostname!=='127.0.0.1'||origin.protocol!=='https:')throw Error('fixture loopback required');
        const read=require('node:fs').readFileSync;
        const app=require(BOX+'/node_modules/express')();
        app.use('/core/api',core.remoteDesktopRouter);
        // Reuse only this test's ephemeral TLS endpoint. Its signer stays
        // outside the Core child and must authenticate again after restart.
        server=require('node:https').createServer({
            key:read(process.env.HOME+'/fixture-key.pem'),cert:read(process.env.HOME+'/fixture-cert.pem')
        },app);
        await new Promise(resolve=>server.listen(Number(origin.port),'127.0.0.1',resolve));
    }
    process.once('disconnect',async()=>{
        server?.closeAllConnections();
        server?.close();
        await core.close();
        pluginManager.toolApprovalManager.shutdown();
        require(BOX+'/modules/toolCallRecordStore').shutdown();
    });
    process.send('ready');
});
