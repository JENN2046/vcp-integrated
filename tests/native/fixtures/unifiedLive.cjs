'use strict';
// Explicit --require in the isolated native recovery tests only. A synthetic
// model ID is replaced at the transport boundary; the original messages,
// streaming mode, provider payload and Core's final checks are unchanged.
const http = require('node:http');
const {once} = require('node:events');
const {pipeline} = require('node:stream/promises');
const {relay} = require('../../../scripts/unified/relay.cjs');
if (process.env.VCP_TEST_SERVER) process.env.R3_LIVE_TEST_ADAPTER=__filename;
module.exports = async (body,res,kind)=>{
    if(!process.env.VCP_TEST_SERVER || !['diagnosis','dialogue','autonomous','historical'].includes(kind))
        throw Error('Expected the isolated native recovery harness');
    const {server,token}=relay();
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    try {
        const req=http.request({host:'127.0.0.1',port:server.address().port,path:'/v1/chat/completions',
            agent:false,method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'}});
        const response=once(req,'response');
        req.end(JSON.stringify({...body,model:'doubao-seed-2.1-pro'}));
        const [upstream]=await response;
        res.writeHead(upstream.statusCode,{'Content-Type':upstream.headers['content-type']});
        await pipeline(upstream,res);
    } finally { server.close(); }
};
