'use strict';
const {publicSearchResource,publicText,publicHost,only}=require('../../modules/publicSearchResource');
const {buildRequest,KEYLESS_URL}=require('./KeenableSearch');

module.exports=publicSearchResource({
    file:require.resolve('./KeenableSearch'),endpoint:KEYLESS_URL,
    commands:[{command:'KeenableSearch',description:'匿名搜索公开资料。query 仅公开关键词，可选 site 为公共域名、published_after 为 YYYY-MM-DD、max_results 为条数。'}],
    eligible(args){
        if(!only(args,['query','site','published_after','max_results']) ||
            (args.command!==undefined && args.command!=='KeenableSearch') ||
            Object.values(args).some(v=>!['string','number'].includes(typeof v)))return false;
        const {body,url}=buildRequest(args,{});
        return url===KEYLESS_URL && publicText(body.query) && (!body.site || publicHost(body.site));
    }
});
