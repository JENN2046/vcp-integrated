'use strict';

const native = require('./requestExecutionContext');

// No chat history or raw operation content crosses the model boundary. The
// response can only select a read or propose a report, never settle a command.
async function choose(ctx, stage, instructions, facts, choices) {
    const {chat,config,signal,fence,workspace,id,authorize,createSink} = ctx;
    const inference = AbortSignal.any([signal,AbortSignal.timeout(4500)]);
    const sink = createSink(inference,choices);
    const workId = id + '_' + stage;
    const body = {requestId:workId,model:config.model,stream:false,temperature:0,max_tokens:28,
        messages:[{role:'system',content:'You are the original agent investigating a lost response to an approved schedule change. No writes. '+instructions},
            {role:'user',content:'Output exactly one code from '+choices.join(', ')+'.'}]};
    let attempted = false;
    try {
        await native.runCoreTurn({workId,workspace,agentAlias:config.agentAlias,signal:inference,
            fence,textOnly:true,observe() {}},()=>chat.executeTurn({
            body,signal:inference,recoveryAdvice:true,authorizeProvider:async()=>{
                if (attempted) throw Error('RECOVERY_PLAN_ALREADY_ATTEMPTED');
                attempted = true;
                await authorize();
                fence();
                return facts;
            }
        },sink));
        if (!inference.aborted && sink.committed) return sink.choice;
    } catch { /* Deterministic reads still work without inference. */ }
    fence();
    return null;
}

async function investigate(ctx) {
    const {fence,reservePlan,savePlan,read} = ctx;
    let {chosen,mayInfer} = reservePlan();
    if (mayInfer) {
        chosen = await choose(ctx,'first',
            'Select the first read-only check. RECEIPT checks which operation ran. CURRENT checks if the goal still holds.',
            {originalCommandReserved:true,outcome:'unknown'},['RECEIPT','CURRENT']);
        fence();
        savePlan(chosen);
    }
    // A receipt cannot prove the current state. The current state cannot prove
    // which operation caused it. Neither observation can replace the other.
    const order = chosen==='CURRENT' ? ['CURRENT','RECEIPT'] : ['RECEIPT','CURRENT'];
    const observations = {};
    for (const action of order) observations[action] = await read(action);
    const matched = observations.RECEIPT==='verified' && observations.CURRENT==='matches';
    const decision = mayInfer && chosen && await choose(ctx,'resolve',
        'Review two independent checks. When originalOperation is verified and presentSchedule matches, choose REPORT to deliver the verified result. For any changed, missing or unknown evidence choose TRACE to inspect the later operation. Example: unknown + matches -> TRACE. Example: verified + matches -> REPORT.',
        {originalOperation:observations.RECEIPT,presentSchedule:observations.CURRENT},['REPORT','TRACE']);
    if (!matched) {
        // Even a false REPORT cannot skip the independent conflict check.
        observations.TRACE = await read('TRACE');
        order.push('TRACE');
    }
    fence();
    return {source:decision===(matched?'REPORT':'TRACE')?'agent':'rules',order,observations};
}

module.exports = { investigate };
