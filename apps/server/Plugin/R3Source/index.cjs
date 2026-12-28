'use strict';
const native=require('../../modules/requestExecutionContext');
const source=require('./public.cjs');
module.exports={
    publicHelp:source.publicHelp,
    describeScope(policy){
        const help=policy.personal && source.publicHelp();
        return help ? help.capabilities.invocationCommands.map(c=>({...c,description:help.displayName+'。'+c.description})) : null;
    },
    describeResearchScope({repository}) {
        return repository===require('../../modules/commitments/upstream').remote && {source:true};
    },
    assertCoreAuthority(args) {
        const session=native.currentResearch();
        if(!session || (session.ownerAuthority && args.path!=='M1'))return source.authorize(args);
        session.allowed('R3Source',args);
        return {session,access:'read'};
    },
    async processToolCall(args) {
        native.assertWorkCurrent();
        const session=native.currentResearch();
        if(!session || (session.ownerAuthority && args.path!=='M1')){
            const answer=await source.use(args);
            native.assertWorkCurrent();
            return {status:answer.error?'error':'success',result:JSON.stringify(answer)};
        }
        const answer=await session.use(args);
        native.assertWorkCurrent();
        return {status:'success',result:JSON.stringify(answer)};
    }
};
