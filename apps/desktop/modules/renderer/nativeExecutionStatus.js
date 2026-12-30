import {agentCommitments} from './agentCommitments.mjs';
import {continuityLines} from './workContinuity.mjs';
import {createControlledWorkView} from './controlledWorkView.mjs';
import {createSharedSessionView} from '../services/nativeSync/sharedSessionView.mjs';
const key = topic => JSON.stringify([topic?.ownerType, topic?.ownerId, topic?.topicId]);
const labels = {
    preparing: '正在提交，尚未确认接收', queued: '云端已受理，等待执行',
    running: '云端执行中', dispatched: '云端执行中', waiting_approval: '等待原生审批', publishing: '回复保存中',
    recovering: '结果恢复中', failed: '执行失败', cancelled: '已取消', cancelling: '正在取消',
    review_required: '待核对', review_released: '已解除暂停', blocked_config: '等待配置确认',
    first_member: '首位成员的回复待确认', awaiting_handoff: '上一位成员的回复已确认，等待接管',
    awaiting_continue: '等待接管设备继续', continuing: '当前成员的回复待确认',
};
const inputFailureText = new Map(Object.entries({
    SHARED_CONFIG_CONFLICT: '共享配置有冲突，请确认模型或配置后重试。',
    SHARED_CONFIG_PENDING: '共享配置仍在同步，请稍后重试。',
    SHARED_CONFIG_PENDING_CONFIRMATION: '模型保存尚未确认，请确认后重试。',
    MODEL_IMAGE_UNSUPPORTED: '当前模型未在共享空间启用图片输入。请选择支持图片的模型后重试。',
    ATTACHMENT_TYPE_REJECTED: '共享服务无法接收此附件格式，附件已保存在本机。',
    MODEL_SAVE_NOT_CURRENT: '此消息要求的模型尚未同步，请确认模型后重试。',
    MODEL_SAVE_REFERENCE_UNCONFIRMED: '模型保存尚未确认，请确认后重试。',
    SHARED_CONTEXT_CHANGED: '共享话题刚有更新，请同步后重试。',
    SHARED_LOCAL_MAPPING_PENDING: '此话题尚未接入共享空间，请等待同步后重试。',
    SHARED_LOCAL_MAPPING_REQUIRED: '此话题的共享关联尚未就绪，请同步后重试。',
    SHARED_LOCAL_HISTORY_CONFLICT: '本机与共享话题的历史不一致，请先核对话题状态。',
    SHARED_MATCH_PREPARING: '共享话题正在匹配，请等待匹配完成后重试。',
    SHARED_TOPIC_BUSY: '此话题已有请求在执行，请等它结束后重试。',
    WORK_PERSISTENCE_PENDING: '原请求仍在恢复，暂不能发送。请展开任务状态，勿重复提交。',
    WORK_REVIEW_REQUIRED: '本次未发送。请展开任务状态，先核对原请求。',
    SHARED_RESULT_REQUIRES_REVIEW: '请先核对上一次请求的执行结果。',
    DESKTOP_CONTEXT_REQUIRED: '此消息需要桌面上下文，请检查工作区后重试。',
    SHARED_LOCAL_REMOVED: '此话题已移出共享空间，请核对话题状态。',
    SHARED_LOCAL_TOPIC_NOT_FOUND: '本机找不到此话题，请核对话题状态。',
    SHARED_UNREGISTERED_HISTORY: '此话题已有本机历史，请先完成接入。',
    SHARED_TOPIC_HISTORY_UPGRADE_REQUIRED: '当前共享服务缺少话题历史支持，请核对版本。',
    SHARED_CONTEXT_SERVER_UPGRADE_REQUIRED: '当前共享服务缺少上下文支持，请核对版本。',
    NETWORK_UNAVAILABLE: '连接中断，请恢复连接后重试。',
}));
const taskLabels = { accepted: 'AA 已登记，启动待核对', running: 'AA 运行中', waiting: 'AA 等待下一步', cancelling: 'AA 正在取消', completed: 'AA 已完成', failed: 'AA 失败', cancelled: 'AA 已取消', stopped: 'AA 已停止（未成功完成）', unknown: 'AA 状态未知，待核对' };
const toolLabels = { unknown: '结果未知', dispatched: '已派发，等待回执', started: '工具已开始，结果待核对', returned: '工具调用已返回', error: '工具调用返回错误' };

function observedTime(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

function localDeliveryText(delivery) {
    if (delivery == null) return '';
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const pending = count(delivery?.pendingOperations), blocked = count(delivery?.blockedOperations);
    const detail = [];
    if (delivery?.pendingLocalCommit === true) {
        detail.push('本地提交待核对，云端尚未确认。');
    }
    if (pending > 0) {
        detail.push(`本地待同步操作 ${pending} 项，云端尚未确认。`);
    }
    if (blocked > 0) {
        detail.push(`${blocked} 项本地操作需要处理冲突。`);
    }
    if (!detail.length && pending === 0 && blocked === 0 && delivery.pendingLocalCommit === false) {
        detail.push('本地暂无待确认同步操作。');
    }
    return detail.join(' ');
}

function reviewReason(job) {
    if (job.errorCode === 'WORK_CANCELLED_AFTER_TOOL') return '已停止后续回复，工具可能已生效。请先核对原操作';
    if (job.errorCode === 'CORE_FINAL_NOT_STORED') return '工具已调用，最终回复未能保存。请核对实际结果，避免重复操作';
    const names = [...new Set((job.toolInvocations || [])
        .filter(call => ['unknown', 'dispatched'].includes(call.state))
        .map(call => call.pluginName).filter(Boolean))];
    if (names.length || job.errorCode === 'TOOL_EXECUTION_UNCONFIRMED') {
        return (names.join('、') || '工具调用') + ' 的执行结果尚未确认';
    }
    if (job.errorCode === 'UPSTREAM_INCOMPLETE') return '上游未返回完整回复';
    if (job.errorCode === 'CORE_PROVIDER_OUTCOME_UNKNOWN') return '模型请求的结果尚未确认';
    return '原请求的结果尚未确认';
}

function canRelease(value, job) {
    return job.state === 'review_required' && job.shared && job.canAbandon === true &&
        job.owner !== false && job.recovery?.canRelease !== false && !value.readOnly && value.connection === 'online' && value.freshness === 'current';
}

function agentAdvice(job) {
    const advice = job.recovery?.advice;
    if (job.state !== 'review_required' || !advice) return '';
    if (advice.state === 'checking') return 'Agent 正在核对现有回执…';
    if (advice.state !== 'ready') return 'Agent 暂时无法给出建议，请按原始记录人工核对。';
    const action = {
        VERIFY_EFFECTS: '先查看目标系统的操作记录，确认有无实际变更，避免重复执行。',
        CHECK_RECEIPT: '用调用信息核对目标系统的回执，未确认前请勿重试。',
        CHECK_TASK: '先查看关联的委托任务和已归档报告，避免重复委托。',
        CHECK_REPLY: '先查看原请求是否已保存回复，未确认前请勿重复发送。'
    }[advice.action];
    return typeof action === 'string' ? 'Agent 建议' + action : '';
}

function reviewAdvice(value, job) {
    if (value.connection !== 'online' || value.freshness !== 'current') return '这是上次记录。请先重新核对云端状态。';
    if (job.recovery?.canDiscuss && !value.readOnly) return '可以继续文字对话。不会执行工具，也不会重发原操作。';
    if (job.recovery?.independentCoordination) return '旧的工作室建议未完成，不影响独立的新协调申请。普通聊天请另开话题。';
    if (job.recovery?.ownerAvailable === false) return '原设备已无法处理此请求。请联系管理员核对，或新建话题继续。';
    if (job.owner === false) return '本机无权解除。请由原发起设备或业务系统核对。也可以新建话题继续。';
    if (value.readOnly) return '当前设备只读，不能解除暂停。';
    if (!canRelease(value, job)) return '请由原发起方核对。';
    return '请先核实实际结果。解除暂停不会重试请求，也不会撤销已发生的操作。';
}

// A delegate may outlive its parent. Keep the report link reachable outside
// the recent window without automatically exposing additional excerpts.
function visibleJobs(value, reviews) {
    const recent = value.displayJobs ?? (value.executions || []).slice(0, 5);
    const priority = [...reviews,...(value.executions || []).filter(job=>job.persistence && job.state!=='review_required')];
    const ids = new Set(priority.map(job => job.id));
    const displayed=[...priority,...recent.filter(job=>!ids.has(job.id))];
    const visible=new Set(displayed.map(job=>job.id));
    for(const job of value.executions||[]){
        if(job.shared && job.nativeTasks?.length && !visible.has(job.id)){
            displayed.push({...job,nativeTasks:job.nativeTasks.map(({summary,highlight,...task})=>task)});
            visible.add(job.id);
        }
    }
    return displayed;
}

// Status stays outside the message list. Explicit local recovery retries only
// an already accepted projection through the existing snapshot capability.
export function createNativeExecutionStatus({ container, api, viewId, notify, getSelection, getTopicId, subscribeSelection, subscribeHistory, ownerWindow, createObservedFrame, setInterruptTarget, onSharedProjectionSettled, onSharedRuntimeRecovered, onRetryInput, executePreparedShared, onLiveStreamPressure }) {
    if (!container || typeof api?.getNativeExecutionStatus !== 'function') return { dispose() {} };
    const document = container.ownerDocument;
    const sharedSessionView = createSharedSessionView(container, createObservedFrame, { api, setInterruptTarget, onLiveStreamPressure });
    const panel = document.createElement('details'); panel.className = 'native-sync-execution-status'; panel.hidden = true;
    const summary = document.createElement('summary'); summary.setAttribute('aria-live', 'polite');
    const local = document.createElement('p'), observed = document.createElement('p'), jobs = document.createElement('ul');
    const resultPanel = document.createElement('section'); resultPanel.hidden = true; resultPanel.className = 'native-sync-task-result';
    const resultStatus = document.createElement('p'), resultText = document.createElement('pre'), closeResult = document.createElement('button');
    resultStatus.setAttribute('role', 'status'); resultText.style.whiteSpace = 'pre-wrap'; resultText.style.overflowWrap = 'anywhere'; resultText.style.maxHeight = '40vh'; resultText.style.overflow = 'auto';
    closeResult.type = 'button'; closeResult.textContent = '关闭报告'; resultPanel.append(resultStatus, resultText, closeResult);
    const button = document.createElement('button'); button.type = 'button'; button.textContent = '核对云端状态';
    const refreshBar = document.createElement('div');
    refreshBar.className = 'native-sync-review-refresh';
    refreshBar.append(observed, button);
    panel.append(summary, local, refreshBar, jobs, resultPanel);
    container.before(panel);
    const responsibilities = !viewId && (api.manageCommitment || api.abandonSharedSend) ? agentCommitments(container,api,refresh) : null;
    const workbench = responsibilities?.dock;
    const reviewList = workbench?.ui.requests;
    const signedWork = job => job.responsibilityWork === true || workbench?.ui.isSigned(job);
    const routeReview = job => job.state === 'review_required' && workbench?.enabled() && workbench.ui.includes(job);
    const currentRows = () => [...jobs.children, ...Array.from(reviewList?.children || [])];
    function showFeedback(text) {
        observed.textContent = text;
        if (workbench?.enabled()) workbench.ui.feedback.textContent = text;
    }
    const recovery = document.createElement('section'); recovery.hidden = true;
    recovery.className = 'native-sync-local-recovery'; recovery.setAttribute('aria-live', 'polite');
    recovery.classList.add('vcp-ui-scope');
    const composer=container.parentElement?.querySelector('.chat-input-area');
    if(composer)composer.prepend(recovery);else container.after(recovery);
    let disposed = false, selection = null, generation = 0, resultGeneration = 0, view = null, historyTimer = null, taskTimer = null;
    const controls = executePreparedShared && createControlledWorkView({
        container, api, execute: executePreparedShared, refresh: () => query(true),
    });
    const stopRequests = new Set();
    const pendingAbandons = new Set();
    const currentTopic = () => {
        const item = getSelection();
        return item?.id && getTopicId() && ['agent', 'group'].includes(item.type) ? { ownerType: item.type, ownerId: item.id, topicId: getTopicId() } : null;
    };
    function settleSharedFlowlock(value) {
        if (viewId) return;
        Promise.resolve(ownerWindow?.flowlockManager?.handleSharedSessionStatus?.(value)).catch(error=>console.error('[NativeExecutionStatus] shared Flowlock status failed',error?.code||error?.message));
    }
    function addAbandonControls(row, scope, job) {
        const requestKey = JSON.stringify([key(scope), job.id, job.requestId]);
        row.dataset.abandonRequest = requestKey;
        const confirm = document.createElement('label'), check = document.createElement('input'), abandon = document.createElement('button');
        check.type = 'checkbox';
        confirm.append(check, document.createTextNode('我已核对可能的工具副作用，放弃此请求剩余工作'));
        abandon.type = 'button'; abandon.textContent = '确认放弃并解除暂停';
        const active = () => !disposed && row.isConnected && key(scope) === key(currentTopic()) &&
            (jobs.contains(row) || (reviewList?.contains(row) && workbench.canAct('release'))) &&
            view?.executions?.some(item => item.id === job.id && !signedWork(item) &&
                item.requestId === job.requestId && item.recovery?.evidenceVersion === job.recovery?.evidenceVersion && canRelease(view, item));
        const update = () => {
            check.disabled = pendingAbandons.has(requestKey);
            abandon.disabled = check.disabled || !check.checked;
        };
        check.addEventListener('change', update);
        abandon.addEventListener('click', async () => {
            if (!active() || !check.checked || pendingAbandons.has(requestKey)) return;
            if (workbench) workbench.ui.feedback.textContent = '';
            pendingAbandons.add(requestKey); update();
            const selectedAtSubmit = selection;
            try {
                const result = await api.abandonSharedSend({
                    descriptor: {itemType: scope.ownerType, itemId: scope.ownerId, topicId: scope.topicId},
                    requestId: job.requestId,
                    ...(['group-member-handoff-v1','group-member-handoff-v2'].includes(job.controlMode) ? {workId: job.id} : {}),
                    ...(job.recovery?.evidenceVersion && {evidenceVersion:job.recovery.evidenceVersion}),
                    confirmed: true,
                });
                if (result?.success !== true) throw Error(result?.error || 'WORK_REVIEW_UNCONFIRMED');
                if (disposed || selection !== selectedAtSubmit) return;
                await query(true, scope);
                // Require an authoritative re-read. A resolved IPC promise alone
                // cannot tell us that this Work, or the whole topic, is unblocked.
                if (disposed || selection !== selectedAtSubmit || view?.connection !== 'online' ||
                    view.freshness !== 'current') return;
                const confirmed = view.executions?.find(item => item.id === job.id && item.requestId === job.requestId);
                if (confirmed?.state === 'review_released') {
                    notify?.(view.executions.some(item => item.state === 'review_required')
                        ? '这笔请求已解除暂停，仍有其他请求待核对。'
                        : '已解除暂停，可以继续聊天。', 'success');
                }
            } catch (error) {
                if (selection === selectedAtSubmit && ['WORK_REVIEW_STALE','WORK_REVIEW_VERSION_REQUIRED'].includes(error.message)) {
                    await query(true,scope);
                    if (selection===selectedAtSubmit) showFeedback('核对依据已变化，请查看最新回执后重新确认。');
                } else if (selection === selectedAtSubmit && active()) showFeedback(error.message === 'WORK_CONTROL_FORBIDDEN'
                    ? '本机无权解除，请由原发起方核对。'
                    : '解除结果尚未确认，请先核对云端状态。' + (error.message || ''));
            } finally {
                pendingAbandons.delete(requestKey);
                const current = currentRows().find(item => item.dataset.abandonRequest === requestKey);
                if (current) {
                    const checkbox = current.querySelector('input[type="checkbox"]');
                    checkbox.checked = false; checkbox.disabled = false;
                    current.lastElementChild.disabled = true;
                }
            }
        });
        update(); row.append(confirm, abandon);
    }
    function render(value) {
        responsibilities?.update(value?.enabled ? value : null,selection);
        settleSharedFlowlock(value);
        sharedSessionView.update(value);
        controls?.update(value, selection);
        view = value;
        recovery.replaceChildren(); recovery.hidden = true;
        for (const saved of value?.localInputs || []) {
            const inputId=saved.inputId||saved.message?.id,content=saved.content??saved.message?.content??'';
            recovery.hidden = false;
            const row = document.createElement('p'), text = document.createElement('span');
            text.textContent = `${saved.projectionPending ? '消息已接收，正在恢复本机记录。' : saved.accepted ? '消息已接收，等待原请求恢复。' : saved.submissionUnconfirmed ? '消息已保存，提交结果尚未确认。' : '待发消息已保存在本机。'} ${content.slice(0,80)}${content.length>80?'…':''} `;
            row.append(text);
            const reason = saved.accepted || saved.submissionUnconfirmed ? null
                : saved.errorCode === 'MODEL_IMAGE_UNSUPPORTED' && saved.modelSaveRef
                    ? '此待发消息已绑定原模型。请选择支持图片的模型后重新发送。'
                    : inputFailureText.get(saved.errorCode);
            const detail = document.createElement('span');
            if (reason) { detail.textContent = reason + ' '; row.append(detail); }
            if (saved.projectionPending && typeof api.getNativeHistorySnapshot === 'function') {
                const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '重试恢复本机记录';
                retry.addEventListener('click', async () => {
                    const scope = value.topic;
                    if (disposed || key(scope) !== key(selection)) return;
                    retry.disabled = true;
                    let snapshot;
                    try { snapshot = await api.getNativeHistorySnapshot(scope.ownerId, scope.ownerType, scope.topicId); }
                    catch { snapshot = {success:false}; }
                    if (disposed) return;
                    const success = snapshot?.success !== false && Array.isArray(snapshot?.history)
                        && snapshot.history.some(message => message.id === inputId);
                    onSharedProjectionSettled?.({source:'native-sync-projection', requestId:inputId,
                        projectionState:success?'saved':'failed', ownerId:scope.ownerId, ownerType:scope.ownerType, topicId:scope.topicId});
                    if (key(scope) === key(selection)) await query(false, scope);
                    retry.disabled = false;
                });
                row.append(retry);
            } else if (!saved.accepted && inputId && typeof onRetryInput === 'function') {
                const retry=document.createElement('button');retry.type='button';retry.textContent='按原编号重试提交';
                retry.addEventListener('click', async () => {
                    const scope = value.topic;
                    if (disposed || key(scope) !== key(selection)) return;
                    retry.disabled = true;
                    try {
                        await onRetryInput({descriptor:{itemType:scope.ownerType,itemId:scope.ownerId,topicId:scope.topicId},inputId,modelSaveRef:saved.modelSaveRef,errorCode:saved.errorCode});
                        await query(true, scope);
                    } catch (error) {
                        if (disposed || key(scope) !== key(selection)) return;
                        detail.textContent = (error?.code === 'NETWORK_UNAVAILABLE'
                            ? '连接中断，提交结果尚未确认。'
                            : inputFailureText.get(error?.code) || '提交尚未完成，请核对状态后重试。') + ' ';
                        if (!detail.isConnected) row.insertBefore(detail, retry);
                        retry.disabled = false;
                    }
                });
                row.append(retry);
            } else if (!saved.accepted && saved.message) {
                const restore = document.createElement('button'); restore.type = 'button'; restore.textContent = '恢复到输入框';
                restore.addEventListener('click', () => { if (key(value.topic)!==key(selection)) return; ownerWindow?.dispatchEvent(new ownerWindow.CustomEvent('native-sync:restore-local-input',{detail:saved})); });
                row.append(restore);
            }
            recovery.append(row);
        }
        if (!value?.enabled) {
            jobs.replaceChildren(); reviewList?.replaceChildren(); clearResult();
            panel.hidden = !value?.degraded;
            if (value?.degraded) {
                summary.textContent = 'NativeSync 接入未完成';
                local.hidden = false;
                local.textContent = '同步尚未启动，请核对本机接入配置；此处不会重试提交消息。';
                observed.textContent = `原因：${value.degraded}`;
            }
            return;
        }
        const executions = value.executions || [];
        const reviews = executions.filter(job => job.state === 'review_required');
        const attention = reviews.filter(job => job.recovery?.requiresHuman !== false);
        const displayed = visibleJobs(value, reviews);
        const hasTasks = displayed.some(job => !routeReview(job) && job.nativeTasks?.length);
        const current = value.connection === 'online' && value.freshness === 'current';
        if (workbench && !attention.length) workbench.ui.feedback.textContent = '';
        const actionable = attention.find(job => !signedWork(job) && canRelease(value, job) && typeof api.abandonSharedSend === 'function');
        const needsAttention = executions.some(job => !routeReview(job) && !['completed','cancelled','review_released'].includes(job.state));
        panel.hidden = resultPanel.hidden && !value.otherReviews && !hasTasks && !displayed.some(job => !routeReview(job) && job.continuity?.observations?.length) && !needsAttention && !value.local?.pendingOperations &&
            !value.local?.blockedOperations && !value.local?.pendingLocalCommit;
        if (panel.hidden) panel.open = false;
        const network = value.connection === 'offline' ? ' · 离线' : !current ? ' · 暂未更新' : '';
        const responsibility = current && attention.length && !actionable
            ? (value.readOnly ? ' · 本机只读' : attention.every(job=>job.recovery?.canDiscuss)
                ? ' · 可继续文字对话' : attention.some(job => job.recovery?.ownerAvailable === false)
                ? ' · 需管理员核对' : ' · 需原发起方处理') : '';
        summary.textContent = '任务状态' + network +
            (attention.length ? ' · ' + attention.length + ' 项待核对' + responsibility :
                reviews.length ? ' · 工作室历史记录（普通聊天请新建话题）' : '');
        if (current && value.otherReviews) summary.textContent += ' · 同一助手另有 '+value.otherReviews+' 个话题待核对';
        local.textContent = localDeliveryText(value.local);
        local.hidden = !local.textContent;
        const reviewTarget = actionable || attention.find(routeReview);
        if (reviewTarget) {
            recovery.hidden = false;
            const notice = document.createElement('div');
            notice.className = 'native-sync-review-notice';
            if (routeReview(reviewTarget)) notice.dataset.workbench = 'true';
            const text = document.createElement('span');
            text.textContent = reviewReason(reviewTarget) + (reviewTarget.recovery?.canDiscuss
                ? '。可以继续文字对话，请勿重复提交原操作。' : '。此话题已暂停，请勿重复发送。');
            const open = document.createElement('button');
            open.type = 'button'; open.textContent = '查看并核对原请求';
            open.addEventListener('click', () => {
                if (!open.isConnected) return;
                if (routeReview(reviewTarget)) {
                    void workbench.openReview(reviewTarget.id);
                    return;
                }
                panel.open = true;
                const target = [...jobs.children].find(row => row.dataset.workId === reviewTarget.id);
                if (target === jobs.firstElementChild) panel.scrollTop = 0;
                else target?.scrollIntoView?.({ block: 'nearest' });
                target?.querySelector('input')?.focus({ preventScroll: true });
            });
            notice.append(text, open);
            recovery.append(notice);
        }
        const time = observedTime(value.observedAt);
        const last = time ? `上次云端记录时间：${time.toLocaleString('zh-CN', { hour12: false })}。` : '';
        observed.textContent = `${last}${current ? '云端状态已更新。' : '以下为最近已知记录，需要联网核对最新状态。'}${value.error?.code ? `（${value.error.code}）` : ''}`;
        // Preserve only the currently rendered view; disappearing items and Topic
        // changes naturally discard this temporary UI state.
        const positions = new Map([[jobs,0]]);
        if (reviewList) {
            positions.set(reviewList,0);
            for (const list of workbench.ui.evidence.values()) positions.set(list,0);
        }
        const findAll = selector => [...positions.keys()].flatMap(list => [...list.querySelectorAll(selector)]);
        const detailStates = new Map(findAll('details[data-native-sync-key]').map(item => [item.dataset.nativeSyncKey, item.open]));
        const focused = [...positions.keys()].some(list => list.contains(document.activeElement)) ? document.activeElement.dataset.nativeSyncFocusKey : null;
        function retainDetail(item, heading, identity) {
            const identityKey = JSON.stringify([key(value.topic), ...identity]);
            item.dataset.nativeSyncKey = identityKey; item.open = detailStates.get(identityKey) === true;
            heading.dataset.nativeSyncFocusKey = `${identityKey}:summary`;
        }
        // Keep a live confirmation connected while the same actionable Work is refreshed.
        const confirmations = new Map(currentRows().filter(item => item.dataset.confirmIdentity)
            .map(item => [item.dataset.confirmIdentity, item]));
        for (const job of displayed) {
            const target = routeReview(job) ? workbench.ui.evidence.get(job.id) || reviewList : jobs;
            const identity = !signedWork(job) && job.recovery?.requiresHuman !== false && canRelease(value, job)
                && typeof api.abandonSharedSend === 'function' && JSON.stringify([key(value.topic), job.id, job.requestId,
                    job.state, job.controlMode, job.errorCode, job.toolInvocations, job.continuity, job.recovery?.evidenceVersion, job.recovery?.evidence, job.nativeTasks]);
            const previous = confirmations.get(identity);
            const row = previous || document.createElement('li');
            row.dataset.workId = job.id;
            row.dataset.workState = job.state;
            const content = document.createDocumentFragment();
            const completed = job.responsibilityPhase ?
                (job.replyMessageId ? '复核通过 · 已交付' :
                    ({assent:'本人意愿已核对 · 以实际签署为准',review:'内部复核已完成',revise:'修订稿已保存 · 未发布',draft:'初稿已保存 · 未发布'})[job.responsibilityPhase]) :
                job.replyMessageId ? '回复已保存' : '主请求已结束';
            const state = job.errorCode==='UPSTREAM_RATE_WAIT' ? '上游限流，30 秒后核对并最多继续一次' :
                job.state==='failed' && job.errorCode==='UPSTREAM_INCOMPLETE' ? '答复未完成，可继续提问' :
                job.state==='failed' && job.errorCode==='EXECUTION_UNCONFIRMED' ? '回复未保存，上游结果未知，未重发' :
                job.persistence ? (job.persistence.state==='retrying'?'正在恢复':'恢复暂停') : job.state === 'completed' ? completed : labels[job.state] || `状态：${job.state}`;
            const created = observedTime(job.createdAt);
            const title = document.createElement('strong');
            const statusLabel = job.recovery?.kind === 'history' ? '工作室历史记录' :
                target === reviewList ? (signedWork(job) ? '长期责任' : '当前话题') + ' · ' + state : state;
            title.textContent = statusLabel + (created ? ' · ' + created.toLocaleString('zh-CN', { hour12: false }) : '');
            content.append(title);
            const lines = continuityLines(job,current);
            if (lines.length) {
                const section = document.createElement('section');
                section.className = 'work-continuity';
                section.setAttribute('aria-label','恢复进度');
                for (const line of lines) {
                    const text = document.createElement('p');
                    text.textContent = line;
                    section.append(text);
                }
                content.append(section);
            }
            if (job.state === 'review_required') {
                const reason = document.createElement('p');
                reason.textContent = reviewReason(job) + '。' + (signedWork(job)
                    ? '由责任签署人核对，不能作为普通请求放弃。' : reviewAdvice(value, job));
                content.append(reason);
                const tip = agentAdvice(job);
                if (tip) {
                    const guidance = document.createElement('p');
                    guidance.className = 'recovery-advice';
                    guidance.textContent = tip;
                    content.append(guidance);
                }
            }
            const info = document.createElement('details'), meta = document.createElement('summary');
            retainDetail(info, meta, [job.id, 'request']);
            meta.textContent = '请求详情';
            info.append(meta, document.createTextNode('请求 ' + (job.requestId || job.id) +
                (job.errorCode ? '（' + job.errorCode + '）' : '')));
            content.append(info);
            if (job.state !== 'review_required' && job.state !== 'review_released' && job.errorCode?.endsWith('REVIEW_REQUIRED')) {
                const review = document.createElement('p');
                review.textContent = job.reviewResolved ? '已记录人工核对；这不表示已撤回工具副作用或取消 AA。' : '工具是否已经生效仍需核对；取消请求不表示已撤回副作用。';
                content.append(review);
            }
            if (job.toolInvocations?.length) {
                const calls = document.createElement('details'), heading = document.createElement('summary');
                retainDetail(calls, heading, [job.id, 'tools']);
                heading.textContent = `工具调用 ${job.toolInvocations.length} 项`; calls.append(heading);
                const list = document.createElement('ul');
                const records = new Map((job.recovery?.evidence || []).map(row => [row.invocationId, row.host]));
                for (const call of job.toolInvocations) {
                    const item = document.createElement('li');
                    const receipt = { host_returned:'宿主记录已返回', host_error:'宿主记录报错', pending:'宿主记录未结束', unknown:'无可核实的宿主回执' }[records.get(call.invocationId)];
                    item.textContent = `${call.pluginName} · ${toolLabels[call.state] || call.state} · 调用 ${call.invocationId}`;
                    if (call.state === 'unknown' && receipt) item.textContent += ' · ' + receipt + '，实际影响仍需核对';
                    list.append(item);
                }
                calls.append(list); content.append(calls);
            }
            for (const task of job.nativeTasks || []) {
                const item = document.createElement('details'), heading = document.createElement('summary');
                retainDetail(item, heading, [job.id, 'task', task.nativeTaskId, task.invocationId, task.stepId || null]);
                item.className = 'native-sync-aa-task'; item.dataset.taskId = task.nativeTaskId; item.dataset.state = task.state;
                heading.textContent = `${taskLabels[task.state] || 'AA 状态待核对'} · ${task.agentBaseName}`; item.append(heading);
                const identity = document.createElement('p'); identity.textContent = `任务 ${task.nativeTaskId} · 调用 ${task.invocationId}${task.stepId && task.stepId !== job.id ? ` · 群聊步骤 ${task.stepId}` : ''}`; item.append(identity);
                if (task.summary && (task.highlight || task.archive !== 'verified')) { const preview = document.createElement('p'); preview.textContent = task.summary; item.append(preview); }
                if (task.reviewRequired) { const review = document.createElement('p'); review.textContent = task.reviewResolved ? '已人工核对；原生任务状态仍按上方记录显示。' : '需要在原生宿主核对任务与可能的工具副作用。'; item.append(review); }
                if (job.shared && !value.readOnly && value.connection === 'online' && task.stopAllowed === true && typeof api.stopNativeTask === 'function') {
                    const stop = document.createElement('button');
                    stop.type = 'button'; stop.textContent = '请求停止 AA';
                    stop.dataset.nativeSyncFocusKey = `${item.dataset.nativeSyncKey}:stop`;
                    const stopKey = stop.dataset.nativeSyncFocusKey;
                    stop.disabled = stopRequests.has(stopKey);
                    stop.addEventListener('click', async () => {
                        const scope = value.topic;
                        if (disposed || key(scope) !== key(selection) || !stop.isConnected || stopRequests.has(stopKey)) return;
                        stopRequests.add(stopKey);
                        stop.disabled = true;
                        try {
                            const response = await api.stopNativeTask({
                                descriptor: {itemType: scope.ownerType, itemId: scope.ownerId, topicId: scope.topicId},
                                workId: job.id, nativeTaskId: task.nativeTaskId,
                            });
                            if (response?.success !== true) throw Error(response?.error || 'NATIVE_TASK_STOP_FAILED');
                            if (!disposed && key(scope) === key(selection)) await query(true, scope);
                        } catch (error) {
                            if (!disposed && key(scope) === key(selection)) observed.textContent = `停止请求尚未确认（${error.message}）`;
                        } finally {
                            stopRequests.delete(stopKey);
                            const shown = findAll('button[data-native-sync-focus-key]').find(control => control.dataset.nativeSyncFocusKey === stopKey);
                            if (shown) shown.disabled = false;
                        }
                    });
                    item.append(stop);
                }
                if ((task.resultRef || (task.archive==='on-demand' && task.state==='unknown')) && typeof api.getNativeTaskResult === 'function') {
                    const read = document.createElement('button'); read.type = 'button'; read.textContent = task.archive==='on-demand'?'核验并查看报告':'查看已核对报告';
                    read.dataset.nativeSyncFocusKey = `${item.dataset.nativeSyncKey}:report`;
                    read.addEventListener('click', () => {
                        if (target !== jobs) { panel.hidden = false; panel.open = true; }
                        void showResult(job, task);
                    }); item.append(read);
                }
                content.append(item);
            }
            if (previous) {
                previous.firstElementChild.replaceChildren(content);
            } else if (identity) {
                row.dataset.confirmIdentity = identity;
                const description = document.createElement('div');
                description.append(content); row.append(description);
                addAbandonControls(row, value.topic, job);
            } else row.append(content);
            const position = positions.get(target);
            const at = target.children[position];
            if (row !== at) target.insertBefore(row, at || null);
            positions.set(target,position + 1);
        }
        for (const [list,used] of positions) {
            while (list.children.length > used) list.lastElementChild.remove();
        }
        if (!displayed.length) {
            const row = document.createElement('li'); row.textContent = value.freshness === 'unavailable' ? '尚无可核对的云端执行记录。' : '这次记录中没有云端执行任务。'; jobs.append(row);
        } else if (value.total > 5) {
            const row = document.createElement('li'); row.textContent = `显示 ${displayed.length} 项执行；执行记录共 ${value.total} 项${value.truncated ? '，本地仅保留最近 128 项状态' : ''}。`; jobs.append(row);
        }
        if (displayed.some(job => job.shared && job.nativeTasks?.some(task => ['accepted','running','waiting','cancelling'].includes(task.state)))) scheduleTaskRefresh();
        if (focused) findAll('[data-native-sync-focus-key]').find(item => item.dataset.nativeSyncFocusKey === focused)?.focus({ preventScroll: true });
    }
    function scheduleTaskRefresh() {
        if (taskTimer || disposed || !selection) return;
        const scope = selection;
        taskTimer = setTimeout(() => {
            taskTimer = null;
            if (key(scope) === key(selection)) void query(true, scope);
        }, 2000);
    }
    function clearResult() { resultGeneration += 1; resultPanel.hidden = true; resultStatus.textContent = ''; resultText.textContent = ''; }
    async function showResult(job, task) {
        const scope = selection, turn = ++resultGeneration;
        if (!scope) return;
        resultPanel.hidden = false; resultText.textContent = ''; resultStatus.textContent = '正在只读核对原生报告…';
        try {
            const result = await api.getNativeTaskResult(scope.ownerId, scope.ownerType, scope.topicId, job.id, task.nativeTaskId);
            if (disposed || turn !== resultGeneration || key(scope) !== key(selection)) return;
            if (result?.success === false) throw Error(result.error || 'NATIVE_TASK_RESULT_UNAVAILABLE');
            if (key(result?.topic) !== key(scope) || result.executionId !== job.id || result.task?.nativeTaskId !== task.nativeTaskId || typeof result.content !== 'string') throw Error('NATIVE_TASK_RESULT_MISMATCH');
            resultStatus.textContent = `原生报告已核对 · ${task.nativeTaskId} · 仅本次查看，不作为聊天消息。`;
            resultText.textContent = result.content;
        } catch (error) {
            if (!disposed && turn === resultGeneration && key(scope) === key(selection)) resultStatus.textContent = `报告暂不可核对，任务记录保留。（${error.message}）`;
        }
    }
    closeResult.addEventListener('click', clearResult);
    async function query(refresh, scope = selection) {
        if (disposed || !scope) return;
        const turn = ++generation;
        let result;
        try { result = await api.getNativeExecutionStatus(scope.ownerId, scope.ownerType, scope.topicId, viewId ? {viewId} : refresh); }
        catch { result = { success: false, error: 'EXECUTION_STATUS_UNAVAILABLE' }; }
        if (disposed || turn !== generation || key(scope) !== key(selection)) return;
        if (result?.success === false) {
            if (viewId && ['PAIR_REQUIRED','CORE_REMOTE_PAIR_REQUIRED','CORE_WORKSPACE_FORBIDDEN',
                'CORE_TOPIC_NOT_FOUND','CORE_CONVERSATION_DELETED'].includes(result.error)) {
                sharedSessionView.select(null);
                sharedSessionView.select(scope);
                render(null);
            } else if (result.error === 'TOPIC_NOT_ALLOWED' || result.error === 'INVALID_EXECUTION_TOPIC') render(null);
            else if (view) render({ ...view, freshness: observedTime(view.observedAt) ? 'last-known' : 'unavailable', connection: 'error', error: { code: result.error } });
        } else if (!result?.enabled || key(result.topic) === key(scope)) render(result);
    }
    async function refresh() {
        const scope = selection;
        if (viewId) return query(true, scope);
        await query(false, scope);
        if (!disposed && key(scope) === key(selection)) await query(true, scope);
    }
    function select() {
        const topic = currentTopic();
        if (key(topic) === key(selection)) return;
        sharedSessionView.select(topic);
        clearTimeout(taskTimer); taskTimer = null;
        panel.open = false;
        selection = topic; generation += 1; render(null);
        if (topic) void refresh();
    }
    const offSelection = subscribeSelection?.(select);
    const offHistory = subscribeHistory?.(() => {
        if (historyTimer || disposed) return;
        historyTimer = setTimeout(() => { historyTimer = null; void query(false); }, 100);
    });
    const offChange = api.onNativeExecutionStatusChanged?.(result => {
        if (result?.sharedRuntimeRecovered && !disposed) {
            onSharedRuntimeRecovered?.();
            void refresh();
            return;
        }
        if (result?.serverSession) {
            if (!disposed) {
                settleSharedFlowlock(result);
                sharedSessionView.update(result);
                if (key(result.topic) === key(selection) && result.serverSession.activity?.type === 'tool') scheduleTaskRefresh();
            }
            return;
        }
        if (disposed || !selection || key(result?.topic) !== key(selection)) return;
        // A topic notification without a status snapshot invalidates this view.
        if (result.enabled === undefined) { void query(false, selection); return; }
        generation += 1; render(result);
    });
    const recover = () => { void refresh(); };
    button.addEventListener('click', recover);
    ownerWindow?.addEventListener('focus', recover);
    ownerWindow?.addEventListener('online', recover);
    const localChanged=()=>{void query(false);};
    ownerWindow?.addEventListener('native-sync:local-input-changed',localChanged);
    const openMessageReport = async ({detail}) => {
        const scope = selection;
        if (!scope || disposed || typeof api.getNativeTaskResult !== 'function') return;
        const {messageId, taskId} = detail || {};
        if (typeof messageId !== 'string' || !/^aa-delegation-\d+-[a-f0-9]{8}$/.test(taskId || '')) return;
        const findJob = () => view?.executions?.find(job =>
            job.replyMessageId === messageId && job.nativeTasks?.some(task => task.nativeTaskId === taskId));
        if (!findJob()) await query(true, scope);
        if (disposed || key(scope) !== key(selection)) return;
        const job = findJob();
        const task = job?.nativeTasks.find(item => item.nativeTaskId === taskId);
        panel.hidden = false;
        panel.open = true;
        panel.scrollIntoView?.({block: 'nearest'});
        if (task?.resultRef) {
            await showResult(job, task);
        } else {
            clearResult();
            resultPanel.hidden = false;
            resultStatus.textContent = task ? '原生报告尚未可核对，请查看任务状态。' : '未找到此回复对应的原生报告。';
        }
    };
    container.addEventListener('native-sync:open-aa-report', openMessageReport);
    select();
    return {
        refresh,
        dispose() {
            disposed = true; generation += 1; clearTimeout(historyTimer); clearTimeout(taskTimer);
            offSelection?.(); offHistory?.(); offChange?.();
            if (viewId && selection) void api.getNativeExecutionStatus(selection.ownerId, selection.ownerType,
                selection.topicId, {viewId,detach:true}).catch(() => {});
            button.removeEventListener('click', recover);
            ownerWindow?.removeEventListener('focus', recover);
            ownerWindow?.removeEventListener('online', recover);
            ownerWindow?.removeEventListener('native-sync:local-input-changed',localChanged);
            container.removeEventListener('native-sync:open-aa-report', openMessageReport);
            closeResult.removeEventListener('click', clearResult); clearResult();
            responsibilities?.dispose();
            controls?.dispose();
            sharedSessionView.dispose();
            panel.remove(); recovery.remove();
        },
    };
}
