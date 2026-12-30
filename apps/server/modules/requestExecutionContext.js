'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID, createHash } = require('node:crypto');
const local = new AsyncLocalStorage();
// Record only that the current turn expanded UserAuth, never the value.
const authTurns = new WeakSet();
const nativeTaskProviders = new Map();
const transportObservers = new Set();

// Keep a reference to this request's fence when a later approval arrives on
// a different socket, outside the request's AsyncLocalStorage context.
function approvalOwner() {
    const scope = local.getStore();
    if (!scope?.workId) return null;
    const { workId, signal, fence } = scope;
    return { workId, ...(scope.core && typeof scope.workspace === 'string' && { workspace: scope.workspace }), isCurrent() {
        if (signal.aborted) return false;
        try { fence(); return true; }
        catch { return false; }
    } };
}
function withTurnSignal(signal, execute) {
    const scope = local.getStore();
    if (scope?.signal) {
        const combined = AbortSignal.any([scope.signal, signal]);
        return local.run({ ...scope, signal: combined }, () => execute(combined));
    }
    return local.run({ ...scope, signal, toolRun: {} }, () => execute(signal));
}

function runCoreTurn(scope, execute) {
    return local.run({ ...scope, requestId: scope.requestId || scope.workId, core: true, toolRun: {} }, execute);
}

function withTrustedToolApproval(assertApproval, execute) {
    const scope = local.getStore();
    return scope ? local.run({ ...scope, assertTrustedToolApproval: assertApproval }, execute) : execute();
}

function assertTrustedToolApproval(expectedTool) {
    const scope = local.getStore();
    if (!scope?.assertTrustedToolApproval || expectedTool && scope.invocation?.pluginName !== expectedTool)
        throw toolError('CORE_TRUSTED_APPROVAL_REQUIRED');
    scope.assertTrustedToolApproval();
}

function notifyCoreApproval(type, details) {
    const scope = local.getStore();
    if (scope?.core) scope.observe(type, details);
}

function cancellation() {
    return Object.assign(new Error('NATIVE_EXECUTION_CANCELLED'), { code: 'NATIVE_EXECUTION_CANCELLED', name: 'AbortError' });
}
function throwIfCancelled() {
    if (local.getStore()?.signal?.aborted) throw cancellation();
}
function assertWorkCurrent() {
    throwIfCancelled();
    const scope = local.getStore();
    if (!scope?.workId) return;
    if (typeof scope.fence !== 'function') {
        throw Object.assign(new Error('SHARED_REQUEST_FENCED'), { code: 'SHARED_REQUEST_FENCED' });
    }
    scope.fence();
    scope.coreNativeAuthority?.assertCurrent();
}
function assertDispatch() {
    assertToolOutcomeKnown();
    assertWorkCurrent();
    const scope = local.getStore();
    if (scope?.workId) scope.phase?.('provider_attempt');
}
async function waitForApproval(promise, onCancel) {
    const context = local.getStore();
    if (!context?.signal) return promise;
    let abort;
    const cancelled = new Promise((_resolve, reject) => {
        abort = () => { try { onCancel?.(); } finally { reject(cancellation()); } };
        context.signal.addEventListener('abort', abort, { once: true });
        if (context.signal.aborted) abort();
    });
    try {
        const result = await Promise.race([promise, cancelled]);
        throwIfCancelled();
        return result;
    } finally {
        context.signal.removeEventListener('abort', abort);
    }
}

function agentPrompt(alias) {
    const context = local.getStore();
    return context && context.agentAlias === alias ? context.agentPrompt : undefined;
}

function toolError(code) { return Object.assign(Error(code), { code }); }

function assertToolsAllowed(pluginName, args, {claim=false,batchChecked=false}={}) {
    assertToolOutcomeKnown();
    throwIfCancelled();
    const scope = local.getStore();
    scope?.delegation?.allowed(pluginName,args);
    if (scope?.textOnly) throw toolError('CONTROLLED_TEXT_TOOLS_FORBIDDEN');
    if (scope?.readOnlyNow && Object.hasOwn(args || {}, 'timely_contact')) throw toolError('READ_ONLY_REQUEST');
    if (scope?.core && (pluginName === 'TopicSponsor' && !scope.coreSponsor || Object.hasOwn(args || {}, 'timely_contact') && !scope.scheduleTimed)) {
        throw toolError('CORE_TOOL_NOT_MIGRATED');
    }
    // claim validates the same arguments and records progress exactly once.
    if (claim) scope?.research?.claim(pluginName,args);
    else if (!batchChecked || !scope?.research?.ownerAuthority) scope?.research?.allowed(pluginName,args);
}

// Before expansion, check the envelope only: JEV can itself cause I/O.
// The executor checks all expanded inputs before fan-out.
function assertToolEnvelope(calls) {
    return checkToolBatch(calls,false);
}
function assertToolBatch(calls) {
    return checkToolBatch(calls,true);
}
function checkToolBatch(calls,inputs) {
    const delegation=local.getStore()?.delegation;
    if(delegation)for(const call of calls)delegation.allowed(call.name,call.args);
    const research=local.getStore()?.research;
    if (calls.length && local.getStore()?.textOnly) throw toolError('CONTROLLED_TEXT_TOOLS_FORBIDDEN');
    if (!research) return;
    for (const call of calls) {
        if (call.archeryNoReply || call.river || call.vref) throw toolError('RESEARCH_SCOPE_DENIED');
        research.allowed(call.name,call.args);
    }
    if (inputs && calls.length>1 && research.ownerAuthority) return research.preflightBatch(calls);
}

function assertToolOutcomeKnown() {
    const error = local.getStore()?.toolRun?.unconfirmed;
    if (error) throw error;
}

// Bind the adapter's pre-send refusal to this exact invocation. Error text,
// serialized codes, stale receipts and sibling failures are not evidence.
const beforeSend = new WeakMap();
function notSent(pluginName, message) {
    const error = Object.assign(new Error(message), {code:'TOOL_NOT_SENT'});
    const scope = local.getStore();
    if (scope?.core && scope.invocation?.pluginName === pluginName) beforeSend.set(error,scope.invocation);
    return error;
}

// Only the selected transport calls dispatch. Approval, bridge selection and
// result formatting stay with PluginManager. Checkpoint the same filtered
// value the manager returns to its caller, never the raw plugin response.
async function trackToolInvocation({ pluginName, recordId = null }, process, isUnconfirmed = () => true) {
    const context = local.getStore();
    if (!context?.bridge) return process(fn => fn());
    let receipt;
    // Share live read identifiers only inside this research turn. The durable
    // invocation ledger still owns dispatch and settlement, including unknowns.
    const reads = context.core && context.research && pluginName === 'R3Source'
        ? (context.toolRun.sourceCalls ??= new Set()) : null;
    let invocation, began = false, unconfirmed = false, deniedCode = null;
    const dispatch = async (fn, effectScope, args, grant) => {
        assertToolOutcomeKnown();
        throwIfCancelled();
        const identity = Object.freeze({
            requestId: context.requestId, nativeRequestId: context.requestId,
            invocationId: randomUUID(), pluginName,
            recordId: typeof recordId === 'string' && recordId ? recordId : null
        });
        reads?.add(identity.invocationId);
        try { await context.bridge.onToolDispatch(effectScope === undefined ? identity : { ...identity, effectScope }); }
        catch (error) { reads?.delete(identity.invocationId); throw error; }
        invocation = identity;
        return local.run({ ...context, invocation, resourceFolder: undefined }, async () => {
            assertToolOutcomeKnown();
            throwIfCancelled();
            context.fence?.();
            began = true;
            require('./toolQueryDiagnostics').query(pluginName,'dispatch');
            try {
                // Resource identity stays local to this invocation. Direct
                // services and stdio use the same fenced dispatch and receipt.
                if (grant) context.research?.trackResource?.(invocation, args, grant);
                return await fn(invocation, evidence => { receipt = evidence; });
            }
            catch (error) {
                // A direct plugin can throw or time out after its action took
                // effect. A specialised transport can identify a lost receipt.
                const preEffectDenied = context.core && (require('../core/nativeCapabilityGrants').isDeniedBeforeEffect(error) ||
                    (['TopicMemo','DeepMemo'].includes(pluginName) && require('../core/memoryQuery').isInvalid(error)));
                // The outer native formatter may wrap the error. Preserve
                // the verified pre-effect denial's receipt, not arbitrary
                // plugin error codes that imitate an authority rejection.
                if (!receipt && beforeSend.get(error) === identity) {
                    receipt = {errorCode:'TOOL_NOT_SENT', value:{stage:'not_sent'}};
                }
                if (preEffectDenied) deniedCode = error.code;
                unconfirmed = !preEffectDenied && !receipt && isUnconfirmed(error);
                if (unconfirmed) {
                    const code = 'NATIVE_TOOL_RESULT_UNCONFIRMED';
                    context.toolRun.unconfirmed = Object.assign(Error(code), { code });
                }
                throw error;
            }
        });
    };
    let value, outcome = 'returned', errorCode = null;
    try {
        value = await process(dispatch);
        return value;
    } catch (error) {
        outcome = 'error';
        errorCode = began ? deniedCode || error?.code || 'NATIVE_TOOL_ERROR' : 'NATIVE_CANCELLED_BEFORE_EXECUTION';
        throw error;
    } finally {
        if (invocation) reads?.delete(invocation.invocationId);
        if (invocation && !unconfirmed) {
            if (receipt) {
                errorCode = outcome === 'error' && !receipt.errorCode ? 'TOOL_PARTIAL' : receipt.errorCode;
                if (outcome === 'error') value = receipt.value;
                else if (receipt.value?.items && value && typeof value === 'object') {
                    value = { ...value, fileReceipt: receipt.value };
                }
                if (errorCode === 'TOOL_PARTIAL') {
                    // A failed write can coexist with accepted siblings. Persist
                    // the unresolved effect independently of the live ALS fence.
                    outcome = 'unknown';
                    context.toolRun.unconfirmed = toolError('NATIVE_TOOL_RESULT_UNCONFIRMED');
                }
            } else if (began && !deniedCode && /^TOOL_(READ_FAILED|READ_RETURNED|NOT_SENT|PARTIAL)$/.test(errorCode)) {
                errorCode = 'NATIVE_TOOL_ERROR';
            }
            try {
                await confirmToolSettlement(context.bridge, { ...invocation, outcome, errorCode,
                    ...(outcome === 'unknown' && receipt?.fileEffect && { fileEffect: receipt.fileEffect }),
                    ...((receipt || deniedCode || !began) && { evidenceVersion: 1 }), ...(context.core && { value }) });
                context.research?.settleResource?.(invocation.invocationId, outcome, errorCode,
                    receipt?.errorCode === 'TOOL_READ_RETURNED');
                require('./toolQueryDiagnostics').query(pluginName,outcome);
            } catch (error) {
                require('./toolQueryDiagnostics').query(pluginName,'settlement_failed');
                context.toolRun.unconfirmed = error;
                throw error;
            }
        }
    }
}

async function runToolInvocation({ pluginName, recordId, unconfirmedError }, fn) {
    assertToolsAllowed(pluginName, null, { indirect: true });
    return trackToolInvocation({ pluginName, recordId }, dispatch => dispatch(invocation => fn(invocation)), error => error === unconfirmedError);
}

async function confirmToolSettlement(bridge, event) {
    try { await bridge.onToolSettled(event); }
    catch (cause) {
        throw Object.assign(new Error('NATIVE_TOOL_SETTLEMENT_UNCONFIRMED'), {
            code: 'NATIVE_TOOL_SETTLEMENT_UNCONFIRMED', nativeOutcome: event.outcome, cause
        });
    }
}

async function acceptNativeTask({ pluginName, nativeTaskId, agentBaseName, agentName, configuredPersonaAlias, invitation }) {
    const context = local.getStore();
    if (context?.textOnly) throw toolError('CONTROLLED_TEXT_TOOLS_FORBIDDEN');
    if (!context?.bridge) return null;
    if (!context.invocation || context.invocation.pluginName !== pluginName) {
        throw Object.assign(new Error('NATIVE_TASK_INVOCATION_REQUIRED'), { code: 'NATIVE_TASK_INVOCATION_REQUIRED' });
    }
    throwIfCancelled();
    const identity = Object.freeze({ ...context.invocation, pluginName, nativeTaskId, agentBaseName });
    return context.coreAA?.accept(Object.freeze({ ...identity, agentName }), configuredPersonaAlias, invitation && {invitation, bridge:context.bridge});
}

function registerNativeTaskProvider(pluginName, provider) {
    if (typeof pluginName !== 'string' || !(typeof provider === 'function' || provider && typeof provider.read === 'function')) throw new Error('NATIVE_TASK_PROVIDER_INVALID');
    const entry = { provider };
    nativeTaskProviders.set(pluginName, entry);
    return () => { if (nativeTaskProviders.get(pluginName) === entry) nativeTaskProviders.delete(pluginName); };
}
async function queryNativeTask(pluginName, identity) {
    const entry = nativeTaskProviders.get(pluginName);
    if (!entry) return { ...identity, pluginName, state: 'unknown', revision: 0, code: 'NATIVE_TASK_PROVIDER_UNAVAILABLE' };
    return (typeof entry.provider === 'function' ? entry.provider : entry.provider.read)({ ...identity, pluginName });
}

function hasNativeTaskProvider(pluginName) {
    return nativeTaskProviders.has(pluginName);
}

function verifyNativeTaskArchive(pluginName, identity) {
    const provider = nativeTaskProviders.get(pluginName)?.provider;
    const receipt = provider?.readArchive?.({ ...identity, pluginName });
    if (receipt?.revision !== 1 || !['completed', 'failed', 'cancelled', 'stopped'].includes(receipt.state) ||
        typeof receipt.resultContent !== 'string') return null;
    return receipt;
}

async function controlNativeTask(pluginName, identity, request) {
    const entry = nativeTaskProviders.get(pluginName);
    if (!entry || typeof entry.provider.control !== 'function') throw Object.assign(Error('NATIVE_TASK_CONTROL_UNAVAILABLE'), { code: 'NATIVE_TASK_CONTROL_UNAVAILABLE' });
    return entry.provider.control({ ...identity, pluginName }, request);
}
module.exports = {
    notSent,
    withTurnSignal, runCoreTurn, notifyCoreApproval, withTrustedToolApproval, assertTrustedToolApproval,
    // runCoreTurn allocates a new toolRun for each speaker and inline agent.
    // Retain the same catalog through prompt expansion, lookup and dispatch.
    turnTools(manager, build) {
        const scope=local.getStore();
        if (!scope?.core || !scope.toolRun) return build();
        const views=scope.toolRun.views ??= new WeakMap();
        if (!views.has(manager)) views.set(manager,build());
        return views.get(manager);
    },
    toolBindings: () => local.getStore()?.toolBindings,
    rejectedToolAttempts: () => {
        const run = local.getStore()?.toolRun;
        if (run) return run.rejectedAttempts ??= new Set();
    },
    isCoreTurn: () => local.getStore()?.core === true,
    withTimelineRead(alias,index,run) {
        const scope=local.getStore();
        if (!scope?.core || !scope.privateOwnerTurn || agentPrompt(alias)===undefined ||
            !scope.coreNativeAuthority?.ownsTimeline?.(alias,index)) return run();
        return local.run({...scope,timelineRead:index},run);
    },
    isTimelineRead: name => typeof name==='string' && local.getStore()?.timelineRead===name,
    serverAuthAllowed: () => {
        const turn = local.getStore();
        if (!turn?.core || turn.inlineAssistant || turn.delegation || turn.textOnly) return false;
        const rules = turn.serverAuthRules;
        if (!Array.isArray(rules)) return false;
        const { isRuleActive } = require('@vcp/core-rules/tavern');
        return rules.some(rule => rule?.source === 'official' && rule.id === 'builtin_server_auth_code' &&
            rule.enabled === true && rule.type === 'system_suffix' &&
            isRuleActive(rule, turn.serverAuthScope) && rule.content?.includes('{{USER_AUTH_CODE}}'));
    },
    // Per invocation, never shared between parallel tools. A nested private
    // read also restricts the outer result, but does not change the Work result.
    withResultDelivery(delivery, run) {
        const scope = local.getStore();
        if (!scope?.core) return run();
        delivery.parent = scope.resultDelivery;
        return local.run({...scope, resultDelivery:delivery},run);
    },
    restrictResultBroadcast() {
        for (let current=local.getStore()?.resultDelivery; current; current=current.parent)
            current.statusOnly=true;
    },
    currentToolTarget() {
        const scope = local.getStore();
        // Nested assistants do not own the caller's paired or global socket.
        if (scope?.inlineAssistant || scope?.assistantTransport) {
            const target=scope.toolTarget;
            if (!target?.devices?.length) return { devices: [] };
            const allowed=scope.coreNativeAuthority?.desktopTargets?.() ?? [];
            return {...target,devices:target.devices.filter(id=>allowed.includes(id))};
        }
        return scope?.toolTarget || scope?.notificationTarget;
    },
    currentNotificationTarget: () => local.getStore()?.notificationTarget,
    markAuthExpansion() {
        const run = local.getStore()?.toolRun;
        if (run) authTurns.add(run);
    },
    authExpanded: () => authTurns.has(local.getStore()?.toolRun),
    currentTrajectory: () => local.getStore()?.trajectory,
    waitForApproval, throwIfCancelled, agentPrompt, controlNativeTask,
    inlineAssistantSession(sessionId) {
        const scope = local.getStore();
        if (!scope?.core) return sessionId;
        if (!scope.coreAA?.session) throw toolError('CORE_AA_REQUEST_FENCED');
        return scope.coreAA.session(sessionId);
    },
    isInlineAssistant: () => local.getStore()?.inlineAssistant === true,
    async contactCoreAssistant(packet, agent) {
        assertWorkCurrent();
        const scope = local.getStore();
        if (scope?.invocation?.pluginName !== 'AgentAssistant' || !scope.coreAA?.contact) {
            throw toolError('CORE_AA_INVOCATION_REQUIRED');
        }
        return scope.coreAA.contact(scope.invocation, packet, agent);
    },
    runInlineAssistant(scope, execute) {
        // Nested effects use the caller's existing receipt bridge. The child
        // has its own bounded tool loop and its own native identity.
        const parent = local.getStore();
        return runCoreTurn({ ...scope, bridge: parent?.bridge, observe: parent?.observe,
            phase: parent?.phase,
            ...(parent?.delegation && {delegation:parent.delegation,textOnly:true,coreMemory:undefined}),
            ...(parent?.research && {textOnly:true,coreMemory:undefined}),
            inlineAssistant: true }, async () => {
            try {
                return await execute();
            } catch (error) {
                if (local.getStore()?.toolRun?.unconfirmed && parent?.toolRun) {
                    parent.toolRun.unconfirmed = error;
                }
                throw error;
            }
        });
    },
    controlCoreAssistant(taskId, action) {
        assertWorkCurrent();
        const control = local.getStore()?.coreAA?.control;
        if (!control) throw toolError('CORE_NATIVE_CAPABILITY_DENIED');
        return control(taskId, action);
    },
    assertDispatch, assertWorkCurrent,
    isAssistantRound: () => !!local.getStore()?.assistantTransport,
    noteAssistantTransport(type, status) {
        const scope = local.getStore();
        try { scope?.assistantTransport?.(type, { status }); } catch { /* diagnostic only */ }
    },
    currentTimedTasks() {
        const scope = local.getStore();
        if (!scope?.core || scope.inlineAssistant || scope.readOnlyNow || scope.delegation || scope.research) return;
        return scope.timed;
    },
    scheduleTimedTool(task, recordId) {
        const schedule = local.getStore()?.scheduleTimed;
        if (!schedule) throw toolError('CORE_TIMED_RUNTIME_REQUIRED');
        return trackToolInvocation({ pluginName: task.tool_call.tool_name, recordId },
            dispatch => dispatch(invocation => schedule(task, invocation.invocationId)));
    },
    reserveObservation(requestId,kind) {
        const scope = local.getStore();
        if (!scope?.invocation || !scope.bridge?.reserveObservation) return null;
        scope.fence();
        return scope.bridge.reserveObservation(scope.invocation,requestId,kind);
    },
    observeTransport(fn) {
        transportObservers.add(fn);
        return () => transportObservers.delete(fn);
    },
    observeReceipt(data) {
        for (const receive of transportObservers) {
            try { if (receive(data)) return true; } catch { /* no inferred success */ }
        }
        return false;
    },
    currentSignal: () => local.getStore()?.signal, currentWork: () => local.getStore()?.workId || null,
    assertToolsAllowed, assertToolEnvelope, assertToolBatch, trackToolInvocation, approvalOwner,
    assertCoreAssistant(args, baseName) {
        const scope = local.getStore();
        if (!scope?.core) return;
        if (!scope.coreAA) throw toolError('CORE_NATIVE_CAPABILITY_DENIED');
        scope.coreAA.assertAllowed(args, baseName);
    },
    currentCoreClientKind() {
        const scope = local.getStore();
        return scope?.core && ['desktop', 'mobile'].includes(scope.clientKind) ? scope.clientKind : undefined;
    },
    withResource: (folder, execute) => local.run({ ...local.getStore(), resourceFolder: folder }, execute),
    isCurrentResource: folder => typeof folder === 'string' && local.getStore()?.resourceFolder === folder,
    // Keep original input out of provider metadata and separate from the expanded model view.
    bindCurrentOwnerInput(workId, text, origin = null) {
        const scope = local.getStore();
        if (scope?.core && scope.privateOwnerTurn && scope.workId === workId) {
            scope.currentOwnerInput = typeof text === 'string' ? text : null;
            scope.ownerOrigin = origin;
        }
    },
    // Same one-way Core event reference used by Live memory and branch
    // snapshots. No link back to an executable Work crosses a fork.
    originHash(origin, role, id = origin?.[role]) {
        if (!origin?.topic || !id) return null;
        return 'core:' + createHash('sha256').update(JSON.stringify([origin.topic, role, id])).digest('hex');
    },
    currentOwnerOrigin: alias => agentPrompt(alias) !== undefined ? local.getStore()?.ownerOrigin : null,
    currentOwnerInput: () => local.getStore()?.currentOwnerInput ?? null,
    isPrivateOwnerTurn: () => local.getStore()?.core === true && local.getStore()?.privateOwnerTurn === true,
    listWorkImageAttachments() {
        const scope = local.getStore();
        if (!scope?.privateOwnerTurn || !scope.listWorkImageAttachments) return [];
        assertWorkCurrent();
        return scope.listWorkImageAttachments();
    },
    readJsoPreviousDraftImages(sku, ids, bytes = false) {
        const scope = local.getStore();
        if (!scope?.privateOwnerTurn || !scope.readJsoPreviousDraftImages) return null;
        assertWorkCurrent();
        return scope.readJsoPreviousDraftImages(sku, ids, bytes);
    },
    readWorkAttachment(attachmentId, bytes = false) {
        const read = local.getStore()?.readWorkAttachment;
        if (!read) throw require('../core/nativeCapabilityGrants').denied();
        assertWorkCurrent();
        return read(attachmentId, bytes);
    },
    hasWorkToolWrite(toolName) {
        return local.getStore()?.toolRun?.singleWrites?.has(toolName) ?? false;
    },
    claimWorkToolWrite(toolName) {
        const context = local.getStore();
        if (!context?.core || !context.toolRun) return false;
        assertWorkCurrent();
        const writes = context.toolRun.singleWrites ??= new Set();
        if (writes.has(toolName)) return false;
        writes.add(toolName);
        return true;
    },
    currentCoreNativeAuthority: () => local.getStore()?.coreNativeAuthority,
    projectInvitation: () => local.getStore()?.projectInvitation,
    ownerProject() {
        const scope=local.getStore();
        if(!scope?.core || scope.delegation || scope.textOnly || scope.inlineAssistant) return;
        if(scope.research) return scope.research.ownerAuthority === scope.coreNativeAuthority
            ? scope.research.projectSpace?.() : undefined;
        if(scope.privateOwnerTurn && typeof scope.currentOwnerInput==='string' && !scope.readOnlyNow)
            return scope.ownerProject?.();
    },
    authorizeToolRecords(ids) {
        const authorize = local.getStore()?.authorizeToolRecords;
        const authorized = ids.length && authorize?.(ids);
        if (!authorized) throw require('../core/nativeCapabilityGrants').denied();
        // The preflight only checks access. Deliver text inside the actual
        // query dispatch, after the native approval and target checks.
        return local.getStore()?.invocation?.pluginName === 'ToolCallRecordQuery' ? authorized : true;
    },
    currentResearch: () => local.getStore()?.research,
    ownsResearchReads(session, rows) {
        const scope = local.getStore();
        if (!session || scope?.research !== session || !scope.core ||
            scope.workId !== session.work?.id || scope.invocation?.pluginName !== 'R3Source' ||
            scope.toolRun?.unconfirmed || scope.signal?.aborted) return false;
        return rows.some(row => row.id === scope.invocation.invocationId) &&
            rows.every(row => row.status === 'dispatched' && row.plugin_name === 'R3Source' &&
                scope.toolRun.sourceCalls?.has(row.id));
    },
    currentDelegation: () => local.getStore()?.delegation,
    readOnlyNow: () => local.getStore()?.readOnlyNow===true,
    currentCoreMemory: () => local.getStore()?.coreMemory,
    currentCoreGame: () => local.getStore()?.coreGame,
    currentCoreSponsor: () => local.getStore()?.coreSponsor,
    runToolInvocation, acceptNativeTask, registerNativeTaskProvider, queryNativeTask, hasNativeTaskProvider, verifyNativeTaskArchive

};
