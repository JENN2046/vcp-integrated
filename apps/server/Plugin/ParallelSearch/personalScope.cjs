'use strict';
const {publicSearchResource,publicText,only}=require('../../modules/publicSearchResource');
const {ENDPOINT,normalizeArguments}=require('./ParallelSearch');

module.exports=publicSearchResource({
    file:require.resolve('./ParallelSearch'),endpoint:ENDPOINT,
    commands:[{command:'web_search',description:'匿名检索公开资料。objective 为公开的搜索目标，search_queries 为公开关键词字符串数组，可用 JSON 数组。'}],
    eligible(args){
        if(args.command!=='web_search'||!only(args,['objective','search_queries']))return false;
        const {arguments:body}=normalizeArguments(args);
        return publicText(body.objective) && body.search_queries.every(publicText);
    }
});
