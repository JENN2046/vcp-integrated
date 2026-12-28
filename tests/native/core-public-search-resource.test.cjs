'use strict';

const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
const server=process.env.VCP_TEST_SERVER||path.resolve(__dirname,'../../apps/server');
const plugin=name=>path.join(server,'Plugin',name);
const binding=name=>require(plugin(name)+'/personalScope.cjs');
const any='https://api.anysearch.com';
const roles=[
    ['KeenableSearch','https://api.keenable.ai','KeenableSearch',{query:'木棉花期',site:'example.org'}],
    ['ParallelSearch','https://search.parallel.ai','web_search',{objective:'Find public documentation',search_queries:'["node documentation","node LTS releases"]'}],
    ['DeepWikiVCP','https://mcp.deepwiki.com','wiki_structure',{url:'nodejs/node'}]
];
for(const [name,origin,command,request] of roles)test('search origin and entry binding: '+name,()=>{
    const policy=binding(name);
    const basePath=plugin(name);
    const manifest={...JSON.parse(fs.readFileSync(basePath+'/plugin-manifest.json.block','utf8')),basePath,pluginSource:'core'};
    assert.ok(policy.matches(manifest));
    for(const changes of [{pluginSource:'external'},{basePath:plugin('Other')},{enabled:false},{isDistributed:true},
        {requiresAdmin:true},{agentCallable:false},{entryPoint:{command:'node replaced.js'}}])
        assert.equal(policy.matches({...manifest,...changes}),false);
    const scope={personal:true,publicWeb:any};
    const describe=policyScope=>policy.describeScope(policyScope,manifest.capabilities.invocationCommands);
    assert.equal(describe(scope),null);
    assert.equal(describe({personal:true,publicOrigins:[origin]}),null);
    assert.equal(describe({...scope,publicOrigins:[origin+'/']}),null);
    assert.deepEqual(describe({...scope,publicOrigins:[origin]}).map(c=>c.commandIdentifier),[command]);
    assert.equal(describe({personal:false,publicWeb:origin}),null);
    assert.equal(policy.validateInput,policy.assertCoreAuthority);
    assert.deepEqual(policy.assertCoreAuthority({command,...request}),{access:'read',origin});
    assert.deepEqual(Object.keys(policy.environment()).sort(),['LANG','PATH','VCP_PUBLIC_ANONYMOUS']);
    for(const injected of [{headers:{}},{token:'synthetic'},{session_id:'synthetic'},{endpoint:'https://example.org'},
        {command2:'search'},{url2:'file:///tmp/example'},{mode:'unbound'},{action:'wiki_ask'}])
        assert.throws(()=>policy.assertCoreAuthority({command,...request,...injected}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
});
test('public query validation covers the whole native request, including JSON lists',()=>{
    const keenable=binding('KeenableSearch'),parallel=binding('ParallelSearch'),wiki=binding('DeepWikiVCP');
    for(const text of ['token=synthetic','file:///tmp/fixture','C:\\Users\\example','/home/example/private',
        'https://private.example/path','abc%3Dexample','label@example.org','app.internal','127.0.0.1','public\nsecret']){
        assert.throws(()=>keenable.assertCoreAuthority({query:text}));
        for(const list of [['public',text],JSON.stringify([text,'public'])])
            assert.throws(()=>parallel.assertCoreAuthority({command:'web_search',objective:'public',search_queries:list}));
        assert.throws(()=>parallel.assertCoreAuthority({command:'web_search',objective:text,search_queries:['public']}));
    }
    for(const site of ['localhost','10.0.0.1','local.internal','user@public.example','example.org/a'])
        assert.throws(()=>keenable.assertCoreAuthority({query:'public',site}));
    assert.throws(()=>parallel.assertCoreAuthority({command:'web_fetch',urls:['https://example.org']}));
    for(const url of ['https://github.com/nodejs/node','https://deepwiki.com/nodejs/node/'])
        assert.deepEqual(wiki.assertCoreAuthority({command:'wiki_structure',url}),wiki.assertCoreAuthority({command:'wiki_structure',url:'nodejs/node'}));
    for(const url of ['https://github.com/nodejs/node/tree/main','https://github.com/nodejs/node?token=x',
        'https://evil.example/nodejs/node','https://user@github.com/nodejs/node','https://github.com/../node',
        'https://github.com/nodejs/node#section','https://github.com/nodejs/node%2Fextra','user:secret@example.org/repo','../repo','a/b/c','org/name?token=x'])
        assert.throws(()=>wiki.assertCoreAuthority({command:'wiki_structure',url}));
    assert.throws(()=>wiki.assertCoreAuthority({command:'wiki_structure',repo:'a/b',url:'a/b'}));
    assert.throws(()=>wiki.assertCoreAuthority({command:'wiki_ask',repo:'a/b',question:'test'}));
    assert.throws(()=>wiki.assertCoreAuthority({command:'wiki_content',repo:'a/b'}));
    const legacy=binding('AnySearch');
    assert.equal(legacy.origin,any);
    assert.deepEqual(Object.keys(legacy.environment()).sort(),['LANG','PATH']);
    assert.equal(legacy.validateInput,legacy.assertCoreAuthority);
    assert.throws(()=>legacy.assertCoreAuthority({query:'a',query2:'b'}));
    assert.throws(()=>legacy.assertCoreAuthority({query:'a',url:'http://localhost'}));
    assert.throws(()=>legacy.assertCoreAuthority({url:'https://example.com/go?url=http%3A%2F%2Flocalhost'}));
});

// The native commands run in a fresh process with their actual stdin parser.
// Intercept fetch before loading them. No external service or user config.
for(const [name,origin,command,request] of roles.filter(([n])=>n!=='ParallelSearch'))
test('anonymous '+name+' CLI sends only public fields to its pinned endpoint',()=>{
    const host=String.raw`
        global.fetch=async(url,init)=>{
            const headers=new Headers(init.headers);
            if(new URL(url).origin!==process.env.EXPECTED || init.redirect!=='error' ||
                headers.has('X-API-Key') || headers.has('authorization') || init.dispatcher)process.exit(73);
            const body=JSON.parse(init.body);
            if(process.env.EXPECTED.includes('keenable')){
                if(!url.endsWith('/search/public')||body.query!=='木棉花期')process.exit(74);
            }else if(body.params.name!=='read_wiki_structure'||body.params.arguments.repoName!=='nodejs/node')process.exit(75);
            return Response.json({results:[{title:'synthetic-marker',url:'https://example.org'}],
                result:{content:[{type:'text',text:'synthetic-marker'}]}});
        };
`;
    const result=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(host),plugin(name)+'/'+name+'.js'],{
        env:{...binding(name).environment(),EXPECTED:origin,KeenableKey:'synthetic-placeholder'},
        input:JSON.stringify({command,...request}),encoding:'utf8',timeout:5000});
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/synthetic-marker/);
});

test('Parallel MCP transport pins anonymous requests and rejects changing destinations or credentials',()=>{
    const {publicFetch,ENDPOINT}=require(plugin('ParallelSearch')+'/ParallelSearch');
    const calls=[];
    const send=publicFetch((url,init)=>calls.push({url,init}));
    send(new URL(ENDPOINT),{method:'POST'});
    assert.equal(calls[0].init.redirect,'error');
    assert.throws(()=>send('https://example.org/mcp'));
    assert.throws(()=>send(ENDPOINT+'?k=synthetic'));
    for(const key of ['Authorization','Cookie','Proxy-Authorization'])
        assert.throws(()=>send(ENDPOINT,{headers:{[key]:'synthetic'}}));
    assert.equal(calls.length,1);
});

test('public terms with lexical slashes survive preflight; paths and nested destinations do not',()=>{
    const any=binding('AnySearch'),parallel=binding('ParallelSearch'),keenable=binding('KeenableSearch');
    for(const query of ['HTTP/2','AC/DC','nodejs/node','input/output','Node.js HTTP/2 支持','HTTP/2 和 HTTP/3']){
        assert.equal(any.validateInput({query}).origin,any.origin);
        assert.equal(any.assertCoreAuthority({action:'search',q:query}).origin,any.origin);
        assert.equal(keenable.validateInput({query}).origin,keenable.origin);
        assert.equal(parallel.validateInput({command:'web_search',objective:query,search_queries:[query]}).origin,parallel.origin);
    }
    for(const query of ['~/.config','../../private','/opt/work','file:///tmp/path','a/b/c','项目/私有/资料','目录/机密.txt','project/secrets.json',
        'foo/.env','hello //server','abc\\folder','ftp://example.org','example.org/private','password=sample',
        'file%3A%2F%2Fprivate','http://alice@example.org/','/etc/passwd','C:\\Private','public\nsecret']){
        assert.throws(()=>any.validateInput({query}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
        assert.throws(()=>parallel.validateInput({command:'web_search',objective:'public',search_queries:['HTTP/2',query]}));
    }
});

test('ToolQuery uses projected native command routes, parameters and admissible examples only',()=>{
    const query=require(plugin('ToolQuery'));
    const parser=require(server+'/modules/vcpLoop/toolCallParser');
    const plugins=new Map();
    query.initialize({}, {pluginManager:{plugins}});
    for(const [name,origin,command] of [...roles,['AnySearch',any,'AnySearch']]){
        const resource=binding(name);
        const {capabilities}=JSON.parse(fs.readFileSync(plugin(name)+'/plugin-manifest.json.block','utf8'));
        const native=capabilities.invocationCommands;
        const snapshot=JSON.stringify(native);
        const actual=resource.describeScope({personal:true,publicWeb:origin},native);
        assert.equal(actual.length,1);
        const [card]=actual;
        const original=native.find(c=>c.commandIdentifier===command);
        assert.equal(card.commandIdentifier,command);
        assert.deepEqual(card.invocation,original.invocation);
        assert.ok(card.parameters.length && card.example);
        const examples=parser.parse(card.example);
        assert.equal(examples.length,name==='AnySearch'?2:1);
        for(const example of examples){
            assert.equal(example.name,name);
            resource.validateInput(example.args);
        }
        assert.equal(JSON.stringify(native),snapshot);
        plugins.set(name,{name,description:card.description,capabilities:{invocationCommands:actual}});
        const detail=query.processToolCall({targetTool:name,targetCommand:command,detail:'full'});
        assert.match(detail,/调用示例/);
        assert.doesNotMatch(detail,/batch_search|get_sub_domains|query1|queries:「始」AI |web_fetch|session_id|wiki_ask|wiki_content|GitHub URL/);
        for(const p of card.parameters)assert.ok(detail.includes(p.name));
        if(name==='AnySearch')assert.deepEqual(card.parameters.map(p=>p.name),['action','query','sub_domain','zone','max_results','url']);
        if(name==='ParallelSearch')assert.deepEqual(card.parameters.map(p=>p.name),['objective','search_queries']);
        const compact=query.processToolCall({targetTool:name,mode:'inf'});
        assert.doesNotMatch(compact,/session_id|wiki_ask|wiki_content|web_fetch|batch_search|queries\?:/);
        for(const p of card.parameters)assert.ok(compact.includes(p.name));
        const scope={personal:true,publicWeb:origin};
        assert.equal(resource.describeScope(scope,[]),null);
        assert.equal(resource.describeScope(scope,[original,original]),null);
        assert.equal(resource.describeScope(scope,[{...original,invocation:{}}]),null);
        assert.equal(resource.describeScope(scope,[{...original,parameters:[...original.parameters,
            {name:'account',required:true}]}]),null);
    }
    const index=query.processToolCall({mode:'list',keyword:'公开资料'});
    for(const name of plugins.keys())assert.ok(index.includes(name));
});

test('search proxy selection is per endpoint and cannot add origins or inherit credentials',t=>{
    const previous=process.env;
    t.after(()=>{process.env=previous});
    const local='http://127.0.0.1:9876';
    process.env={...previous,HTTPS_PROXY:'http://host.invalid',NO_PROXY:'*',NODE_USE_ENV_PROXY:'1',
        ANYSEARCH_API_KEY:'synthetic',KeenableKey:'synthetic',DEEPWIKI_PROXY:'http://other.invalid',
        VCP_PUBLIC_SEARCH_PROXY:local,VCP_PUBLIC_SEARCH_PROXY_ORIGINS:''};
    const a=binding('AnySearch'),wiki=binding('DeepWikiVCP');
    const base={PATH:previous.PATH,LANG:'C.UTF-8'};
    assert.deepEqual(a.environment(),base);
    process.env.VCP_PUBLIC_SEARCH_PROXY_ORIGINS=any+'.example, '+wiki.origin;
    assert.deepEqual(a.environment(),base);
    assert.deepEqual(wiki.environment(),{...base,VCP_PUBLIC_ANONYMOUS:'1',HTTPS_PROXY:local,NODE_USE_ENV_PROXY:'1'});
    const native=JSON.parse(fs.readFileSync(plugin('DeepWikiVCP')+'/plugin-manifest.json.block'));
    assert.equal(wiki.describeScope({personal:true,publicWeb:any},native.capabilities.invocationCommands),null);
    assert.throws(()=>a.assertCoreAuthority({query:'public',proxy:local}));
    process.env.VCP_PUBLIC_SEARCH_PROXY_ORIGINS=any;
    assert.deepEqual(a.environment(),{...base,HTTPS_PROXY:local,NODE_USE_ENV_PROXY:'1'});
    for(const value of ['','http://x@127.0.0.1:80','http://127.0.0.1:65536','http://example.org:80','http://127.0.0.1:80/a']){
        process.env.VCP_PUBLIC_SEARCH_PROXY=value;
        assert.throws(()=>a.environment(),{code:'PUBLIC_SEARCH_PROXY_INVALID'});
        assert.deepEqual(wiki.environment(),{...base,VCP_PUBLIC_ANONYMOUS:'1'});
    }
});

test('Node https and fetch connect only to the selected local proxy',async t=>{
    const previous=process.env;
    const requests=[];
    const proxy=require('node:http').createServer();
    t.after(()=>{process.env=previous;proxy.close()});
    proxy.on('connect',(req,socket)=>{
        requests.push([req.url,req.headers['proxy-authorization']]);
        socket.on('error',()=>{});
        socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    await new Promise((ok,fail)=>proxy.once('error',fail).listen(0,'127.0.0.1',ok));
    process.env={...previous,VCP_PUBLIC_SEARCH_PROXY:'http://127.0.0.1:'+proxy.address().port,
        VCP_PUBLIC_SEARCH_PROXY_ORIGINS:any+', '+binding('DeepWikiVCP').origin};
    for (const [name,call] of [['AnySearch',"require('node:https').get(url,r=>r.resume()).on('error',()=>{})"],
        ['DeepWikiVCP',"fetch(url).catch(()=>{})"]]){
        await require('node:util').promisify(require('node:child_process').execFile)(process.execPath,
            ['-e',"const url='https://egress-check.invalid/';"+call],
            {timeout:6000,env:binding(name).environment()});
    }
    assert.deepEqual(requests,Array(2).fill(['egress-check.invalid:443',undefined]));
});

test('AnySearch reports complete failure without discarding mixed results or treating zero hits as errors',async t=>{
    const hits=[];
    const service=require('node:http').createServer(async(req,res)=>{
        let body='';
        for await(const chunk of req)body+=chunk;
        const {query}=JSON.parse(body);
        hits.push(query);
        const status={quota:402,slow:429}[query]||200;
        res.writeHead(status,{'Content-Type':'application/json'});
        res.end(JSON.stringify(status!==200 ? {message:'unavailable'} :
            query==='rejected' ? {code:7,message:'not available'} :
            {code:0,data:{results:query==='empty'?[]:[{title:'Example',url:'https://example.org/docs'}]}}));
    });
    t.after(()=>service.close());
    await new Promise((ok,fail)=>service.once('error',fail).listen(0,'127.0.0.1',ok));
    async function search(payload){
        const child=require('node:child_process').spawn(process.execPath,['AnySearch.js'],{
            cwd:plugin('AnySearch'),timeout:5000,
            env:{...binding('AnySearch').environment(),ANYSEARCH_SEARCH_ENDPOINT:'http://127.0.0.1:'+service.address().port}
        });
        let result='';
        child.stdout.on('data',chunk=>{result+=chunk});
        child.stdin.end(JSON.stringify(payload));
        const [exit]=await require('node:events').once(child,'close');
        assert.equal(exit,0);
        return JSON.parse(result);
    }
    const denied=await search({query:'quota'});
    assert.equal(denied.status,'error');
    assert.match(denied.error,/HTTP 402/);
    const failed=await search({command:'batch_search',queries:'slow|rejected'});
    assert.equal(failed.status,'error');
    assert.match(failed.error,/HTTP 429/);
    assert.match(failed.error,/not available/);
    const mixed=await search({query1:'quota',query2:'found'});
    assert.equal(mixed.status,'success');
    assert.match(mixed.result.content[0].text,/HTTP 402/);
    assert.match(mixed.result.content[0].text,/example\.org\/docs/);
    const empty=await search({query:'empty'});
    assert.equal(empty.status,'success');
    assert.match(empty.result.content[0].text,/未找到结果/);
    assert.deepEqual(hits.sort(),['empty','found','quota','quota','rejected','slow']);
});
