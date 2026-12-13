'use strict';

const { withRecoveryCapacity } = require('./recoveryCapacity');

const { createHash } = require('node:crypto');
const { failure } = require('./store');
const { CoreTurnSink } = require('./turnSink');
const { investigate } = require('../modules/recoveryInvestigation');
const actor = 'internal:authorized-investigation-v1';

// Short-lived, read-only continuation of an existing Work. The business
// owner holds the proof, the live capability and all write authority.
class AuthorizedInvestigation {
    constructor(runner) {
        this.runner = runner;
        this.active = new Map();
    }

    run({work,version,workspace,valid,probe,signal}) {
        if (this.runner.draining) throw failure('HOST_DRAINING',503);
        const key = createHash('sha256').update(JSON.stringify([
            workspace, work.principal, work.id, work.request_id, version
        ])).digest('hex');
        if (this.active.has(key)) throw failure('INVESTIGATION_ACTIVE',409);
        const controller = new AbortController();
        const timeout = AbortSignal.any([signal,controller.signal,AbortSignal.timeout(12000)]);
        const done = withRecoveryCapacity(timeout,()=>this.execute({work,key,workspace,valid,probe,signal:timeout}))
            .finally(()=>this.active.delete(key));
        this.active.set(key,{controller,done});
        return done;
    }

    async execute({work,key,workspace,valid,probe,signal}) {
        const {store,chat} = this.runner;
        const config = JSON.parse(work.frozen_config_json);
        const fence = () => {
            signal.throwIfAborted();
            if (this.runner.draining || !valid()) throw failure('INVESTIGATION_AUTHORITY_LOST',403);
        };
        const check = async action => {
            fence();
            const value = await probe(action,signal);
            fence();
            return value;
        };
        const authorize = () => check('AUTHORIZE');
        const receipt = suffix => store.commandReceipt(actor,key+suffix);
        const save = (suffix,result) => store.command(actor,key+suffix,{key,suffix},()=>result);
        await authorize();
        fence();
        // Reserve the full read budget before dispatch, even on interruption.
        // The fixed original decision version survives restarts and reconnects.
        let round = 0;
        while (round < 4 && receipt('_round_'+round)) round++;
        if (round >= 4) throw failure('INVESTIGATION_BUDGET_EXHAUSTED',409);
        save('_round_'+round,{maxReads:3,maxModelCalls:round===0?2:0});
        const createSink = (turnSignal,choices) => {
            const sink = new CoreTurnSink({signal:turnSignal,observe(){},commit:text=>{
                fence();
                if (!choices.includes(text.trim())) return false;
                sink.choice = text.trim();
            }});
            return sink;
        };
        const result = await investigate({chat,config,signal,fence,workspace,id:'check_'+key,createSink,authorize,
            reservePlan:()=>{
                const prior = receipt('_plan');
                return {chosen:prior && JSON.parse(prior.result_json).chosen,mayInfer:round===0};
            },
            savePlan:chosen=>save('_plan',{chosen}),read:check});
        await authorize();
        fence();
        return save('_result_'+round,result);
    }

    close() {
        for (const item of this.active.values()) item.controller.abort();
        return Promise.allSettled([...this.active.values()].map(item=>item.done));
    }
}
module.exports = { AuthorizedInvestigation };
