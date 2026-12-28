'use strict';
const {publicSearchResource,sensitive}=require('../../modules/publicSearchResource');
const {MCP_ENDPOINT,parseRepo}=require('./DeepWikiVCP');

module.exports=publicSearchResource({
    file:require.resolve('./DeepWikiVCP'),endpoint:MCP_ENDPOINT,
    action:'wiki_structure',fields:['url','repo','repoName','reponame'],notes:{url:'公开仓库 owner/repo 或其 GitHub、DeepWiki HTTPS 首页。'},
    eligible(args){
        const values=[args.url,args.repo,args.repoName,args.reponame].filter(v=>v!==undefined);
        const [value]=values;
        if (values.length!==1 || typeof value!=='string' || sensitive.test(value)) return false;
        // The native client sends only the parsed owner/repo to its fixed MCP
        // endpoint. Do not allow parseRepo to discard extra paths or queries.
        const repo=parseRepo(value);
        if (!repo || sensitive.test(repo) || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_][a-z\d_.-]{0,99}$/i.test(repo)) return false;
        return value===repo || ['github.com','deepwiki.com'].some(host=>
            value==='https://'+host+'/'+repo || value==='https://'+host+'/'+repo+'/');
    }
});
