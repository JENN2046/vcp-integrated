'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setup, CHAT, until, delay} = require('./fixtures/desktopBrowser.cjs');
const src = path.join(CHAT,'modules/services/browserShare');
const {start} = require(src+'/desktop.cjs');
const frames = require(src+'/frames.cjs');
const origin = 'chrome-extension://'+'a'.repeat(32)+'/';
function config(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'bridge-')));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    fs.writeFileSync(dir+'/host.json',JSON.stringify({origin}));
    for(const file of ['host.cjs','frames.cjs'])fs.copyFileSync(src+'/'+file,dir+'/'+file);
    return dir;
}

test('lost first request, cancelled Work, lost ACK and temporary ticket outage',
    {timeout:40000,skip:process.platform==='win32'},async t=>{
    const c=await setup(t),directory=config(t);
    const fetchLocal=global.fetch;
    let host,cli,ws,drop='request',faults=0,failTicket=false;
    const messages=[],lost=[];
    const count=type=>messages.filter(m=>m.type===type).length;
    try{
        c.change('on');
        const {runtime}=await c.f.desktop('owner',c.grant);
        host=await start({directory,getAccess:()=>{
            const a=runtime.getNativeWsAccess();
            return {...a,openSocket:async(...args)=>{
                const link=ws=await a.openSocket(...args);
                const emit=link.emit.bind(link);
                link.emit=(event,...data)=>{
                    if(event==='message'&&drop&&JSON.parse(data[0]).type===drop){
                        lost.push(drop);drop=null;link.terminate();return true;
                    }
                    return emit(event,...data);
                };
                return link;
            }};
        }});
        cli=spawn(process.execPath,[directory+'/host.cjs',origin],{stdio:['pipe','pipe','ignore']});
        frames.read(cli.stdout,m=>messages.push(m),()=>assert.fail('invalid frame'));
        await until(()=>count('ready')===1,'ready');
        const first=await c.send(runtime,'lost-first');
        assert.deepEqual((await c.done(first)).calls,['error']);
        assert.equal(count('request'),0);
        assert.equal(count('ready'),2);
        const cancelled=await c.send(runtime,'cancelled');
        await until(()=>count('request')===1,'next request');
        const previous=messages.at(-1).id;
        const status=await runtime.coreSingle.control(c.topics.get('cancelled').descriptor,cancelled,'cancel');
        assert.ok(status.submitted);
        await until(()=>messages.some(m=>m.type==='end'&&m.id===previous),'cancel before consent');
        frames.write(cli.stdin,{type:'approved',id:previous});
        frames.write(cli.stdin,{type:'result',id:previous,text:'STALE_CANCELLED'});
        assert.equal((await c.done(cancelled)).reply,false);
        assert.equal(count('read'),0);
        const final=await c.send(runtime,'after-ack');
        await until(()=>count('request')===2,'new request');
        const id=messages.at(-1).id;
        frames.write(cli.stdin,{type:'approved',id});
        await until(()=>count('read')===1,'read');
        drop='end';
        global.fetch=(url,opts)=>{
            if(failTicket&&String(url).endsWith('/ws-ticket')){
                failTicket=false;faults++;
                return Promise.reject(new TypeError('synthetic outage'));
            }
            return fetchLocal(url,opts);
        };
        failTicket=true;
        frames.write(cli.stdin,{type:'result',id,text:'SHARED_FIXTURE_TEXT'});
        await until(()=>count('ready')===3,'fresh ticket after outage');
        assert.deepEqual((await c.done(final)).calls,['returned']);
        assert.ok(messages.some(m=>m.type==='end'&&m.id===id));
        assert.equal(count('request'),2);
        assert.equal(count('read'),1);
        assert.equal(count('blocked'),0);
        assert.equal(faults,1);
        assert.deepEqual(lost,['request','end']);
        assert.equal(c.provider.calls.filter(q=>JSON.stringify(q).includes('SHARED_FIXTURE_TEXT')).length,1);
        assert.doesNotMatch(JSON.stringify(c.provider.calls),/STALE_CANCELLED/);
        // A different HTTPS call may fail while the browser socket is still OPEN.
        const flaky=await c.send(runtime,'recovered');
        await until(()=>count('request')===3,'flaky connection request');
        const flakyId=messages.at(-1).id;
        frames.write(cli.stdin,{type:'approved',id:flakyId});
        await until(()=>count('read')===2,'flaky connection approval');
        global.fetch=(url,opts)=>String(url).endsWith('/session')
            ? Promise.reject(new TypeError('temporary session check outage')) : fetchLocal(url,opts);
        await assert.rejects(runtime.getSessionStatus(),{code:'NETWORK_UNAVAILABLE'});
        global.fetch=fetchLocal;
        assert.equal(ws.readyState,1);
        frames.write(cli.stdin,{type:'result',id:flakyId,text:'NOT_AUTHENTICATED_YET'});
        await until(()=>count('resume')===1||cli.exitCode!==null,'resume after unrelated outage');
        assert.equal(cli.exitCode,null);
        assert.equal(messages.at(-1).id,flakyId);
        assert.equal(messages.at(-1).permitted,true);
        assert.equal(runtime.getNativeWsAccess().authenticated,true);
        frames.write(cli.stdin,{type:'result',id:flakyId,text:'SHARED_FIXTURE_TEXT'});
        const response=await c.done(flaky);
        assert.deepEqual(response.calls,['returned']);
        assert.equal(response.observations[0].recovered,true);
        assert.doesNotMatch(JSON.stringify(c.provider.calls),/NOT_AUTHENTICATED_YET/);
        assert.equal(count('blocked'),0);
        console.log('BROWSER_FAULTS',JSON.stringify({lost,faults,reads:count('read'),blocked:count('blocked'),transientRecovered:true}));
    }finally{
        global.fetch=fetchLocal;
        if(cli&&cli.exitCode===null){
            cli.stdin.end();
            await Promise.race([once(cli,'exit'),delay(1500)]);
        }
        host?.close();ws?.terminate();await c.close();
    }
});
