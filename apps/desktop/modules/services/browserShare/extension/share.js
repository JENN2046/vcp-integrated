'use strict';
// Only this extension's own popup can grant one read. No content scripts,
// cookies, storage, persistent site access or connection to a network endpoint.
let port, state='off', request, generation=0;
// Only recover a connection that received a real Core ready frame in this
// worker. No persistent opt-in and no surviving approvals after a host loss.
let attached=false, reconnectTimer, stableTimer, retries=0;
function cancelRecovery(){
    attached=false;
    clearTimeout(reconnectTimer);clearTimeout(stableTimer);retries=0;
}
const now=()=>Date.now();
function update(next){
    state=next;
    chrome.action.setBadgeText({text:request?'1':''});
    chrome.action.setBadgeBackgroundColor({color:'#087763'});
}
function emit(m){try{port?.postMessage(m);}catch{clear();}}
function clear(){
    if(request)clearTimeout(request.timer);
    request=null;
    update(state);
}
function deny(){
    const id=request?.id;
    clear();
    if(id)emit({type:'deny',id});
}
function live(r){
    return r===request && r.deadline>now() && (!r.bound || r.generation===generation);
}
async function active(r){
    const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
    return live(r)&&tab?.id===r.tab&&tab.windowId===r.window&&!tab.incognito;
}
function invalidate(){
    generation++;
    if(request?.bound)deny();
}
chrome.tabs.onActivated.addListener(invalidate);
chrome.windows.onFocusChanged.addListener(invalidate);
chrome.tabs.onRemoved.addListener(id=>{if(request?.tab===id)invalidate();});
chrome.tabs.onUpdated.addListener((id,change)=>{
    if(request?.tab===id&&(change.status==='loading'||change.url))invalidate();
});
async function validDocument(r){
    if(!r.document||!await active(r))return false;
    const [proof]=await chrome.scripting.executeScript({
        target:{tabId:r.tab,documentIds:[r.document]},func:()=>location.href
    });
    return proof?.documentId===r.document&&proof.result===r.url&&await active(r);
}
async function publish(r){
    if(!r.approved||!r.text||r.until<=now()||!await validDocument(r)||!live(r)||r.until<=now())throw Error();
    if(state==='online')emit({type:'result',id:r.id,text:r.text});
}
async function receive(m){
    if(m.type==='ready'){
        attached=true;
        clearTimeout(stableTimer);
        stableTimer=setTimeout(()=>{retries=0;},30000);
        update('online');return;
    }
    if(m.type==='offline'){update('reconnecting');return;}
    if(['blocked','unavailable','disabled'].includes(m.type)){
        cancelRecovery();clear();update(m.type==='disabled'?'off':m.type);return;
    }
    if(m.type==='request'){
        deny();
        if(typeof m.id!=='string'||!Number.isFinite(m.deadline)||m.deadline<=now())return;
        const r=request={id:m.id,work:m.work,agent:m.agent,deadline:Math.min(m.deadline,now()+45000)};
        r.timer=setTimeout(()=>{if(request===r)deny();},r.deadline-now());
        update('online');return;
    }
    const r=request;
    if(!r||m.id!==r.id){if(m.type==='resume')emit({type:'deny',id:m.id});return;}
    if(m.type==='end'){clear();return;}
    try{
        if(m.type==='read'){r.permitted=true;await publish(r);}
        if(m.type==='resume'){
            if(!live(r))throw Error();
            if(r.approved&&m.permitted){r.permitted=true;await publish(r);}
            else if(r.approved)emit({type:'approved',id:r.id});
        }
    }catch{if(request===r)deny();}
}
function connect(recovering=false){
    if(port)return;
    const p=port=chrome.runtime.connectNative('com.vcp.desktop.read');
    update(recovering?'reconnecting':'connecting');
    p.onMessage.addListener(m=>{if(port===p)void receive(m);});
    p.onDisconnect.addListener(()=>{
        void chrome.runtime.lastError;
        if(port!==p)return;
        port=null;clear();clearTimeout(stableTimer);
        if(attached&&retries<5){
            update('reconnecting');
            reconnectTimer=setTimeout(()=>connect(true),500*2**retries++);
            return;
        }
        cancelRecovery();
        if(!['blocked','unavailable','off'].includes(state))update('unreachable');
    });
}
// Runs in the isolated world only after a user gesture. The preview is exactly
// what may leave the browser. Do not include form fields, URLs or hidden DOM.
function excerpt(){
    const root=document.querySelector('main,article')||document.body;
    const walk=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    // A rendered word may span several inline elements. Inserting spaces
    // at every DOM boundary would turn a single email or code into fragments.
    let s='',n,lastBlock;
    function block(el) {
        while(el!==root&&el.parentElement&&/^(?:inline(?:-|$)|contents$)/.test(getComputedStyle(el).display))
            el=el.parentElement;
        return el;
    }
    while((n=walk.nextNode())&&s.length<6000){
        const el=n.parentElement;
        if(!el||el.isContentEditable||el.closest('script,style,template,noscript,form,textarea,select,input,button,code,pre,iframe,[hidden],[aria-hidden="true"],[contenteditable]')||
            !el.checkVisibility({opacityProperty:true,visibilityProperty:true}))continue;
        const range=document.createRange();range.selectNodeContents(n);
        if(!range.getClientRects().length)continue;
        const current=block(el);
        if(current!==lastBlock)s+=' ';
        lastBlock=current;
        s+=n.textContent.slice(0,6000);
    }
    const text=s.replace(/[\u200b-\u200f\u2060\ufeff]/g,'').replace(/\s+/g,' ').trim()
        .replace(/(?:验证码|校验码|一次性密码|verification code|otp)\s*[:：=]?\s*\d(?:[ -]?\d){3,}/gi,'[已隐藏]')
        .replace(/(?:https?:\/\/|www\.)\S+|[\w.+-]+\s*@\s*[\w.-]+\.[A-Za-z]+|(?:\+?\d[ -]?){7,}|[A-Za-z0-9_=-]{24,}/gi,'[已隐藏]')
        .replace(/(?:password|token|secret|api[_ -]?key|bearer|密码|口令|验证码|密钥)\s*[:：=]?\s*[^\s,，;；]+/gi,'[已隐藏]');
    return {text:text.slice(0,4000),url:location.href};
}
async function handle(m){
    const r=request;
    switch(m.action){
    case 'connect':if(!port){cancelRecovery();connect();}break;
    case 'disconnect':cancelRecovery();deny();port?.disconnect();port=null;update('off');break;
    case 'preview':{
        if(!r||r.id!==m.id||!live(r)||r.bound||state!=='online')break;
        const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
        if(!tab||!live(r)||tab.incognito||!/^https?:/.test(tab.url||''))throw Error();
        Object.assign(r,{bound:true,tab:tab.id,window:tab.windowId,generation,url:tab.url});
        const [result]=await chrome.scripting.executeScript({target:{tabId:r.tab,frameIds:[0]},func:excerpt});
        if(!await active(r)||result.result?.url!==r.url||!result.result.text||!result.documentId)throw Error();
        r.document=result.documentId;r.text=result.result.text;r.until=now()+30000;
        r.host=new URL(r.url).hostname;
        clearTimeout(r.timer);r.timer=setTimeout(()=>{if(request===r)deny();},Math.min(30000,r.deadline-now()));
        break;
    }
    case 'allow':
        if(!r||m.id!==r.id||r.approved||!r.text||state!=='online'||!await validDocument(r)||
            !live(r)||r.approved||state!=='online'||r.until<=now())throw Error();
        r.approved=true;emit({type:'approved',id:r.id});break;
    case 'deny':if(r&&r.id===m.id)deny();break;
    }
    return {state,id:request?.id,work:request?.work,agent:request?.agent,host:request?.host,preview:request?.text,sending:!!request?.approved};
}
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
    if(sender.id!==chrome.runtime.id||sender.url!==chrome.runtime.getURL('popup.html'))return;
    handle(m).then(reply,()=>{if(request?.id===m.id)deny();reply({state,error:true});});
    return true;
});
