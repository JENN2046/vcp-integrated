'use strict';

const { withRecoveryCapacity } = require('./recoveryCapacity');
const {createHash}=require('node:crypto');
const {CoreTurnSink}=require('./turnSink');
const {segments,selectHighlights}=require('../modules/delegationHighlights');

const principal='internal:aa-highlights-v1';
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceKey=(work,id,archive)=>digest([work.id,work.principal,id,archive.resultHash,archive.archiveHash]);

class DelegationHighlights {
    constructor(runner) {
        this.runner=runner;
        this.pending=new Map();
    }
    // Native archive completion and the original parent interruption are
    // the only triggers. A GET, reconnect or report expansion never dispatches.
    start(id) {
        if(this.runner.draining||this.pending.has(id))return;
        const controller=new AbortController();
        const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]);
        const done=Promise.resolve().then(()=>this.inspect(id,signal))
            .catch(()=>{/* The checked report and plain preview remain available. */})
            .finally(()=>this.pending.delete(id));
        this.pending.set(id,{controller,done});
    }
    checked(id) {
        const {runner}=this;
        const {store,agentAssistant:aa}=runner;
        const work=store.work(id);
        if(runner.draining||work?.status!=='review_required'||work.group_ordinal!==null||
           !/^(desktop|mobile):/.test(work.principal)||work.pending_final_json||work.reply_message_id||
           !work.user_message_id||store.unresolved(id))return;
        if(!store.db.prepare("SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND deleted=0")
            .get(work.user_message_id,work.conversation_id))return;
        const topic=runner.resolveAcceptedTopic(work);
        const config=JSON.parse(work.frozen_config_json);
        if(topic?.ownerType!=='agent'||!config.model||config.game||config.sponsoredByWorkId)return;
        const tasks=store.db.prepare('SELECT * FROM core_aa_tasks WHERE work_id=? ORDER BY rowid').all(id);
        if(!tasks.length||tasks.length>6||tasks.some(row=>row.state!=='completed'))return;
        const reports=tasks.map(row=>{
            const archive=aa.checkedArchive(work,row);
            if(archive?.state!=='completed')throw Error('UNVERIFIED_REPORT');
            return {key:sourceKey(work,row.id,archive),lines:segments(archive.resultContent)};
        });
        if(reports.some(r=>!r.lines.length)||reports.every(r=>r.lines.length===1))return;
        return {topic,config,reports,key:digest(reports.map(r=>r.key))};
    }
    async inspect(id,signal) {
        signal.throwIfAborted();
        const source=this.checked(id);
        if(!source)return;
        const {store,chat}=this.runner;
        const {key,topic,config,reports}=source;
        const fence=()=>{
            signal.throwIfAborted();
            if(this.checked(id)?.key!==key)throw Error('DIGEST_FENCED');
        };
        let claimed=false;
        store.command(principal,'claim_'+digest(id),{key},()=>{
            fence();claimed=true;return {claimed:true};
        });
        if(!claimed)return;
        let indexes;
        const sink=new CoreTurnSink({signal,observe(){},commit:text=>{
            if(!/^[1-6](?:\s*,\s*[1-6]){0,5}$/.test(text.trim()))return false;
            const chosen=text.trim().split(',').map(x=>Number(x)-1);
            if(chosen.length!==reports.length||chosen.some((n,i)=>!reports[i].lines[n]))return false;
            indexes=chosen;
        }});
        await withRecoveryCapacity(signal,()=>selectHighlights({chat,config,signal,workspace:topic.workspace,fence,reports,workId:'digest_'+key,sink}));
        if(!indexes||!sink.committed)return;
        fence();
        store.command(principal,'selected_'+digest(id),{key},()=>({
            choices:reports.map((r,i)=>({key:r.key,index:indexes[i]}))
        }));
        this.runner.publish(topic.key,'work_state',{workId:id,status:'review_required'});
    }
    excerpt(work,id,archive) {
        if(work.status!=='review_required')return;
        const result=this.runner.store.commandReceipt(principal,'selected_'+digest(work.id));
        const item=result&&JSON.parse(result.result_json).choices.find(r=>r.key===sourceKey(work,id,archive));
        if(!item)return;
        const lines=segments(archive.resultContent);
        const chosen=lines[item.index];
        // Preserve context for a short heading rather than displaying it alone.
        if(chosen?.length<16 && lines[item.index+1])
            return (chosen+' '+lines[item.index+1]).slice(0,240);
        return chosen;
    }
    cancel(id){this.pending.get(id)?.controller.abort();}
    close(){
        for(const item of this.pending.values())item.controller.abort();
        return Promise.allSettled([...this.pending.values()].map(item=>item.done));
    }
}

module.exports={DelegationHighlights};
