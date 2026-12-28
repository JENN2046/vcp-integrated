'use strict';
const {publicSearchResource,publicText,publicHost}=require('../../modules/publicSearchResource');
const {buildRequest,KEYLESS_URL}=require('./KeenableSearch');

module.exports=publicSearchResource({
    file:require.resolve('./KeenableSearch'),endpoint:KEYLESS_URL,
    fields:['query','site','published_after','max_results'],notes:{site:'仅公开域名。'},
    eligible(args){
        if((args.command!==undefined && args.command!=='KeenableSearch') ||
            Object.values(args).some(v=>!['string','number'].includes(typeof v)))return false;
        const {body,url}=buildRequest(args,{});
        return url===KEYLESS_URL && publicText(body.query) && (!body.site || publicHost(body.site));
    }
});
