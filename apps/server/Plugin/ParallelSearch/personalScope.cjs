'use strict';
const {publicSearchResource,publicText}=require('../../modules/publicSearchResource');
const {ENDPOINT,normalizeArguments}=require('./ParallelSearch');

module.exports=publicSearchResource({
    file:require.resolve('./ParallelSearch'),endpoint:ENDPOINT,
    action:'web_search',fields:['objective','search_queries'],
    eligible(args){
        const {arguments:body}=normalizeArguments(args);
        return publicText(body.objective) && body.search_queries.every(publicText);
    }
});
