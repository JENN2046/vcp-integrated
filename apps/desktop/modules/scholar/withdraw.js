'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {postHumanTool} = require('../utils/vcpServerRoutes');
const {put} = require('./paperStore');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function withdrawals({root,store,readSettings,post=postHumanTool}) {
    const dir = path.join(root,'withdrawals');
    fs.mkdirSync(dir,{recursive:true});
    if (!fs.lstatSync(dir).isDirectory()) throw Error('出库目录无效');
    const stage = id => path.join(dir,id);
    const job = id => path.join(dir,id+'.json');
    let running;
    async function flush() {
        const names=fs.readdirSync(dir);
        for(const id of names.filter(s=>uuid.test(s))) {
            const temp=path.join(stage(id),'withdrawal.json');
            if (!fs.lstatSync(stage(id)).isDirectory()) continue;
            if(fs.existsSync(temp)) fs.renameSync(temp,job(id));
            await fs.promises.rm(stage(id),{recursive:true,force:true});
        }
        const jobs=fs.readdirSync(dir).filter(s=>s.endsWith('.json')&&uuid.test(s.slice(0,-5)));
        const paths=new Map();
        for(const name of jobs){
            const file=path.join(dir,name); const j=JSON.parse(fs.readFileSync(file,'utf8'));
            if(!j.note && !j.unknown){fs.unlinkSync(file); continue;}
            if(!j.archiveAttempted && /^V学术论文库\/[^/\\:\r\n]+\.(?:md|txt)$/i.test(j.note)) paths.set(j.note,{file,job:j});
        }
        const urls=[...paths.keys()];
        for(let i=0;i<urls.length;i+=64){
            const batch=urls.slice(i,i+64);
            const settings=await readSettings();
            if(!settings?.humanToolUrl || !settings?.humanToolToken) throw Error('HumanTool 独立入口或凭据未配置');
            // Persist intent before the external mutation. An unread receipt
            // leaves these notes pending reconciliation instead of replay.
            for(const url of batch) {
                const {file,job}=paths.get(url);
                await put(file,JSON.stringify({...job,archiveAttempted:true}));
            }
            const response=await post(settings,'DailyNoteManager',{command:'archive',urls:batch.join('\n')},{signal:AbortSignal.timeout(30000)});
            if (!response.ok) {
                // The native listener rejects credentials and exact-action
                // grants before dispatch. Preserve every uncertain outcome.
                if (response.status === 401 || response.status === 403) {
                    for (const url of batch) {
                        const { file, job } = paths.get(url);
                        await put(file, JSON.stringify(job));
                    }
                }
                throw Error(`归档 HTTP ${response.status}`);
            }
            const data=await response.json();
            for(const item of (data.items ?? data.result?.items ?? [])) if(item.status==='success' && batch.includes(item.url)) fs.unlinkSync(paths.get(item.url).file);
        }
    }
    function retry(){running=(running || Promise.resolve()).then(flush).catch(e=>console.warn('[Scholar] 出库清理待重试:',e.message));return running;}
    function stageOne(item){
        const source=path.dirname(store.paperPath(item.id,'paper.json'));
        if(fs.existsSync(stage(item.id)) || fs.existsSync(job(item.id))) throw Error('已有同 ID 出库任务');
        fs.writeFileSync(store.paperPath(item.id,'withdrawal.json'),JSON.stringify({id:item.id,note:item.indexNotePath||null,unknown:!!item.indexPending}),{flush:true});
        fs.renameSync(source,stage(item.id));store.forget(item.id);
    }
    function pending(){return new Set(fs.readdirSync(dir).map(n=>n.replace(/\.json$/,'')).filter(n=>uuid.test(n))).size;}
    return {stageOne,retry,pending};
}
module.exports={withdrawals};