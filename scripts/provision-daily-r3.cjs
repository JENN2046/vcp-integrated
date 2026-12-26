'use strict';
// Offline, explicit operation under the Core service account, without any
// provider secrets, desktop tokens, or private signing material.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { provisionDaily, options } = require('../apps/server/modules/commitments/daily');
const { validSignedModel } = require('../packages/core-rules/signedModel.cjs');
function check(ok) { if (!ok) throw Error('DAILY_AUTHORITY_PRECONDITION'); }

function run(env, create=false) {
    const dir=env.VCP_CORE_DATA_DIR;
    check(path.isAbsolute(dir) && fs.realpathSync(dir)===dir);
    const file=path.join(dir,'core.sqlite');
    check(fs.lstatSync(file).isFile());
    const db=new DatabaseSync(file,{readOnly:true});
    try {
        const value=k=>db.prepare('SELECT value FROM core_metadata WHERE key=?').get(k)?.value;
        const workspace=value('local_workspace'), storageId=value('storage_id');
        const url=new URL(env.VCP_CORE_REMOTE_ORIGIN), pub=new URL(env.VCP_CORE_PUBLIC_ORIGIN);
        check(url.protocol==='https:' && url.origin===value('remote_origin') &&
            workspace===env.VCP_CORE_WORKSPACE && value('authority')==='local');
        const core={workspace,store:{storageId},remote:{url,origins:new Map([[pub.host,pub]])}};
        const opts=options(core,env);
        const row=db.prepare("SELECT configuration FROM core_owners WHERE owner_type='agent' AND id=? AND deleted=0").get(opts.binding.ownerId);
        check(row);
        const c=JSON.parse(row.configuration);
        check(!c.unavailable && typeof c.systemPrompt==='string' && validSignedModel(c.model) &&
            validSignedModel(env.VCP_CORE_R3_REVIEW_MODEL));
        const space=env.VCP_CORE_R3_NATIVE_SPACE;
        check(fs.realpathSync(space)===space && fs.statSync(space).isDirectory() &&
            fs.statSync(space).uid===process.getuid() && !(fs.statSync(space).mode&0o077));
        for(const {deviceId} of opts.devices.values()){
            const row=db.prepare('SELECT scopes,expires FROM mobile_sessions WHERE id=?').get(deviceId);
            check(row && row.expires>Date.now() && ['desktop','shared:'+workspace+':read','shared:'+workspace+':execute']
                .every(scope=>JSON.parse(row.scopes).includes(scope)));
        }
        const dirs=[env.VCP_CORE_R3_HOME,opts.anchorRoot];
        const parents=dirs.map(d=>path.dirname(d));
        check(parents.every(p=>fs.realpathSync(p)===p) && fs.statSync(parents[0]).dev!==fs.statSync(parents[1]).dev);
        if(create){
            for(const d of dirs)check(!fs.lstatSync(d,{throwIfNoEntry:false}));
            provisionDaily(core,env);
        }
        return {created:create,devices:opts.devices.size};
    } finally { db.close(); }
}
if(require.main===module){
    try {
        check(process.argv.length===3 && ['check','create'].includes(process.argv[2]));
        console.log(JSON.stringify(run(process.env,process.argv[2]==='create')));
    } catch { console.error('Daily R3 binding not confirmed. Preserve existing stores and check prerequisites.');process.exitCode=1; }
}
module.exports={run};
