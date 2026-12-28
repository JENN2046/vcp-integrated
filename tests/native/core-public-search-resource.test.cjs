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
    assert.equal(policy.describeScope(scope),null);
    assert.equal(policy.describeScope({personal:true,publicOrigins:[origin]}),null);
    assert.equal(policy.describeScope({...scope,publicOrigins:[origin+'/'] }),null);
    assert.deepEqual(policy.describeScope({...scope,publicOrigins:[origin]}).map(c=>c.command),[command]);
    assert.equal(policy.describeScope({personal:false,publicWeb:origin}),null);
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
    for(const url of ['https://github.com/nodejs/node','user:secret@example.org/repo','../repo','a/b/c','org/name?token=x'])
        assert.throws(()=>wiki.assertCoreAuthority({command:'wiki_structure',url}));
    assert.throws(()=>wiki.assertCoreAuthority({command:'wiki_structure',repo:'a/b',url:'a/b'}));
    assert.throws(()=>wiki.assertCoreAuthority({command:'wiki_ask',repo:'a/b',question:'test'}));
    assert.throws(()=>wiki.assertCoreAuthority({command:'wiki_content',repo:'a/b'}));
    const legacy=binding('AnySearch');
    assert.equal(legacy.origin,any);
    assert.deepEqual(Object.keys(legacy.environment()).sort(),['LANG','PATH']);
    assert.equal(legacy.describeScope({personal:true,publicWeb:any}).length,2);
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
