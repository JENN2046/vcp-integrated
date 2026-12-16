'use strict';
const native=require('../../modules/requestExecutionContext');
module.exports={
    async processToolCall(args) {
        native.assertWorkCurrent();
        const session=native.currentResearch();
        if(!session)throw Error('RESEARCH_AUTHORIZATION_REQUIRED');
        const answer=await session.use(args);
        native.assertWorkCurrent();
        return {status:'success',result:JSON.stringify(answer)};
    }
};
