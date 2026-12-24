'use strict';

// Executed only inside ProjectForge's private mount and network namespaces.
// The only inputs are enumerated operations. All task data is synthetic.
const fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const {CoreStore}=require('../../core/store');
const {CoreAgentAssistant}=require('../../core/agentAssistant');
const {createDelegationContinuity}=require('../../Plugin/AgentAssistant/delegationContinuity');
const native=require('../requestExecutionContext');

async function measure(steps) {
    const root=fs.mkdtempSync('/tmp/aa-');
    const task='aa-delegation-1-1234abcd',report='synthetic-'+randomUUID();
    const archivePath='file/document/AgentTask/Test_'+task+'.md';
    const archive=root+'/'+archivePath;
    const identity={nativeTaskId:task,pluginName:'AgentAssistant',invocationId:'call',recordId:null,
        agentBaseName:'Test',agentName:'Test',nativeRequestId:'work',requestId:'work'};
    let store,aa,continuity,unregister,work,online=true;
    const events=[];
    function open(){
        store=new CoreStore(root+'/core.sqlite');
        continuity=createDelegationContinuity(root);
        unregister=native.registerNativeTaskProvider('AgentAssistant',{
            read:id=>continuity.read(id)||{state:'accepted'},
            readArchive:id=>continuity.read(id,{includeResult:true})
        });
        aa=new CoreAgentAssistant({store,resolveAcceptedTopic:()=>({workspace:'lab'}),
            publish:(_key,event,payload)=>{if(online&&event==='native_task')events.push(payload.state);}});
    }
    function close(){aa.close();unregister();store.db.close();}
    open();
    try{
        store.db.exec(`INSERT INTO conversations(id,workspace,owner_id) VALUES('topic','lab','test');
            INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,created_at)
             VALUES('work','topic','test','request','running',1,'{}',1);
            INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES('call','work','AgentAssistant','dispatched');`);
        work=store.work('work');
        const link=await aa.accept(work,identity);
        for(const op of steps){
            if(op==='offline'||op==='online')online=op==='online';
            else if(op==='reopen'){close();open();work=store.work('work');}
            else if(op==='hide')fs.renameSync(archive,archive+'.held');
            else if(op==='restore')fs.renameSync(archive+'.held',archive);
            else if(op==='refresh')await aa.list(work,{verify:true});
            else if(op==='finish'||op==='fail'){
                link.requests.confirmFinal();
                fs.mkdirSync(root+'/file/document/AgentTask',{recursive:true});
                fs.writeFileSync(archive,'# 委托任务归档报告: '+task+'\n\n## 最终执行结果\n\n'+report+'\n',{flag:'wx'});
                const receipt=continuity.persist(identity,{nativeStatus:op==='finish'?'Succeed':'Failed',
                    endTime:Date.now(),archivePath,report});
                aa.update(work,identity,receipt);
            }else throw Error('INVALID_STEP');
        }
        const state=aa.row(task).state;
        const [snapshot]=await aa.list(work,{verify:true});
        const message={content:'{{VCP_ASYNC_RESULT::AgentAssistant::'+task+'}}'};
        aa.expandResults('topic',[message]);
        const other={content:'{{VCP_ASYNC_RESULT::AgentAssistant::'+task+'}}'};
        aa.expandResults('different-topic',[other]);
        return {state,verified:snapshot.archive==='verified',observed:snapshot.state,events,
            visible:message.content.includes(report),otherTopic:other.content.includes(report)};
    }finally{close();}
}

(async()=>{
    const {control,variant}=JSON.parse(fs.readFileSync('/project/plan.json','utf8'));
    process.stdout.write(JSON.stringify({control:await measure(control),variant:await measure(variant)}));
})().catch(error=>{console.error(error);process.exitCode=1;});
