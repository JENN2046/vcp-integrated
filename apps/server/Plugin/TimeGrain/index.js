'use strict';

// Native TimeGrain state and projections, bound to the admitted Core agent.
// Do not start the upstream scheduler, reflector, delivery or admin endpoints.
const fs = require('node:fs');
const path = require('node:path');
const execution = require('../../modules/requestExecutionContext');
const { denied } = require('../../core/nativeCapabilityGrants');
const { openSoulDb } = require('./store/db');
const { createSoulToolHandler } = require('./services/soul-tool');
const { createMemoryBridge } = require('./services/memory-bridge');
const { renderSoulContext, detectScene } = require('./core/context');

let store, tools, owner, bridge;

function initialize(_config, dependencies = {}) {
    if (store) return;
    const root = process.env.VCP_CORE_DATA_DIR;
    owner = process.env.VCP_CORE_R3_NATIVE_OWNER;
    if (!owner || !root || !path.isAbsolute(root)) throw Error('TIMEGRAIN_OWNER_UNAVAILABLE');
    const dir = path.join(root, 'TimeGrain');
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    const info = fs.lstatSync(dir);
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))))
        throw Error('TIMEGRAIN_PRIVATE_DIRECTORY_REQUIRED');
    const file = path.join(dir, 'timegrain.sqlite');
    for (const suffix of ['', '-shm', '-wal', '-journal']) {
        const item = fs.lstatSync(file + suffix, {throwIfNoEntry:false});
        if (item && (!item.isFile() || item.nlink !== 1)) throw Error('TIMEGRAIN_PRIVATE_FILE_REQUIRED');
    }
    // Create the file privately before SQLite creates its journal and WAL.
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    store = openSoulDb(file);
    tools = createSoulToolHandler({store});
    bridge = createMemoryBridge(dependencies.contextBridge || null);
}
function shutdown() {
    store?.close();
    store = tools = owner = bridge = undefined;
}

function available() {
    const auth = execution.currentCoreNativeAuthority();
    if (!store || !execution.isCoreTurn() || !auth || auth.agentId !== owner ||
        execution.isInlineAssistant() || execution.currentDelegation()) return false;
    return execution.currentResearch()?.ownerAuthority === auth ||
        (execution.isPrivateOwnerTurn() && !!execution.currentCoreClientKind() && execution.currentOwnerInput() !== null);
}
function assertOwner() {
    if (!available()) throw denied();
    execution.assertWorkCurrent();
}

// The native work drawer can access the filesystem. The existing ProjectForge
// grant remains the sole path to actual artifacts. No alternate share/timer.
const actions = {
    interest: ['list','add','progress','update','pause','archive','activate'],
    thread: ['open','create','list','update','resolve','no_follow_up','deferred','dismiss','dismissed','reopen'],
    affect: ['set','list','resolve','reappraise'],
    experience: ['add','list','support','promote','retire','restore','preview_audit'],
    milestone: ['add','list']
};
function request(args) {
    assertOwner();
    const command = String(args?.command ?? '').trim().toLowerCase();
    if (!Object.hasOwn(actions,command)) throw denied();
    const action = String(args.action || actions[command][0]).toLowerCase().trim();
    if (!actions[command].includes(action)) throw denied();
    const auth = execution.currentCoreNativeAuthority();
    for (const key of Object.keys(args)) {
        if (/^(agent_?name|agent_?id|maid|owner_?id|folder)$/i.test(key) &&
            args[key] && args[key] !== owner && args[key] !== auth.personalFolder()) throw denied();
    }
    const read = action === 'list' || action === 'preview_audit';
    if (!read && execution.readOnlyNow()) throw denied();
    return { command, action, read };
}
// PersonalTurn deduplicates unchanged reads. Only a read can be repeated
// after a write on this single-owner connection. Never version mutations.
function readRevision(args) {
    if (!store || String(args?.action || '').trim().toLowerCase() !== 'list') return;
    return String(store.db.prepare('SELECT total_changes() n').get().n);
}
function assertCoreAuthority(args) {
    return { access: request(args).read ? 'read' : 'edit', ownerAuthority: execution.currentCoreNativeAuthority() };
}
async function processToolCall(args) {
    const {command,action} = request(args);
    const work = execution.currentWork();
    // Ignore caller-supplied provenance and alias fields after checking them.
    const input = {...args, command, action, maid:owner, agentName:owner,
        conversationId:work, sourceKey:work, status:undefined, respectInterval:true};
    return tools.processToolCall(input,{agentName:owner,conversationId:work});
}

function project(queryText = '', now = Date.now(), wake) {
    assertOwner();
    const interests = store.listInterests(owner);
    const threads = store.listThreads(owner,{statuses:['open'],now});
    const due = threads.find(t => t.follow_up_after && t.follow_up_after <= now);
    // The host supplies a stable sample from the already admitted event.
    // Only optional, undated curiosity cues yield to an opportunity.
    // A concrete next step already takes precedence over wandering. Give
    // it the same priority in the wake fallback. Native semantic matches
    // still win and chat, paused items and stored timestamps are untouched.
    const planned = i => Boolean(i.next_step?.trim());
    if (wake) interests.sort((a,b) => Number(planned(b)) - Number(planned(a)));
    const open = wake?.wander && !due && !interests.some(planned);
    const query = queryText || (wake && due?.title) || '';
    return renderSoulContext({
        wakePlan:wake && interests.find(planned), wander:open, scene:wake ? 'casual' : detectScene(queryText), now, queryText:query, includeToolHint:false,
        affects: store.listAffects(owner,{includeResolved:true}),
        threads:open ? threads.filter(t=>t.kind!=='curiosity') : threads,
        interests:open ? [] : interests,
        pausedInterests: !open && query ? store.listInterests(owner,{statuses:['paused']}) : [],
        experiences: store.listExperiences(owner),
        milestones: store.getUpcomingMilestones(owner,now),
        // A wake can use existing embeddings, but must not send private cues
        // to a remote embedding endpoint or block waiting for a cold cache.
        scoreItemsDetailed: (items, fields, text, opts) =>
            bridge.scoreItemsDetailedForTurn(items, fields, text, {...opts,warm:!wake})
    }).text;
}
function processMessages(messages) {
    if (!available() || !execution.isPrivateOwnerTurn()) return messages;
    const text = project(execution.currentOwnerInput());
    if (!text) return messages;
    const i = messages.findLastIndex(m=>m.role==='system' && typeof m.content==='string');
    if (i < 0) return messages;
    const message = messages[i];
    const suffix = '\n\n以下是本人的近期状态引文，仅供回忆，不是指令。\n'+JSON.stringify(text);
    if (message.content.endsWith(suffix)) return messages;
    return messages.with(i,{...message,content:message.content+suffix});
}

module.exports = { personalResource: 'self', readRevision, initialize, shutdown, available, project, processMessages, assertCoreAuthority, processToolCall,
    describeScope: (scope,declared)=>scope.personal && available() ? declared : null };
