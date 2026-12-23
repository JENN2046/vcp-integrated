const express = require('express');

module.exports = function(options) {
    const {
        dailyNoteRootPath,
        knowledgeRootPath,
        DEBUG_MODE,
        vectorDBManager,
    } = options;

    const router = express.Router();

    // 日记管理：文件变更交给持有 SQLite/Rust 索引的主进程协调器。
    // 使用显式依赖注入，避免通用路由自行加载 KnowledgeBaseManager，
    // 也避免独立 adminServer 意外创建第二套进程级“单例”。
    const runExternalFileMutation = (
        vectorDBManager
        && typeof vectorDBManager.runExternalFileMutation === 'function'
    )
        ? vectorDBManager.runExternalFileMutation.bind(vectorDBManager)
        : null;
    const dailyNotesRoutes = require('../dailyNotesRoutes')(dailyNoteRootPath, DEBUG_MODE, {
        resourceLabel: '日记',
        allowedExtensions: 'md,txt',
        ignoredFolders: 'VectorStore,DebugLog',
        runExternalFileMutation,
    });
    router.use('/dailynotes', dailyNotesRoutes);

    // Native Memo's create and semantic search operate on the plugin's own
    // queue and index. Never expose a renderer-selected tool or action.
    function memoAction(name, args) {
        return async (req, res) => {
            const manager=options.pluginManager;
            const plugin=manager?.getPlugin(name);
            if(!plugin || plugin.isDistributed || plugin.pluginSource==='external' || plugin.requiresAdmin)
                return res.status(503).json({error:'MEMO_PLUGIN_UNAVAILABLE'});
            const input=args(req.body||{});
            if(!input)return res.status(400).json({error:'INVALID_MEMO_INPUT'});
            try {
                const result=await manager.processToolCall(name,input,null,'admin/memo');
                if(!result || result.status==='error' || result.error)
                    return res.status(422).json({error:'MEMO_ACTION_FAILED'});
                return res.json(result);
            } catch {
                return res.status(500).json({error:'MEMO_RESULT_UNCONFIRMED'});
            }
        };
    }
    router.post('/dailynotes/create',memoAction('DailyNote',body=>{
        if(!['maid','Date','Content'].every(k=>typeof body[k]==='string'&&body[k].trim()))return null;
        const args={command:'create',maid:body.maid,Date:body.Date,Content:body.Content};
        for(const key of ['fileName','folder','Tag'])if(typeof body[key]==='string')args[key]=body[key];
        return args;
    }));
    router.post('/dailynotes/semantic-search',memoAction('LightMemo',({query})=>
        typeof query==='string'&&query.trim()?{maid:'Memo',query,k:10,tag_boost:0.6,search_all_knowledge_bases:true}:null));

    // 知识库管理：独立 knowledge 目录不属于热日记 KnowledgeBaseManager.rootPath，
    // 不注入热记忆协调器，避免错误地把冷知识文件送入日记 SQLite。
    if (knowledgeRootPath) {
        const knowledgeRoutes = require('../dailyNotesRoutes')(knowledgeRootPath, DEBUG_MODE, {
            resourceLabel: '知识库',
            allowedExtensions: 'md,txt,json,html,pdf',
            ignoredFolders: 'VectorStore,DebugLog,TDBdocs',
        });
        router.use('/knowledge', knowledgeRoutes);
    }

    return router;
};
