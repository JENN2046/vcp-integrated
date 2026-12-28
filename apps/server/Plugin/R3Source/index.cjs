'use strict';
const native=require('../../modules/requestExecutionContext');
const source=require('./public.cjs');
module.exports={
    publicHelp:source.publicHelp,
    describeScope(){return null;}, // A workspace grant does not include public network access.
    describeResearchScope({repository}) {
        return repository===require('../../modules/commitments/upstream').remote && {source:true};
    },
    assertCoreAuthority(args) {
        const session=native.currentResearch();
        if(!session)return source.authorize(args);
        session.allowed('R3Source',args);
        return {session,access:'read'};
    },
    async processToolCall(args) {
        native.assertWorkCurrent();
        const session=native.currentResearch();
        if(!session){
            const answer=await source.use(args);
            native.assertWorkCurrent();
            return {status:answer.error?'error':'success',result:JSON.stringify(answer)};
        }
        const answer=await session.use(args);
        native.assertWorkCurrent();
        return {status:'success',result:JSON.stringify(answer)};
    }
};
