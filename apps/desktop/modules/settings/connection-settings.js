import { text, switchField } from './schema/kernel.js';
import { renderSchemaField } from './render/field-renderer.js';
import { getSaveCoordinator } from '../ui-system/settings/save-coordinator.js';
import { requestSettingsSection } from './extensions.js';

const owners = new WeakMap();
const opened = new WeakSet();
export function configureConnectionSettings({ windowRef = globalThis.window, settings } = {}) {
    if (windowRef && settings) owners.set(windowRef, settings);
}
export async function openConnectionSettingsIfUnconfigured({ windowRef = globalThis.window, open } = {}) {
    if (!windowRef || opened.has(windowRef)) return false;
    const api = windowRef.chatAPI || windowRef.electronAPI;
    if (!api?.getNativeSyncDesktopStatus) return false;
    const status = await api.getNativeSyncDesktopStatus();
    const settings = owners.get(windowRef)?.get?.() || {};
    if (status?.connection?.configured !== false || settings.vcpServerUrl || settings.vcpLogUrl) return false;
    opened.add(windowRef);
    requestSettingsSection('server-connection');
    open?.();
    return true;
}

const errors = {
    CORE_REMOTE_PAIR_REQUIRED: '请输入服务器提供的一次性配对码。',
    PAIR_REQUIRED: '设备授权已失效或被撤销，请输入新的配对码重新配对。',
    INVALID_PAIRING: '配对码无效、已使用或已过期，请取得新的配对码。',
    INVALID_CORE_CONNECTION: '请输入有效的服务器根地址和配对码。',
    CORE_CONNECTION_BUSY: '连接正在更新，请稍候再试。',
    CORE_REMOTE_DEVICE_INVALID: '设备凭据不可用，请输入新的配对码重新连接。',
    CORE_REMOTE_KEYRING_REQUIRED: '系统凭据存储不可用，请解锁系统密钥环后重试。',
    CORE_REMOTE_HTTPS_ORIGIN_REQUIRED: '请输入 HTTPS 服务器根地址，例如 https://vcp.example.com。',
    CORE_CONNECTION_SEPARATE_PROFILE_REQUIRED: '当前客户端已绑定另一台服务器。原连接已保留；连接其他服务器需要独立的客户端资料。',
    CORE_DATABASE_IDENTITY_MISMATCH: '服务器数据身份与原连接不同，原连接资料已保留。',
    CORE_WORKSPACE_FORBIDDEN: '当前设备没有这项权限，请在服务器确认设备授权。',
    NETWORK_UNAVAILABLE: '无法连接服务器，请检查地址和网络后重试。',
    SETTINGS_CONFLICT: '设置已被其他操作更新，请刷新后重新应用。',
    NATIVE_CONNECTIONS_BUSY: '设置已保存；本机工具正在运行，暂未切换。请稍后再次应用。',
};
function failureText(result, fallback = '操作未完成，请检查连接后重试。') {
    return errors[result?.code || result?.error] || fallback;
}
function apiFor(doc) { return doc.defaultView?.chatAPI || doc.defaultView?.electronAPI; }
function panelFor(doc, id) {
    const panel = doc.createElement('div');
    panel.id = id;
    panel.dataset.vcpConnectionEditor = 'true';
    return panel;
}
function inputField(doc, id, label, { type = 'text', placeholder = '', hint, checked } = {}) {
    const descriptor = type === 'checkbox'
        ? switchField(id, { label, save: false })
        : text(id, { label, inputType: type, placeholder, hint, stacked: true, save: false });
    const row = renderSchemaField(doc, descriptor, { sectionKey: 'server-connection' });
    const input = row.querySelector('input');
    input.dataset.vcpConnectionDraft = 'true';
    if (type === 'checkbox') input.checked = checked === true;
    if (type === 'password') input.autocomplete = 'new-password';
    return { row, input };
}
function statusLine(doc, id, initial) {
    const node = doc.createElement('p');
    node.id = id;
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    node.textContent = initial;
    return node;
}
function actionButton(doc, id, label, variant = 'primary') {
    const button = doc.createElement('button');
    button.id = id;
    button.type = 'button';
    button.className = 'vcp-uiux-button button sm ' + variant;
    button.style.cssText = 'width:auto;flex:0 0 auto';
    button.textContent = label;
    return button;
}
function actionRow(doc, ...buttons) {
    const row = doc.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:12px 0';
    row.append(...buttons);
    return row;
}
function busyPanel(panel, busy) {
    panel.setAttribute('aria-busy', String(busy));
    for (const control of panel.querySelectorAll('input,button')) {
        if (busy) {
            control.dataset.connectionWasDisabled = String(control.disabled);
            control.disabled = true;
        } else {
            control.disabled = control.dataset.connectionWasDisabled === 'true';
            delete control.dataset.connectionWasDisabled;
        }
    }
}
function dispatch(doc, name, detail) {
    const view = doc.defaultView;
    view?.dispatchEvent(new view.CustomEvent(name, { detail }));
}

export function buildCoreConnectionPanel(doc) {
    const panel = panelFor(doc, 'coreConnectionControls');
    const address = inputField(doc, 'coreServerUrl', '服务器地址', {
        type: 'url', placeholder: 'https://vcp.example.com', hint: '正式会话由这台服务器保存。',
    });
    const pairing = inputField(doc, 'corePairCode', '一次性配对码', {
        type: 'password', placeholder: '首次连接或重新配对时填写',
        hint: '已配对的设备可留空，直接重新连接。',
    });
    pairing.input.autocomplete = 'one-time-code';
    const connect = actionButton(doc, 'coreConnectionConnect', '连接');
    const refresh = actionButton(doc, 'coreConnectionRefresh', '刷新状态', 'outline');
    const status = statusLine(doc, 'coreConnectionStatus', '正在读取连接状态…');
    const permissions = statusLine(doc, 'coreConnectionPermissions', '');
    panel.append(address.row, pairing.row, actionRow(doc, connect, refresh), status, permissions);
    let connection = null, dirtyAddress = false, busy = false;
    address.input.addEventListener('input', () => { dirtyAddress = true; });
    function show(value, fill = false) {
        if (!value) {
            panel.dataset.connectionState = 'unavailable';
            status.textContent = '连接状态暂不可用。';
            return;
        }
        connection = value;
        if (fill && !dirtyAddress) address.input.value = value.origin || '';
        connect.textContent = value.configured ? '重新连接 / 配对' : '连接';
        panel.dataset.connectionState = value.authenticated ? 'connected' : value.configured ? 'disconnected' : 'unconfigured';
        status.textContent = value.authenticated ? '已连接 · ' + value.origin
            : value.configured ? '尚未连接 · ' + value.origin : '尚未连接服务器。';
        if (value.error) status.textContent += ' ' + failureText(value);
        permissions.textContent = value.authenticated
            ? value.config ? '可以查看会话，并修改会话配置。'
                : value.read ? '可以查看会话；当前设备没有配置修改权限。' : '当前设备权限未确认。'
            : '';
    }
    async function refreshStatus() {
        if (busy) return;
        const api = apiFor(doc);
        if (!api?.getNativeSyncDesktopStatus) { show(null); return; }
        busy = true; busyPanel(panel, true);
        try { show((await api.getNativeSyncDesktopStatus())?.connection, true); }
        catch { show(null); }
        finally { busy = false; busyPanel(panel, false); }
    }
    connect.addEventListener('click', async () => {
        if (busy) return;
        const api = apiFor(doc);
        if (!api?.configureCoreConnection) { status.textContent = '连接功能尚未就绪。'; return; }
        const origin = address.input.value.trim();
        if (!origin) { status.textContent = '请填写服务器地址。'; address.input.focus(); return; }
        const pairCode = pairing.input.value.trim();
        pairing.input.value = '';
        busy = true; busyPanel(panel, true);
        panel.dataset.connectionState = 'connecting';
        status.textContent = '正在连接并确认设备权限…';
        try {
            const result = await api.configureCoreConnection({ origin, pairCode });
            show(result?.connection);
            if (!result?.success) {
                panel.dataset.connectionState = 'error';
                status.textContent = failureText(result);
                if (connection?.origin && connection.origin !== origin) status.textContent += ' 原服务器：' + connection.origin;
            } else {
                dirtyAddress = false;
                if (connection?.origin) address.input.value = connection.origin;
                if (result.restartRequired) {
                    panel.dataset.connectionState = 'restart-required';
                    status.textContent = '连接信息已保存，请重启客户端生效。';
                }
                doc.getElementById('nativeConnectionControls')?.dispatchEvent(
                    new doc.defaultView.CustomEvent('core-connection-applied', { detail: connection }));
            }
        } catch (error) {
            panel.dataset.connectionState = 'error';
            status.textContent = failureText(error);
        } finally { busy = false; busyPanel(panel, false); }
    });
    refresh.addEventListener('click', refreshStatus);
    void refreshStatus();
    return panel;
}

function normalizeNativeServerAddress(doc, value) {
    const raw = String(value ?? '').trim();
    return doc.defaultView?.vcpServerRoutes?.normalizeVcpServerUrl(raw) || raw;
}
function parseConnectionUrl(value) {
    try { return new URL(value); } catch { throw Error('INVALID_CONNECTION_URL'); }
}
export function deriveWebSocketAddress(origin) {
    if (!origin) return '';
    const url = parseConnectionUrl(origin);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password) throw Error('INVALID_CONNECTION_URL');
    return (['https:', 'wss:'].includes(url.protocol) ? 'wss://' : 'ws://') + url.host;
}
function explicitWebSocketAddress(value) {
    if (!value.trim()) return '';
    const url = parseConnectionUrl(value.trim());
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw Error('INVALID_CONNECTION_URL');
    }
    url.protocol = ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:';
    return url.href.replace(/\/$/, '');
}
const stateLabels = {
    disabled: '已关闭', unconfigured: '未配置完整', stopped: '未连接', connecting: '连接中',
    open: '已连接', reconnecting: '正在重连', error: '连接失败', pending_apply: '已保存，尚未应用',
};
function connectionText(label, value) {
    if (!value) return label + '：状态暂不可用';
    const state = value.connected ? 'open' : value.state;
    let result = label + '：' + (stateLabels[state] || '状态待确认');
    if (value.needsApply && value.activeConnected) result += '（旧连接仍在运行）';
    return result;
}

export function buildNativeConnectionPanel(doc) {
    const panel = panelFor(doc, 'nativeConnectionControls');
    const notifications = inputField(doc, 'enableVcpNotifications', '接收服务器通知', { type: 'checkbox' });
    const tools = inputField(doc, 'enableDistributedServer', '允许这台电脑提供本机工具', { type: 'checkbox' });
    const key = inputField(doc, 'vcpLogKey', '原生 WebSocket Key', {
        type: 'password', placeholder: '首次启用时填写', hint: '通知和本机工具共用此 Key；留空保留已保存的值。',
    });
    const sameServer = inputField(doc, 'nativeWsUseSameServer', '与 Core 使用同一服务器地址', { type: 'checkbox', checked: true });
    const address = inputField(doc, 'vcpLogUrl', 'WebSocket 地址覆盖', { type: 'url', placeholder: 'wss://vcp.example.com' });
    const nativeUrl = inputField(doc, 'vcpServerUrl', '原生 VCP 服务器根地址', {
        type: 'url', placeholder: '例如 http://localhost:5890（不填 /v1）',
        hint: '仅直接使用原生 VCP 服务时需要；Core 会话无需重复填写。',
    });
    const nativeKey = inputField(doc, 'vcpApiKey', 'VCP API Key', { type: 'password', placeholder: '留空保留已保存的值' });
    const fileKey = inputField(doc, 'fileKey', 'VCP 文件 / 图床密码', { type: 'password', placeholder: '留空保留已保存的值' });
    const details = doc.createElement('details');
    details.id = 'nativeConnectionAdvanced'; details.className = 'vcp-settings-disclosure';
    const summary = doc.createElement('summary');
    summary.className = 'vcp-settings-disclosure-summary';
    summary.textContent = '高级：地址覆盖与原生服务配置';
    details.append(summary, sameServer.row, address.row, nativeUrl.row, nativeKey.row, fileKey.row);
    const preview = statusLine(doc, 'nativeConnectionAddress', '连接地址待确认。');
    const apply = actionButton(doc, 'nativeConnectionApply', '保存并应用');
    const refresh = actionButton(doc, 'nativeConnectionRefresh', '刷新状态', 'outline');
    const status = statusLine(doc, 'nativeConnectionStatus', '正在读取原生连接状态…');
    const notificationStatus = statusLine(doc, 'nativeNotificationStatus', '');
    const toolStatus = statusLine(doc, 'nativeToolsStatus', '');
    panel.append(notifications.row, tools.row, key.row, preview, details,
        actionRow(doc, apply, refresh), status, notificationStatus, toolStatus);
    let currentCore = null, nativeStatus = null, dirty = false, busy = false;
    function updateAddress() {
        address.input.disabled = sameServer.input.checked || busy;
        address.row.hidden = sameServer.input.checked;
        let derived = '';
        try { derived = deriveWebSocketAddress(currentCore?.origin || normalizeNativeServerAddress(doc, nativeUrl.input.value)); } catch {}
        preview.textContent = '连接地址：' + (sameServer.input.checked ? derived || '连接 Core 或填写原生服务器地址后自动使用'
            : address.input.value.trim() || '请填写高级地址覆盖');
    }
    function show(value) {
        nativeStatus = value;
        notificationStatus.textContent = connectionText('通知', value?.notification);
        toolStatus.textContent = connectionText('本机工具', value?.distributed);
        key.input.placeholder = value?.keyConfigured ? '已配置，留空保留；填写新 Key 可更新' : '首次启用时填写';
        panel.dataset.connectionState = value?.needsApply ? 'pending_apply'
            : value?.success === false ? 'error' : 'ready';
    }
    async function refreshStatus() {
        if (busy) return;
        const api = apiFor(doc);
        if (!api?.getNativeConnectionStatus || !api?.loadSettings) {
            status.textContent = '原生连接功能尚未就绪。'; return;
        }
        busy = true; busyPanel(panel, true);
        try {
            const [value, settings, core] = await Promise.all([
                api.getNativeConnectionStatus(), api.loadSettings(), api.getNativeSyncDesktopStatus?.(),
            ]);
            currentCore = core?.connection || currentCore;
            show(value);
            if (!dirty) {
                const configured = value?.keyConfigured === true;
                notifications.input.checked = settings.enableVcpNotifications === true
                    || (configured && settings.enableVcpNotifications !== false);
                tools.input.checked = settings.enableDistributedServer === true;
                nativeUrl.input.value = settings.vcpServerUrl || '';
                address.input.value = settings.vcpLogUrl || '';
                let derived = '';
                try { derived = deriveWebSocketAddress(currentCore?.origin || normalizeNativeServerAddress(doc, settings.vcpServerUrl)); } catch {}
                sameServer.input.checked = !settings.vcpLogUrl || Boolean(derived && explicitWebSocketAddress(settings.vcpLogUrl) === derived);
            }
            status.textContent = value?.needsApply ? '设置已保存，等待应用。' : '连接状态已更新。修改后请点击“保存并应用”。';
        } catch { status.textContent = '无法读取原生连接状态，请重试。'; }
        finally { busy = false; busyPanel(panel, false); updateAddress(); }
    }
    panel.addEventListener('input', () => { dirty = true; status.textContent = '连接修改尚未应用。'; updateAddress(); });
    panel.addEventListener('change', () => { dirty = true; status.textContent = '连接修改尚未应用。'; updateAddress(); });
    panel.addEventListener('core-connection-applied', event => { currentCore = event.detail; updateAddress(); });
    apply.addEventListener('click', async () => {
        if (busy) return;
        const api = apiFor(doc);
        if (!api?.saveSettings || !api?.applyNativeConnections) { status.textContent = '原生连接功能尚未就绪。'; return; }
        busy = true; busyPanel(panel, true);
        status.textContent = '正在保存连接设置…';
        let settingsSaved = false;
        try {
            const [settings, core] = await Promise.all([api.loadSettings(), api.getNativeSyncDesktopStatus?.()]);
            if (settings?.error) throw Error('SETTINGS_UNAVAILABLE');
            currentCore = core?.connection || currentCore;
            const origin = normalizeNativeServerAddress(doc, nativeUrl.input.value);
            const wsUrl = sameServer.input.checked ? deriveWebSocketAddress(currentCore?.origin || origin)
                : explicitWebSocketAddress(address.input.value);
            const enabled = notifications.input.checked || tools.input.checked;
            if (enabled && !wsUrl) { status.textContent = '请先连接 Core，或在高级选项中填写服务器地址。'; return; }
            if (enabled && !key.input.value.trim() && !settings.vcpLogKey) { status.textContent = '首次启用通知或本机工具，请填写原生 WebSocket Key。'; return; }
            const patch = {
                enableVcpNotifications: notifications.input.checked,
                enableDistributedServer: tools.input.checked,
                vcpLogUrl: wsUrl,
                vcpServerUrl: origin,
            };
            for (const [name, input] of [['vcpLogKey', key.input], ['vcpApiKey', nativeKey.input], ['fileKey', fileKey.input]]) {
                if (input.value.trim()) patch[name] = input.value.trim();
            }
            const coordinator = getSaveCoordinator(panel.closest('form'));
            const saved = coordinator
                ? await coordinator.savePatch(patch, { owner: 'native-connections', expectedRevision: settings.__vcpSettingsRevision })
                : await api.saveSettings({ __vcpSettingsPatch: patch, expectedRevision: settings.__vcpSettingsRevision });
            if (!saved?.success) {
                status.textContent = failureText(saved, '连接设置未保存，请重试。');
                panel.dataset.connectionState = 'error';
                return;
            }
            settingsSaved = true;
            const owner = owners.get(doc.defaultView);
            owner?.replace?.({ ...patch, ...(saved.currentRevision !== undefined && { __vcpSettingsRevision: saved.currentRevision }) });
            dispatch(doc, 'global-settings-updated', {
                settings: owner?.get?.() || { ...settings, ...patch }, source: 'connection-settings-save',
            });
            key.input.value = ''; nativeKey.input.value = ''; fileKey.input.value = '';
            dirty = false;
            status.textContent = '连接设置已保存，正在应用…';
            const result = await api.applyNativeConnections();
            show(result);
            status.textContent = result?.restartRequired ? '连接设置已保存，请重启客户端生效。'
                : !result?.success ? failureText(result, '连接设置已保存，但应用失败。请刷新状态后重试。')
                    : [result.notification, result.distributed].some(value => value?.enabled && !value.connected)
                        ? '连接设置已保存；请查看下方各连接的实际状态。'
                        : '连接设置已保存并应用。';
        } catch (error) {
            status.textContent = error.message === 'INVALID_CONNECTION_URL' ? '服务器地址格式不正确，请检查地址。'
                : failureText(error, settingsSaved ? '连接设置已保存，但连接应用失败。请刷新状态后重试。'
                    : '连接设置未完成，请刷新状态后重试。');
            panel.dataset.connectionState = 'error';
        } finally { busy = false; busyPanel(panel, false); updateAddress(); }
    });
    refresh.addEventListener('click', refreshStatus);
    void refreshStatus();
    return panel;
}
