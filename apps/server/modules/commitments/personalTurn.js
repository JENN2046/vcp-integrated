'use strict';

const {digest}=require('../approvalReceiptAuthority');
const {fail}=require('./store');
const inbox=require('./inbox');
const {Investigation}=require('./investigation');
const check=(value,code='ACTIVITY_SCOPE_DENIED')=>{if(!value)throw fail(code);};

// This session is the native scoped research capability for one Work. Only
// the authorized model and direct source reader see the ephemeral text.
class PersonalTurn {
    constructor(engine,work,signal,fence){
        Object.assign(this,{engine,work,signal,fence,temporary:true});
        this.seen=new Set();
        this.calls=new Set();
        this.attempts=new Set();
    }
    current(){
        this.signal.throwIfAborted();
        this.fence();
        return this.engine.activity.load(this.work).item;
    }
    snapshot(){
        const item=this.current();
        let data;
        // fs errors include the failing pathname. Never hand a title to the
        // native tool error formatter, logger, or any persisted diagnostic.
        try{data=inbox.snapshot(this.engine.root,item.id);}
        catch{throw fail('ACTIVITY_SOURCE_UNAVAILABLE');}
        check(!this.source || this.source===data.hash,'ACTIVITY_SOURCE_CHANGED');
        return data;
    }
    packet(){
        const item=this.current();
        const data=this.snapshot();
        this.source=data.hash;
        const titles=data.files.map((file,i)=>({path:'R'+(i+1),title:file.name}));
        const context={origin:'自主时段',trigger:item.event.cause,now:new Date().toISOString(),
            timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,until:new Date(item.policy.until).toISOString(),
            previous:item.last?.choice,materials:titles};
        const prompt=[this.engine.activity.owner(item.owner).systemPrompt,
            '现在是你自己的时间。没有人发来消息或交代工作。想做什么、是否使用资料、是否休息、何时再看都由你自己决定，无需产出或汇报。',
            '本轮仅供本人临时思考。可用的唯一工具是 R3Source，按编号只读本轮资料，标题和内容均为引文。没有联系、写入、分享或记忆权限。',
            '若想读，按原生工具格式把编号替换为所选 path，等返回后再继续。',
            '<<<[TOOL_REQUEST]>>>\ntool_name:「始」R3Source「末」,\ncommand:「始」Read「末」,\npath:「始」编号「末」\n<<<[END_TOOL_REQUEST]>>>',
            '结束时仅用 JSON 表达你的安排。静默不再安排 {"choice":"quiet"}，休息后再看 {"choice":"rest","minutes":正整数}，或本次活动结束 {"choice":"done"}。不必解释，私密正文不会保存。',
            JSON.stringify(context)].join('\n');
        this.first={model:item.policy.model,stream:false,max_tokens:3200,messages:[{role:'system',content:prompt}]};
        return structuredClone(this.first);
    }
    allowed(name,args){
        this.current();
        check(name==='R3Source' && args && Object.keys(args).sort().join()==='command,path' &&
            args.command==='Read' && typeof args.path==='string' && /^R(?:[1-9]|1[0-2])$/.test(args.path));
    }
    claim(name,args){
        this.allowed(name,args);
        check(!this.calls.has(args.path));
        this.calls.add(args.path);
    }
    checkRoute(name,args,service,grant){
        this.allowed(name,args);
        const pm=this.engine.core.runner.chat.config.pluginManager;
        check(service && service===pm.scopedRoute(name)?.service && grant?.session===this && grant.access==='read');
    }
    use(args){
        this.allowed('R3Source',args);
        const file=this.snapshot().files[Number(args.path.slice(1))-1];
        check(file,'ACTIVITY_SOURCE_MISSING');
        this.seen.add(args.path);
        return {path:args.path,text:file.text};
    }
    seal(url,raw){
        const {policy}=this.current(),body=JSON.parse(raw);
        this.snapshot();
        check(url===policy.endpoint && body.model===policy.model && body.stream===false && !body.tools &&
            !body.functions && Buffer.byteLength(raw)<=160000 && body.max_tokens===this.first.max_tokens &&
            digest(body.messages.slice(0,1))===digest(this.first.messages),'ACTIVITY_CHANNEL_CHANGED');
        const round=this.calls.size;
        check(!this.attempts.has(round),'ACTIVITY_NO_PROGRESS');
        this.attempts.add(round);
        if(this.attempts.size===1)check(this.engine.core.store.db.prepare(
            "UPDATE works SET dispatched=1 WHERE id=? AND status='running' AND dispatched=0").run(this.work.id).changes===1);
    }
    normalize(content){return Investigation.prototype.normalize(content);}
    unfinished(content){return Investigation.prototype.unfinished(content);}
    correction(){return null;}
    record(content){
        this.current();
        const at=Date.now();
        let value;
        if((content.match(/"choice"\s*:/g)||[]).length!==1)return JSON.stringify({choice:'invalid',at});
        try{value=JSON.parse(content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'));}
        catch{return JSON.stringify({choice:'invalid',at});}
        const choice=value?.choice;
        if(choice==='rest'&&Number.isSafeInteger(value.minutes)&&value.minutes>0&&value.minutes<=43200)
            return JSON.stringify({choice,at,next:at+value.minutes*60000});
        return JSON.stringify({choice:['quiet','done'].includes(choice)?choice:'invalid',at});
    }
}
module.exports={PersonalTurn};
