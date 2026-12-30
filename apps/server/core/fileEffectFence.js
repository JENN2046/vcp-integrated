'use strict';

const { projectEffect } = require('../modules/fileOperationReceipt');

// Old rows have no effect projection. A signed grant can still identify the
// original project. A transport registration or a digest of a set of roots
// cannot prove that a changed registration admits disjoint resources.
function previous(row, progress) {
    if (row.effect_scope_json != null) return JSON.parse(row.effect_scope_json);
    const config = JSON.parse(row.frozen_config_json);
    if (row.principal.startsWith('r3:') && config.nativeWorkspace === true) {
        const policy = progress?.store.prior(row.principal.slice(3))?.background;
        if (policy?.access === 'read') return null;
        return policy?.space ? projectEffect(policy.space, policy.spaceIdentity) : {};
    }
    return Object.hasOwn(config.toolBindings || {}, row.plugin_name) ? {} : null;
}

function conflicts(a, b, unresolved) {
    if (!a.targets?.length || !b.targets?.length) return true;
    return a.targets.some(id => b.lineage.includes(id)) || b.targets.some(id => a.lineage.includes(id)) ||
        (unresolved && Object.values(b.pending || {}).some(ids => ids.some(id => a.lineage.includes(id))));
}

// A registration UUID proves desktop dispatch, not disjointness by itself.
// Only an older, stopped remote call from a different owner can be separated
// from a newly created, private local project with a verified live identity.
function predatesPrivateProject(store, row, scope, progress, work, plugin) {
    if (!work?.principal || !progress?.activity ||
        row.effect_scope_json != null || row.status !== 'unknown' || row.work_status !== 'review_required' ||
        !row.principal.startsWith('desktop:') || row.plugin_name !== plugin || !row.owner_id) return false;
    try {
        const binding=JSON.parse(row.frozen_config_json).toolBindings?.[plugin];
        if (typeof binding!=='string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(binding)) return false;
        const receipt=store.commandReceipt('internal:work-advice-v1','notice_'+row.work_id);
        const stop=JSON.parse(receipt.result_json);
        if (stop.workId!==row.work_id || stop.status!=='review_required' ||
            !Number.isSafeInteger(stop.at) || stop.at<row.created_at) return false;
        let owner,project;
        if(work.principal.startsWith('r3:activity:')){
            const {item}=progress.activity.load(work);
            owner=item.owner;
            project=item.policy.project;
            if(!item.policy.nativeOwner || !project || !item.policy.spaceIdentity || item.policy.spaceIdentity!==progress.spaceIdentity())return false;
        }else{
            // Chat already revalidates the admitted physical directory and active
            // owner's grant via ownerProject(). Never infer either from a path.
            const turn=require('../modules/requestExecutionContext');
            const client=turn.currentCoreClientKind();
            if(plugin!=='ProjectForge' || !client || !work.principal.startsWith(client+':') || !work.id || turn.currentWork()!==work.id ||
                !turn.isPrivateOwnerTurn() || turn.currentResearch())return false;
            owner=turn.currentCoreNativeAuthority()?.agentId;
            project=turn.ownerProject();
            if(!owner || owner!==progress.spaceOwner || !project)return false;
        }
        if(owner===row.owner_id || progress.activity.projectOffer(owner)!==project ||
            !require('node:util').isDeepStrictEqual(scope,projectEffect(project)))return false;
        const fs=require('node:fs');
        const st=fs.lstatSync(project);
        // Verify a local filesystem, never assume a mounted network share is private.
        return process.platform==='linux' && [0xef53,0x01021994].includes(fs.statfsSync(project).type) &&
            st.isDirectory() && st.uid===process.getuid() && !(st.mode&0o077) &&
            fs.realpathSync(project)===project && st.birthtimeMs>stop.at && st.birthtimeMs<=work.created_at;
    } catch { return false; }
}

// A human can attest one historical invocation did not touch one physical
// project. This receipt never changes the invocation or settles its Work.
function projectExclusion(storageId, row, owner, identity) {
    const evidence={storageId,owner,identity,work:row.work_id,invocation:row.invocation_id,
        plugin:row.plugin_name,principal:row.principal,created:row.created_at};
    return ['internal:project-exclusion-v1',require('../modules/approvalReceiptAuthority').digest(evidence),evidence];
}
function reviewedElsewhere(store,row,scope,progress,plugin) {
    if(plugin!=='ProjectForge' || !progress?.spaceOwner || row.effect_scope_json!=null ||
        row.work_status!=='review_required' || row.status!=='unknown' || !row.principal.startsWith('desktop:'))return false;
    try{
        const owner=progress.spaceOwner;
        const root=progress.activity.projectOffer(owner);
        if(!root || !require('node:util').isDeepStrictEqual(scope,projectEffect(root)))return false;
        return store.replay(...projectExclusion(store.storageId,row,owner,progress.spaceIdentity()))?.disjoint===true;
    }catch{return false;}
}

// Synchronous single-writer check immediately before the dispatch record.
// Neither approval nor a new topic settles another invocation.
function check(store, scope, progress, work, plugin) {
    if (!scope) return;
    for (const row of store.db.prepare(`
        SELECT i.id AS invocation_id,i.effect_scope_json,i.plugin_name,i.status,w.status AS work_status,w.frozen_config_json,w.principal,
            w.id AS work_id,w.created_at,(SELECT owner_id FROM conversations WHERE id=w.conversation_id) AS owner_id
        FROM work_invocations i JOIN works w ON w.id=i.work_id
        WHERE w.status!='review_released' AND (i.status='unknown'
            OR (i.status='dispatched' AND (i.effect_scope_json!='false'
                OR (w.status IN ('completed','review_required') AND i.effect_scope_json IS NULL)))
            OR (w.status='review_required' AND w.principal GLOB 'r3:*' AND i.status='returned'))
    `).iterate()) {
        const prior = previous(row, progress);
        // A timer can dispatch after its parent Work has completed. That
        // Work's status alone cannot settle a missing timer receipt.
        const unresolved = row.status === 'unknown' || row.work_status === 'completed';
        if (prior && conflicts(scope, prior, unresolved)) {
            if (reviewedElsewhere(store,row,scope,progress,plugin)) continue;
            if (predatesPrivateProject(store,row,scope,progress,work,plugin)) continue;
            const code = 'FILE_WRITE_REVIEW_REQUIRED';
            throw Object.assign(new Error(code + ': 原文件操作仍在执行或结果待核，本次写入未派发。请先只读核对原工作和文件，勿重复提交。'), { code });
        }
    }
}

function record(store, work, event, progress) {
    check(store, event.effectScope, progress, work, event.pluginName);
    store.db.prepare(`INSERT INTO work_invocations (id,work_id,plugin_name,record_id,status,effect_scope_json)
        VALUES(?,?,?,?,'dispatched',?)`).run(event.invocationId, work.id, event.pluginName,
        event.recordId, event.effectScope === undefined ? null : JSON.stringify(event.effectScope));
}

module.exports = { check, record, projectExclusion };
