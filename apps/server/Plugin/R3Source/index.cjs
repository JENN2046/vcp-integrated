'use strict';
const native=require('../../modules/requestExecutionContext');
const source=require('./public.cjs');
module.exports={
    publicHelp:source.publicHelp,
    describeScope(policy){
        if(!policy.personal)return null;
        // M1 is the existing owner-scoped RAG reader. It needs no public
        // repository, and cannot grant Find or arbitrary path access.
        const session=native.currentResearch();
        const memory=session?.memory && session.ownerAuthority && session.ownerAuthority===native.currentCoreNativeAuthority();
        const hint='path=M1 读取本人最新一篇日记，仅作引文。';
        const help=source.publicHelp();
        if(!help)return memory?[{command:'Read',description:hint}]:null;
        return help.capabilities.invocationCommands.map(c=>({...c,
            description:help.displayName+'。'+c.description+(memory && c.command==='Read'?hint:'')}));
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
