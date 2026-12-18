'use strict';

const {digest}=require('../approvalReceiptAuthority');
const {native}=require('./nativeWork');
const {fail}=require('./store');

const requireMatch=value=>{ if(!value)throw fail('R3_DELIVERY_UNCONFIRMED'); };
const operation=(grant,hash)=>'deliver_'+digest([grant,hash]);

// This reference belongs to the original intent, not the control revision.
// No draft, tool result, judgment text or old authority is copied into it.
function reference(engine,item,output,verdict) {
    const p=item.progress,t=p.pending;
    const intent=engine.store.db.prepare('SELECT version FROM sources WHERE message=? AND responsibility=?')
        .get(item.current.id,item.id);
    requireMatch(intent && t.author && t.work);
    return {grant:p.grant,...(p.renewal&&{renewal:p.renewal}),intent:intent.version,source:item.current,...(p.selfExtension&&{extension:p.selfExtension}),
        version:t.version,hash:t.hash,manifest:t.manifest,workId:t.author,reviewId:t.work,
        output,verdict,contentHash:t.candidate};
}

// Use the original signed scope and the original Core command. Checking a
// historical commit never resolves the live source, calls a provider, renews
// a grant, or exposes any content from a deleted/withdrawn conversation.
function lookup(engine,item,ref) {
    const {store,core:{store:core,workspace}}=engine;
    const {grant,renewal,version,source,workId,reviewId,output,verdict,contentHash}=ref;
    const principal='r3:'+grant,topic=source.topic;
    const signed=store.prior(grant);
    const policy=renewal?store.prior(renewal):signed;
    const current=store.db.prepare('SELECT version FROM sources WHERE message=? AND responsibility=?').get(source.id,item.id);
    requireMatch(current?.version===ref.intent && ref.intent<=version && version<=item.version &&
        signed?.operationId===grant && ['accept','revise','enable'].includes(signed.kind) &&
        (!renewal || policy?.kind==='renew' && policy.operationId===renewal && policy.grant===grant &&
            digest({...signed.background,until:policy.background.until})===digest(policy.background)));
    for(const decision of renewal?[signed,policy]:[signed]){
        const result=store.receipt(decision);
        requireMatch(decision.owner===item.owner && decision.id===item.id &&
            decision.workspace===workspace && decision.domain===store.id && decision.storageId===core.storageId &&
            decision.controller===item.controller && decision.messageDigest===source.digest &&
            (!decision.source || digest(decision.source)===digest(source)) &&
            result.id===item.id && result.operationId===decision.operationId &&
            result.version===decision.expected+1 && result.version<=version);
    }
    const scope=policy.background;
    let qualifiedUntil=scope.until;
    if(ref.extension){
        const x=ref.extension, chooser=core.work(x.work);
        requireMatch(!renewal && signed.selfExtend===true && signed.kind==='accept' &&
            signed.evidenceSource==='original-topic-owner-document-choice-v1' &&
            x.grant===grant && x.version===version && x.from===scope.until && x.at<scope.until &&
            x.until>scope.until && x.until<=scope.until+7200000 &&
            (signed.hardDeliveryDeadline===undefined || x.until<=signed.hardDeliveryDeadline) &&
            chooser?.status==='completed' && chooser.principal===principal && chooser.conversation_id===topic &&
            chooser.user_message_id===source.id && chooser.created_at<=x.at);
        const config=JSON.parse(chooser.frozen_config_json), privateChoice=core.privateOutput(chooser);
        const decision=JSON.parse(privateChoice.content);
        requireMatch(config.phase==='evidenceChoice' && config.privateResult===true &&
            config.responsibility===item.id && config.owner===item.owner && config.version===version &&
            privateChoice.hash===x.output && decision.choice==='continue' &&
            Number.isSafeInteger(decision.extendMinutes) && decision.extendMinutes>0 && decision.extendMinutes<=120 &&
            x.until===scope.until+decision.extendMinutes*60000);
        qualifiedUntil=x.until;
    }
    requireMatch(scope.review && scope.review.model!==scope.model && workId!==reviewId);
    const work=core.work(workId),review=core.work(reviewId);
    for(const w of [work,review]){
        requireMatch(w?.status==='completed' && !w.pending_final_json && w.principal===principal &&
            w.conversation_id===topic && w.user_message_id===source.id && !core.unresolved(w.id));
        const f=JSON.parse(w.frozen_config_json);
        requireMatch(f.privateResult===true && f.responsibility===item.id && f.owner===item.owner &&
            f.version===version && f.evidence===ref.hash && (w===review ?
                f.phase==='review' && f.model===scope.review.model && f.manifest===ref.manifest && f.candidate===contentHash :
                ['draft','revise'].includes(f.phase) && f.model===scope.model));
    }
    const receipt=core.replay(principal,operation(grant,ref.hash),{topic,workId,reviewId,output,verdict,contentHash});
    if(!receipt){
        // The only safe negative is the right store, both terminal Works and
        // no sign of the atomic publication. Live admission is checked later.
        requireMatch(!work.reply_message_id && !review.reply_message_id &&
            !core.db.prepare('SELECT 1 FROM messages WHERE id=?').get('reply_'+workId));
        return null;
    }
    const msg=core.db.prepare(`SELECT created_seq,created_at FROM messages WHERE id=? AND conversation_id=?
        AND role='assistant' AND source_work_id=?`).get(receipt.replyId,topic,workId);
    requireMatch(receipt.workId===workId && receipt.reviewId===reviewId && receipt.contentHash===contentHash &&
        !review.reply_message_id && receipt.replyId===work.reply_message_id && receipt.replyId==='reply_'+workId &&
        msg?.created_seq===receipt.seq && Number.isSafeInteger(receipt.at) &&
        receipt.at>=review.created_at && (ref.extension?receipt.at<qualifiedUntil:receipt.at<=qualifiedUntil) &&
        (ref.legacy?msg.created_at<=receipt.at:msg.created_at===receipt.at));
    return receipt;
}

// Pre-upgrade decisions did not freeze the output digests in R3. Use their
// original private receipts only when still verifiable. Never create a result.
function legacy(engine,item,task) {
    const core=engine.core.store,check=task.checks?.at(-1);
    requireMatch(check?.decision==='pass');
    const work=core.work(check.author),review=core.work(check.review);
    const t={hash:task.hash,version:JSON.parse(work.frozen_config_json).version,manifest:check.manifest,
        author:work.id,work:review.id,candidate:check.candidate};
    const ref=reference(engine,{...item,progress:{...item.progress,pending:t}},
        core.privateOutput(work).hash,core.privateOutput(review).hash);
    return {...ref,legacy:true};
}

function matches(p,ref,task) {
    const check=task.checks?.at(-1);
    return ref.grant===p.grant && ref.hash===task.hash && check?.decision==='pass' &&
        check.author===ref.workId && check.review===ref.reviewId &&
        check.candidate===ref.contentHash && check.manifest===ref.manifest;
}

// A suspect one-off is held, not reported as fulfilled or dispatched again.
// Periodic work is independent of an earlier period's delivery.
function fulfillment(engine,item) {
    const p=item?.progress;
    if(p?.deliveryPending)return 'pending';
    if(!native(p)||p.policy.watch!==false||(!p.last&&!p.delivery))return;
    try {
        const ref=p.delivery||legacy(engine,item,p.last);
        const receipt=lookup(engine,item,ref),core=engine.core.store;
        const signed=engine.store.prior(p.renewal||p.grant);
        requireMatch(receipt && matches(p,ref,p.last) && digest(ref.source)===digest(item.current) &&
            digest(signed.background)===digest(p.policy) && (!p.selfExtension || digest(ref.extension)===digest(p.selfExtension)) && p.last.reportHash===ref.contentHash &&
            p.last.reviewer===p.policy.review.model && p.last.refs?.length &&
            p.last.work===ref.workId && p.last.reply===receipt.replyId && p.last.at===receipt.at &&
            !p.pending && !p.hold && !p.unresolved && !p.candidate);
        // Include earlier revisions of this same native task, but never
        // unrelated grants or other activities belonging to the same Owner.
        const principal='r3:'+p.grant;
        const rows=core.db.prepare('SELECT id,status,reply_message_id FROM works WHERE principal=?').all(principal);
        requireMatch(rows.filter(w=>w.reply_message_id).length===1 && rows.every(w=>
            !['queued','running','waiting_approval','cancelling','review_required'].includes(w.status) &&
            !core.unresolved(w.id)));
        requireMatch(!core.db.prepare(`SELECT 1 FROM works w JOIN core_aa_tasks a ON a.work_id=w.id
            WHERE w.principal=? AND (a.state NOT IN ('completed','failed') OR EXISTS
            (SELECT 1 FROM core_aa_attempts x WHERE x.task_id=a.id AND x.state='dispatched')) LIMIT 1`).get(principal));
        return 'fulfilled';
    }catch{return 'pending';}
}

// One synchronous check at lifecycle boundaries, even without a due time.
// The current revision is never completed by an archived receipt.
function reconcile(engine,item) {
    const p=item.progress,t=p?.pending;
    let changed=false;
    for(const entry of item.priorDeliveries||[]){
        if(entry.reply)continue;
        try {
            const receipt=lookup(engine,item,entry.ref);
            if(receipt){entry.reply=receipt.replyId;entry.at=receipt.at;changed=true;}
        }catch{ /* retain the exact old reference for later verification */ }
    }
    if(t?.phase==='review'){
        let receipt;
        try{
            if(!t.delivery && (engine.core.store.commandReceipt('r3:'+p.grant,operation(p.grant,t.hash)) ||
                t.author && engine.core.store.work(t.author)?.reply_message_id))t.delivery=legacy(engine,item,t);
            if(t.delivery){
                const ref=t.delivery;
                requireMatch(matches(p,ref,t) && digest(item.current)===digest(ref.source) &&
                    digest(engine.store.prior(ref.renewal||ref.grant).background)===digest(p.policy) &&
                    t.author===ref.workId && t.work===ref.reviewId && t.version===ref.version &&
                    t.manifest===ref.manifest && t.candidate===ref.contentHash);
                receipt=lookup(engine,item,ref);
            }
        }catch{
            p.deliveryPending=true;
            engine.save(item,'unknown');
            return true;
        }
        if(receipt){
            delete p.deliveryPending;
            delete p.error;
            engine.published(item,receipt);
            return true;
        }
        if(p.deliveryPending)return true;
    }
    if(changed)engine.store.save(item);
    return false;
}

function history(old,revision) {
    const previous=old?.priorDeliveries||[],p=old?.progress;
    if(!revision||!p)return previous;
    if(p.deliveryPending){
        // A pre-upgrade crash can leave only the old operation key. Keep it
        // unresolved if either the verdict or the output cannot be proved.
        const t=p.pending;
        const ref=t.delivery||{grant:p.grant,source:old.current,version:t.version,hash:t.hash,
            workId:t.author,reviewId:t.work,manifest:t.manifest,contentHash:t.candidate};
        return [...previous,{ref}];
    }
    if(p.delivery && p.last)return [...previous,{ref:p.delivery,reply:p.last.reply,at:p.last.at}];
    return previous;
}
module.exports={operation,reference,fulfillment,reconcile,history};
