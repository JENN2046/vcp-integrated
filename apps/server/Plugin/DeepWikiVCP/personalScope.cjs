'use strict';
const {publicSearchResource,sensitive}=require('../../modules/publicSearchResource');
const {MCP_ENDPOINT,parseRepo}=require('./DeepWikiVCP');

module.exports=publicSearchResource({
    file:require.resolve('./DeepWikiVCP'),endpoint:MCP_ENDPOINT,
    action:'wiki_structure',fields:['url','repo','repoName','reponame'],notes:{url:'仅公开仓库的 owner/repo 标识。'},
    eligible(args){
        const values=[args.url,args.repo,args.repoName,args.reponame].filter(v=>v!==undefined);
        const [repo]=values;
        return values.length===1 && typeof repo==='string' && !sensitive.test(repo) &&
            /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_][a-z\d_.-]{0,99}$/i.test(repo) && parseRepo(repo)===repo;
    }
});
