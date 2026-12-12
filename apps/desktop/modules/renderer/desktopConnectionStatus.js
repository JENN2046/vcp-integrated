import '../ui-system/lifecycle-scope.js';
import { mountButton } from '../uiux/generated/primitives/button.js';
import { mountStateDot } from '../uiux/generated/primitives/state-dot.js';
import { createStatusPanelFloating } from '../ui-system/conversation-status-panel/floating.js';
import { requestSettingsSection } from '../settings/extensions.js';

// One renderer projection of the existing Core and native status sources.
// It stores safe status metadata only; no settings, credentials or timers.
const projections = new WeakMap();
export function getDesktopConnectionProjection(win) {
    if (projections.has(win)) return projections.get(win);
    const api = win.chatAPI || win.utilityAPI || win.electronAPI || {};
    const Scope = win.VCPLifecycle?.LifecycleScope || globalThis.VCPLifecycle?.LifecycleScope;
    const scope = new Scope('desktop-connection-projection');
    const listeners = new Set();
    let current = { core: null, native: null };
    function accept(kind, value) {
        if (!scope.active || !value) return;
        const previous = current[kind];
        if (Number.isSafeInteger(previous?.revision)
            && Number.isSafeInteger(value.revision) && value.revision < previous.revision) return;
        current = { ...current, [kind]: value };
        for (const record of [...listeners]) {
            if (record.target?.isConnected) record.wasConnected = true;
            else if (record.wasConnected) { listeners.delete(record); continue; }
            record.listener(current);
        }
    }
    async function refresh({ core = true, native = true } = {}) {
        const jobs = [];
        if (core && api.getNativeSyncDesktopStatus) jobs.push(
            Promise.resolve().then(() => api.getNativeSyncDesktopStatus()).then(result => {
                if (result?.connection) accept('core', result.connection);
                else if (result?.success && result.mode === 'integrated') accept('core', { state: 'local' });
            }).catch(() => {}));
        if (native && api.getNativeConnectionStatus) jobs.push(
            Promise.resolve().then(() => api.getNativeConnectionStatus())
                .then(value => accept('native', value)).catch(() => {}));
        await Promise.all(jobs);
        return current;
    }
    const owner = {
        scope, get: () => current, refresh,
        acceptCore: value => accept('core', value),
        acceptNative: value => accept('native', value),
        subscribe(listener, { target = null } = {}) {
            const record = { listener, target, wasConnected: Boolean(target?.isConnected) };
            listeners.add(record); listener(current);
            return () => listeners.delete(record);
        },
        async dispose() {
            projections.delete(win);
            listeners.clear();
            await scope.dispose('window-closed');
        },
    };
    projections.set(win, owner);
    for (const [method, kind] of [['onCoreConnectionStatus', 'core'], ['onNativeConnectionStatus', 'native']]) {
        if (typeof api[method] === 'function') {
            const off = api[method](value => accept(kind, value));
            if (typeof off === 'function') scope.own(off, method, 'ipc-subscription');
        }
    }
    // Network changes can occur without a sleep/wake cycle. Let the main
    // process check the current sockets, never pass settings or credentials.
    if (win.navigator?.platform?.startsWith('Mac') && api.applyNativeConnections) {
        scope.listen(win, 'online', () => {
            void api.applyNativeConnections('network-restored').catch(() => {});
        });
    }
    scope.listen(win, 'beforeunload', () => { void owner.dispose(); });
    scope.listen(win.document, 'modal-visibility-changed', event => {
        if (event.detail?.modalId === 'globalSettingsModal' && event.detail.active === false) {
            for (const input of win.document.querySelectorAll('[data-vcp-connection-secret]')) input.value = '';
        }
    });
    // Subscribe before reading: revisions reject a late read after a newer push.
    owner.ready = refresh();
    return owner;
}

export function coreConnectionPresentation(core) {
    if (!core) return { health: 'unknown', text: '状态待确认', state: 'unknown' };
    const state = core.state || (core.authenticated ? 'connected' : core.configured ? 'offline' : 'unconfigured');
    if (state === 'local') return { health: 'healthy', text: '本地 Core', state };
    if (state === 'connected') {
        const readOnly = core.read && !core.config;
        const observing = core.observation === 'reconnecting' || core.observation === 'connecting';
        return { health: observing ? 'attention' : 'healthy', state,
            text: (readOnly ? '已连接 · 只读权限' : core.config ? '已连接 · 可修改配置' : '已连接 · 权限待确认')
                + (observing ? ' · 观察流正在恢复' : '') };
    }
    const labels = {
        unconfigured: '尚未配置', connecting: '正在连接', offline: '无法连接',
        pair_required: '需要重新配对', forbidden: '访问权限不足', error: '连接异常',
    };
    return { state, text: labels[state] || '状态待确认',
        health: ['offline', 'pair_required', 'forbidden', 'error'].includes(state) ? 'error'
            : ['connecting'].includes(state) ? 'attention' : 'unknown' };
}

export function nativeConnectionPresentation(channel) {
    if (!channel) return { health: 'unknown', text: '状态待确认' };
    if (channel.state === 'draining') return {
        health: 'attention', text: '正在关闭，等待已有任务结束',
    };
    if (channel.error === 'NATIVE_CONNECTION_STOP_FAILED') return {
        health: 'attention', text: '停止失败，本机服务尚未确认关闭',
    };
    if (channel.needsApply || channel.state === 'pending_apply') return {
        health: 'attention',
        text: (channel.enabled === false ? '关闭尚未应用' : '设置已保存，尚未应用')
            + (channel.activeConnected ? ' · 旧连接仍在运行' : ''),
    };
    if (channel.connected) return { health: 'healthy', text: '已连接' };
    const requested = channel.requested ?? (channel.enabled && channel.configured);
    if (!requested || channel.state === 'disabled') return { health: 'neutral', text: '未启用' };
    const labels = {
        unconfigured: '已启用，待配置', stopped: '尚未连接', connecting: '连接中',
        reconnecting: '正在重连', error: '连接失败',
    };
    const errors = { PAIR_REQUIRED: '需要重新配对', CORE_REMOTE_PAIR_REQUIRED: '需要配对',
        CORE_WS_FORBIDDEN: '未授权', WS_TICKET_UNSUPPORTED: '服务器版本不支持',
        CORE_DATABASE_IDENTITY_MISMATCH: '数据身份冲突', CORE_WS_CONNECTION_REPLACED: '连接已被接替', NETWORK_UNAVAILABLE: '暂时无法连接',
        CORE_REMOTE_KEYRING_REQUIRED: '系统密钥环不可用',
        NATIVE_WS_URL_INVALID: 'WebSocket 地址无效', NATIVE_CONNECTION_TIMEOUT: '连接超时',
        NATIVE_DISTRIBUTED_START_FAILED: '本机服务启动失败' };
    return { health: 'attention', text: (channel.error ? '未连接 · ' + (errors[channel.error] || labels[channel.state] || '连接失败') : labels[channel.state] || '状态待确认') + (channel.running ? ' · 本机服务运行中' : '') };
}

export function connectionPresentation(snapshot = {}) {
    const core = coreConnectionPresentation(snapshot.core);
    const notification = nativeConnectionPresentation(snapshot.native?.notification);
    const distributed = nativeConnectionPresentation(snapshot.native?.distributed);
    const health = core.health === 'error' ? 'error'
        : [core, notification, distributed].some(row => row.health === 'attention') ? 'attention'
            : snapshot.native?.success === false && (!snapshot.native.notification || !snapshot.native.distributed) ? 'unknown'
                : core.health === 'healthy' ? 'healthy' : 'unknown';
    return { health, core, notification, distributed };
}

export function openDesktopConnectionSettings(doc) {
    requestSettingsSection('server-connection');
    doc.getElementById('globalSettingsBtn')?.click();
}

export function mountDesktopConnectionStatus(win = window) {
    const doc = win.document, anchor = doc.getElementById('desktopConnectionButton');
    if (!anchor || anchor.dataset.connectionMounted === 'true') return;
    anchor.dataset.connectionMounted = 'true'; anchor.hidden = false;
    const projection = getDesktopConnectionProjection(win);
    const scope = projection.scope.child('main-connection-entry');
    const portal = doc.createElement('div');
    portal.className = 'zc-scope vcp-ui-scope zc-portal';
    portal.dataset.desktopConnectionPortal = 'true';
    doc.body.appendChild(portal);
    scope.own(() => portal.remove(), 'connection-portal', 'ui-presentation');
    const floating = createStatusPanelFloating({ doc, win, portal });
    scope.own(() => floating.dispose(), 'diagnostic-popover', 'ui-presentation');
    mountButton(anchor, { variant: 'ghost', size: 'sm' }, scope);
    const dotHost = doc.getElementById('desktopConnectionDot');
    const dot = mountStateDot(dotHost, { state: 'done', size: 9 }, scope);
    const notice = doc.getElementById('desktopPairingNotice');
    const repair = doc.getElementById('desktopPairingRepair');
    const dismiss = doc.getElementById('desktopPairingDismiss');
    mountButton(repair, { variant: 'primary', size: 'sm' }, scope);
    mountButton(dismiss, { variant: 'ghost', size: 'sm' }, scope);
    let popup = null, dismissedPairing = false, latest = projection.get();

    function close({ focus = false } = {}) {
        if (popup) floating.closePopover(popup);
        popup = null;
        anchor.setAttribute('aria-expanded', 'false');
        if (focus) anchor.focus();
    }
    function openSettings() {
        close();
        openDesktopConnectionSettings(doc);
    }
    function render() {
        const view = connectionPresentation(latest);
        anchor.dataset.health = view.health;
        dotHost.dataset.health = view.health;
        dot.setState(view.health === 'error' ? 'error' : view.health === 'attention' ? 'warning' : 'done');
        anchor.setAttribute('aria-label', '连接状态。Core：' + view.core.text
            + '；服务器通知：' + view.notification.text + '；本机工具远程通道：' + view.distributed.text);
        anchor.title = 'Core：' + view.core.text + ' · 点击查看连接状态';
        if (view.core.state !== 'pair_required') dismissedPairing = false;
        notice.hidden = view.core.state !== 'pair_required' || dismissedPairing;
        const set = (id, text) => {
            const node = doc.getElementById(id);
            if (node) node.textContent = text;
        };
        let server = '';
        try { server = latest.core?.origin ? new URL(latest.core.origin).host : ''; } catch {}
        set('desktopCoreConnectionStatus', view.core.text + (server ? ' · ' + server : ''));
        const shortLabel = { pair_required: '需配对', offline: '离线', forbidden: '权限不足', error: '连接异常',
            connecting: '连接中', unconfigured: '未连接' }[view.core.state]
            || (view.health === 'attention' ? '部分未连接' : view.health === 'unknown' ? '待确认' : '');
        const label = doc.getElementById('desktopConnectionLabel');
        if (label) { label.textContent = shortLabel; label.hidden = !shortLabel; }
        set('desktopNotificationConnectionStatus', view.notification.text);
        set('desktopToolsConnectionStatus', view.distributed.text);
        const observed = latest.core?.observedAt && new Date(latest.core.observedAt);
        const time = observed && Number.isFinite(observed.getTime()) ? observed.toLocaleString() : '尚无远程观测时间';
        set('desktopConnectionObservedAt', 'Core 最近确认：' + time + '。');
    }
    function open() {
        if (popup) { close(); return; }
        const node = doc.createElement('section');
        node.id = 'desktopConnectionPopover';
        node.className = 'desktop-connection-popover';
        node.setAttribute('role', 'dialog');
        node.setAttribute('aria-labelledby', 'desktopConnectionHeading');
        node.tabIndex = -1;
        const heading = doc.createElement('h2');
        heading.id = 'desktopConnectionHeading'; heading.textContent = '连接状态';
        const rows = doc.createElement('dl');
        for (const [label, id] of [
            ['Core', 'desktopCoreConnectionStatus'],
            ['服务器通知', 'desktopNotificationConnectionStatus'],
            ['本机工具远程通道', 'desktopToolsConnectionStatus'],
        ]) {
            const row = doc.createElement('div');
            const term = doc.createElement('dt'); term.textContent = label;
            const description = doc.createElement('dd'); description.id = id;
            row.append(term, description); rows.append(row);
        }
        const observed = doc.createElement('p'); observed.id = 'desktopConnectionObservedAt';
        const actions = doc.createElement('div'); actions.className = 'desktop-connection-actions';
        const settings = doc.createElement('button');
        settings.type = 'button'; settings.id = 'desktopConnectionSettings'; settings.textContent = '连接设置';
        const refresh = doc.createElement('button');
        refresh.type = 'button'; refresh.id = 'desktopConnectionRefresh'; refresh.textContent = '刷新状态';
        actions.append(settings, refresh); node.append(heading, rows, observed, actions);
        const popupScope = scope.child('connection-diagnostic');
        mountButton(settings, { variant: 'primary', size: 'sm' }, popupScope);
        mountButton(refresh, { variant: 'outline', size: 'sm' }, popupScope);
        popupScope.listen(settings, 'click', openSettings);
        popupScope.listen(refresh, 'click', async () => {
            refresh.disabled = true;
            try { await projection.refresh(); } finally { if (popupScope.active) refresh.disabled = false; }
        });
        popup = floating.openPopover(node, anchor, { onClose() {
            popup = null; anchor.setAttribute('aria-expanded', 'false');
            void popupScope.dispose('popover-closed');
        } });
        anchor.setAttribute('aria-expanded', 'true');
        render(); node.focus();
    }
    scope.listen(anchor, 'click', open);
    scope.listen(repair, 'click', openSettings);
    scope.listen(dismiss, 'click', () => { dismissedPairing = true; render(); anchor.focus(); });
    scope.listen(doc, 'keydown', event => {
        if (event.key === 'Escape' && popup) { event.preventDefault(); close({ focus: true }); }
    });
    scope.listen(win, 'resize', () => close());
    scope.own(projection.subscribe(value => { latest = value; render(); }), 'status-projection', 'ui-subscription');
    scope.own(() => { anchor.hidden = true; notice.hidden = true; delete anchor.dataset.connectionMounted; });
    return { projection, close, dispose: () => scope.dispose('connection-entry-unmounted') };
}
