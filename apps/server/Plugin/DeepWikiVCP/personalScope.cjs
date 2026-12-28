'use strict';
const {publicSearchResource,only,sensitive}=require('../../modules/publicSearchResource');
const {MCP_ENDPOINT,parseRepo}=require('./DeepWikiVCP');

module.exports=publicSearchResource({
    file:require.resolve('./DeepWikiVCP'),endpoint:MCP_ENDPOINT,
    commands:[{command:'wiki_structure',description:'匿名读取公开仓库在 DeepWiki 的文档目录。url 只填公开的 owner/repo，不传链接或令牌。'}],
    eligible(args){
        if(args.command!=='wiki_structure'||!only(args,['url','repo','repoName','reponame']))return false;
        const values=[args.url,args.repo,args.repoName,args.reponame].filter(v=>v!==undefined);
        const [repo]=values;
        return values.length===1 && typeof repo==='string' && !sensitive.test(repo) &&
            /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_][a-z\d_.-]{0,99}$/i.test(repo) && parseRepo(repo)===repo;
    }
});
