'use strict';
// Lab guest only. Use visible DOM, real text/key/mouse inputs, and the
// bundled client. No product API, storage mutations or agent responses.
const {hostname,userInfo}=require('node:os');
const assert=require('node:assert/strict');
const {setTimeout:sleep}=require('node:timers/promises');
const {once}=require('node:events');
const fs=require('node:fs');
assert.equal(hostname(),'r3-open-qa');
assert.equal(userInfo().username,'lab');
const [cmd,arg,extra]=process.argv.slice(2);
const log=data=>console.log(JSON.stringify({at:new Date().toISOString(),cmd,data}));
async function main(){
    const pages=(await (await fetch('http://127.0.0.1:19951/json/list')).json()).filter(t=>t.type==='page');
    if(cmd==='pages')return log(pages.map(t=>t.url.split('/').at(-1).split('?')[0]));
    const match=pages.filter(t=>t.url.split('?')[0].endsWith(['sign','review'].includes(cmd)?'/commitmentReview.html':'/main.html'));
    assert.equal(match.length,1);
    const ws=new WebSocket(match[0].webSocketDebuggerUrl);
    await once(ws,'open');
    let counter=0;
    async function rpc(method,params={}){
        const id=++counter;
        const response=new Promise((resolve,reject)=>{
            function recv(e){
                const value=JSON.parse(e.data);
                if(value.id!==id)return;
                ws.removeEventListener('message',recv);
                if(value.error)return reject(Error(value.error.message));
                resolve(value.result);
            }
            ws.addEventListener('message',recv);
        });
        ws.send(JSON.stringify({id,method,params}));
        return response;
    }
    const dom=async expression=>{
        const r=await rpc('Runtime.evaluate',{expression,returnByValue:true});
        if(r.exceptionDetails)throw Error(r.exceptionDetails.exception.description);
        return r.result.value;
    };
    async function click(selector){
        const pt=await dom(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)return;
            e.scrollIntoView({block:'center',behavior:'instant'});let b=e.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;
            return e.contains(document.elementFromPoint(x,y))?{x,y}:null})()`);
        assert.ok(pt,'visible target required '+selector);
        for(const type of ['mousePressed','mouseReleased'])await rpc('Input.dispatchMouseEvent',{...pt,type,button:'left',clickCount:1});
    }
    async function choose(label,value){
        const selector='select[aria-label="'+label+'"]';
        const list=await dom('Array.from(document.querySelector('+JSON.stringify(selector)+').options,x=>x.value)');
        assert.ok(list.includes(value));
        await click(selector);
        for(const key of ['Home',...list.slice(0,list.indexOf(value)).map(()=>'ArrowDown'),'Enter']){
            const code={Home:36,ArrowDown:40,Enter:13}[key];
            for(const type of ['keyDown','keyUp'])await rpc('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code});
        }
        await sleep(180);
        assert.equal(await dom('document.querySelector('+JSON.stringify(selector)+').value'),value);
    }
    try{
        if(cmd==='screen'){
            assert.match(arg,/^[a-z0-9-]+$/);
            const shot=await rpc('Page.captureScreenshot',{format:'png'});
            fs.writeFileSync(arg+'.png',Buffer.from(shot.data,'base64'),{mode:0o600});
        }else if(cmd==='state'){
            log(await dom(`(()=>{const p=document.querySelector('.agent-commitments');
                return {owner:document.querySelector('#agentList')?.innerText,ready:!document.querySelector('#messageInput')?.disabled,
                summary:p?.querySelector('summary')?.innerText,open:p?.open,actions:Array.from(p?.querySelectorAll('button')||[],e=>e.dataset.action),
                panel:p?.innerText.slice(0,1200)}})()`));
        }else if(cmd==='text'||cmd==='review')log(await dom('document.body.innerText.slice(-2300)'));
        else if(cmd==='sign'){
            const text=await dom('document.body.innerText');
            assert.ok(arg&&text.includes(arg));
            if(extra)assert.ok(text.includes(extra));
            await click('#sign');log('synthetic confirmation');
        }else if(cmd==='choose')await choose(arg,extra);
        else if(cmd==='click'){await click(arg);log(arg);}
        else if(cmd==='send'){
            assert.ok(arg && !(await dom('document.querySelector("#messageInput").value')));
            await click('#messageInput');
            await rpc('Input.insertText',{text:arg});
            await sleep(240);
            assert.equal(await dom('document.querySelector("#messageInput").value'),arg);
            await click('#sendMessageBtn');log(arg);
        }else throw Error('Unknown UI action');
    }finally{ws.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1});
