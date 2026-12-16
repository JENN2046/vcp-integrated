'use strict';
const native=require('../../modules/requestExecutionContext');
module.exports={
    describeScope(){return null;}, // A workspace grant does not include public network access.
    describeResearchScope({repository}) {
        return repository===require('../../modules/commitments/upstream').remote && {source:true};
    },
    assertCoreAuthority(args) {
        const session=native.currentResearch();
        if(!session)throw require('../../core/nativeCapabilityGrants').denied();
        session.allowed('R3Source',args);
        return {session,access:'read'};
    },
    async processToolCall(args) {
        native.assertWorkCurrent();
        const session=native.currentResearch();
        if(!session)throw Error('RESEARCH_AUTHORIZATION_REQUIRED');
        const answer=await session.use(args);
        native.assertWorkCurrent();
        return {status:'success',result:JSON.stringify(answer)};
    }
};
