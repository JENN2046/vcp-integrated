'use strict';

// A wake is not a chat turn. Read what Core already committed; never persist
// this projection, private model text, tool arguments, or another transcript.
const path=require('node:path');
const {localTime}=require('../../core/clientEnvironment');
const {fail}=require('./store');

function previousActivity(core,work,owner){
    const {store}=core;
    const prior=store.db.prepare(`SELECT w.id FROM works w JOIN conversations c ON c.id=w.conversation_id
        WHERE c.workspace=? AND c.owner_id=? AND w.principal GLOB 'r3:activity:*'
        AND 'r3:activity:'||json_extract(w.frozen_config_json,'$.activity')=w.principal
        AND json_extract(w.frozen_config_json,'$.owner')=?
        AND w.id<>? AND w.created_at<=? ORDER BY w.created_at DESC,w.rowid DESC LIMIT 1`)
        .get(core.workspace,owner,owner,work.id,work.created_at);
    if(!prior)return;
    const w=store.work(prior.id);
    const previous={started:localTime(w.created_at),status:w.status};
    if(w.status==='completed'){
        const {choice,at,next}=JSON.parse(store.privateOutput(w).content);
        previous.finished=localTime(at);
        previous.choice=choice;
        if(next)previous.plannedWake=localTime(next);
    }
    // A returned scheduling tool only confirms a reservation. Actual posting
    // is determined by committed messages below, not by this receipt.
    const tools=store.db.prepare(`SELECT i.plugin_name tool,i.status status,
        CASE WHEN r.op_id IS NOT NULL THEN 'schedule' ELSE 'call' END kind,count(*) n
        FROM work_invocations i LEFT JOIN idempotency_receipts r
        ON r.principal=? AND r.op_id='schedule_'||i.id
        WHERE i.work_id=? GROUP BY tool,i.status,kind ORDER BY min(i.rowid)`);
    previous.tools=tools.all(w.principal,w.id);
    // Decision-only recovery has no calls of its own. Keep the original
    // ledger distinct and bind both links through the exact release receipt.
    if(!previous.tools.length && previous.choice==='rest'){
        const old=store.db.prepare(`SELECT id,created_at FROM works
            WHERE principal=? AND conversation_id=? AND created_at<=? AND id<>?
            ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(w.principal,w.conversation_id,w.created_at,w.id);
        if(old){
            const op='protocol_review_'+old.id;
            const receipt=store.commandReceipt(w.principal,op);
            const release=receipt && JSON.parse(receipt.result_json);
            if(release?.status==='review_released' && release.workId===old.id &&
                require('../approvalReceiptAuthority').digest([op,release.evidenceVersion])===w.request_id)
                previous.reviewedActivity={started:localTime(old.created_at),tools:tools.all(w.principal,old.id)};
        }
    }
    return previous;
}

function excerpt(content){
    const root=path.resolve(path.dirname(require.resolve('@vcp/native-history-window')),'../../..');
    const memo=require(path.join(root,'VCPDistributedServer/Plugin/TopicMemo/TopicMemo'));
    const text=memo.cleanHtmlContent(content);
    return text.length>480?memo.safeSlice(text,0,480)+'…':text;
}

// Topic IDs must come from the current owner's TopicMemo authority. A read
// cursor, an imported row, an agent's answer or a notice is not a human reply.
function noteThread(core,owner,topics){
    const {db}=core.store;
    const posts=db.prepare(`SELECT m.id,m.conversation_id,m.created_at,m.created_seq,m.rev,m.content
        FROM messages m JOIN idempotency_receipts r ON r.op_id=m.id
        AND r.principal GLOB 'r3:activity:*' AND json_extract(r.result_json,'$.seq')=m.created_seq
        WHERE m.conversation_id IN (SELECT value FROM json_each(?))
        AND m.deleted=0 AND m.role='assistant' AND m.id GLOB 'note_*'
        AND json_extract(m.history_metadata_json,'$.isPluginReply')=1
        AND json_extract(m.history_metadata_json,'$.sponsorId')=?
        ORDER BY m.created_seq DESC LIMIT 3`).all(JSON.stringify(topics.map(t=>t.id)),owner);
    if(!posts.length)return;
    const later=db.prepare(`SELECT m.id,m.rev,m.created_at,m.content,m.conversation_id,m.created_seq
        FROM messages m WHERE m.conversation_id=? AND m.created_seq>? AND m.created_seq<?
        AND m.role='user' AND m.deleted=0 AND m.sender_name IS NULL AND m.checkpoint_json IS NULL
        AND m.source_work_id IS NULL AND EXISTS (SELECT 1 FROM works w
            WHERE w.conversation_id=m.conversation_id AND w.user_message_id=m.id AND w.admitted_seq=m.created_seq
            AND (w.principal GLOB 'desktop:*' OR w.principal GLOB 'mobile:*')
            AND w.group_ordinal IS NULL AND w.external_source_json IS NULL
            AND json_extract(w.frozen_config_json,'$.sponsoredByWorkId') IS NULL
            AND json_extract(w.frozen_config_json,'$.game') IS NULL)
        ORDER BY m.created_seq DESC LIMIT 2`);
    const answered=db.prepare(`SELECT m.id,m.rev,m.created_at,m.content,m.conversation_id FROM works w
        JOIN messages m ON m.conversation_id=w.conversation_id AND w.reply_message_id=m.id
        WHERE w.user_message_id=? AND w.conversation_id=? AND m.created_seq<?
        AND w.status='completed' AND w.group_ordinal IS NULL AND w.external_source_json IS NULL
        AND (w.principal GLOB 'desktop:*' OR w.principal GLOB 'mobile:*')
        AND m.role='assistant' AND m.deleted=0 AND m.sender_name IS NULL AND m.checkpoint_json IS NULL
        AND json_extract(w.frozen_config_json,'$.sponsoredByWorkId') IS NULL
        AND json_extract(w.frozen_config_json,'$.game') IS NULL
        ORDER BY m.created_seq DESC LIMIT 1`);
    const versions=[],end=new Map();
    function project(m){
        versions.push([m.id,m.conversation_id,m.rev]);
        return {at:localTime(m.created_at),text:excerpt(m.content)||'（无可显示文字）',...(m.rev>1&&{edited:true})};
    }
    const notes=posts.map(m=>{
        const key=m.conversation_id;
        const until=end.get(key)??Number.MAX_SAFE_INTEGER;
        const messages=later.all(key,m.created_seq,until);
        end.set(key,m.created_seq);
        const userAfter=messages.reverse().map(user=>{
            const reply=answered.get(user.id,key,until);
            return {...project(user),...(reply && {myReply:project(reply)})};
        });
        return {topic_id:key,note:project(m),userAfter};
    }).reverse();
    const live=db.prepare('SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND rev=? AND deleted=0');
    return {notes,validate(actor){
        for(const [id,key,rev] of versions){
            const topic=core.topic(actor,core.workspace,key,'read');
            if(topic.ownerType!=='agent'||topic.ownerId!==owner||!live.get(id,key,rev))throw fail('ACTIVITY_SOURCE_CHANGED');
        }
    }};
}

// Only the signed alias and its own personal folder may supply wake memories.
async function personalMemories(pm, authority, alias, prompt) {
    if (!alias || !authority.ownsDiary(alias)) return {};
    const native = (name, file) => {
        const loaded = pm.messagePreprocessors.get(name);
        return loaded && pm.plugins.has(name) && loaded === require.cache[require.resolve(file)]?.exports ? loaded : null;
    };
    const ring = native('OneRing','../../Plugin/OneRing/OneRing');
    const result = ring?.readForWake(alias,prompt) || {};
    if (prompt.includes('[[VCPTimeLineSummary::'+alias+']]')) {
        const timeline = native('VCPTimeLine','../../Plugin/VCPTimeLine/VCPTimeLine');
        if (timeline?.config.enabled) {
            try {
                const text = await timeline.buildSummaryInjection(alias);
                if (text) result.monthlyTimeline = text;
            } catch { console.warn('[PersonalTurn] Monthly timeline unavailable'); }
        }
    }
    return result;
}

// Account for escaping in the sealed JSON request. Keep whole quotes, newest
// first when space runs short, without displacing diary, notes or tool results.
function fitMemories(context, memories, available) {
    const add = (key,value) => {
        if (!value) return false;
        const bytes = Buffer.byteLength(JSON.stringify(JSON.stringify({[key]:value})));
        if (bytes>available) return false;
        context[key]=value;
        available-=bytes;
        return true;
    };
    add('recentSummary',memories.recentSummary);
    const rows=memories.recentConversation || [];
    for(let i=0;i<rows.length;i++) if(add('recentConversation',rows.slice(i)))break;
    add('monthlyTimeline',memories.monthlyTimeline);
}

module.exports={previousActivity,noteThread,personalMemories,fitMemories};
