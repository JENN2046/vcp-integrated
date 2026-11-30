import { text, switchField } from './schema/kernel.js';
import { renderSchemaField } from './render/field-renderer.js';
import { getSaveCoordinator } from '../ui-system/settings/save-coordinator.js';
import { requestSettingsSection } from './extensions.js';
import { getDesktopConnectionProjection, coreConnectionPresentation } from '../renderer/desktopConnectionStatus.js';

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
    NATIVE_CONNECTIONS_BUSY: '本机工具正在运行，暂未切换。请稍后再次应用。',
    CORE_WS_FORBIDDEN: '当前设备未获得此通道权限，请在服务器授权后重新应用。',
    WS_TICKET_UNSUPPORTED: '服务器版本尚不支持设备票据。不会自动使用共享 Key。',
    WS_TICKET_LIMIT: '连接票据暂时达到限额，连接将按退避规则恢复。',
    CORE_WS_CONNECTION_REPLACED: '该设备通道已被另一连接接替，请重新应用。',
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
    if (type === 'password') { input.autocomplete = 'new-password'; input.dataset.vcpConnectionSecret = 'true'; }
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

export function parseCoreConnectionInput(value) {
    const raw = String(value ?? '').trim();
    let url;
    try { url = new URL(raw); } catch { throw Error('INVALID_CORE_CONNECTION_INPUT'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || /\s/.test(raw)) {
        throw Error('INVALID_CORE_CONNECTION_INPUT');
    }
    if (!url.hash && url.pathname === '/') return { origin: url.origin, pairCode: '' };
    const pairing = /^#pair=([A-Za-z0-9_-]{32})$/.exec(url.hash);
    if (url.pathname !== '/mobile/' || !pairing) throw Error('INVALID_CORE_CONNECTION_INPUT');
    return { origin: url.origin, pairCode: pairing[1] };
}

export function buildCoreConnectionPanel(doc) {
    const panel = panelFor(doc, 'coreConnectionControls');
    const projection = getDesktopConnectionProjection(doc.defaultView);
    const address = inputField(doc, 'coreServerUrl', '服务器地址或配对链接', {
        type: 'url', placeholder: 'https://vcp.example.com', hint: '可粘贴服务器根地址，或 /mobile/#pair= 开头的配对链接。填写后点击连接。',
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
    address.input.addEventListener('paste', event => {
        const text = event.clipboardData?.getData('text/plain');
        if (text == null) return;
        event.preventDefault();
        pairing.input.value = '';
        try {
            const parsed = parseCoreConnectionInput(text);
            address.input.value = parsed.origin;
            pairing.input.value = parsed.pairCode;
            dirtyAddress = true;
            status.textContent = parsed.pairCode ? '已填入配对信息，点击“连接”后生效。' : '地址已填入，点击连接后生效。';
        } catch { status.textContent = '请粘贴 HTTPS 根地址或完整的 /mobile/#pair= 配对链接。'; }
    });
    function show(value, fill = false) {
        if (!value) { status.textContent = '连接状态暂不可用。'; return; }
        connection = value;
        if (fill && !dirtyAddress) address.input.value = value.origin || '';
        connect.textContent = value.configured ? '重新连接 / 配对' : '连接';
        const view = coreConnectionPresentation(value);
        panel.dataset.connectionState = view.state;
        status.textContent = view.text + (value.origin ? ' · ' + value.origin : '');
        if (value.error && view.state !== 'pair_required') status.textContent += ' ' + failureText(value);
        permissions.textContent = value.authenticated
            ? value.config ? '可以查看会话，并修改会话配置。'
                : value.read ? '可以查看会话；当前设备没有配置修改权限。' : '当前设备权限未确认。'
            : '';
    }
    async function refreshStatus() {
        if (busy) return;
        busy = true; busyPanel(panel, true);
        try { show((await projection.refresh({ native: false })).core, true); }
        finally { busy = false; busyPanel(panel, false); }
    }
    connect.addEventListener('click', async () => {
        if (busy) return;
        const api = apiFor(doc);
        if (!api?.configureCoreConnection) { status.textContent = '连接功能尚未就绪。'; return; }
        let parsed;
        try { parsed = parseCoreConnectionInput(address.input.value); }
        catch { pairing.input.value = ''; status.textContent = '请填写 HTTPS 服务器根地址或有效配对链接。'; address.input.focus(); return; }
        const origin = parsed.origin;
        const pairCode = parsed.pairCode || pairing.input.value.trim();
        address.input.value = origin; pairing.input.value = '';
        busy = true; busyPanel(panel, true);
        panel.dataset.connectionState = 'connecting';
        status.textContent = '正在连接并确认设备权限…';
        try {
            const result = await api.configureCoreConnection({ origin, pairCode });
            if (result?.connection) projection.acceptCore(result.connection);
            show(projection.get().core || result?.connection);
            if (!result?.success) {
                panel.dataset.connectionState = 'error';
                status.textContent = failureText(result);
                if (connection?.origin && connection.origin !== origin) status.textContent += ' 原服务器：' + connection.origin;
            } else {
                dirtyAddress = false;
                if (connection?.origin) address.input.value = connection.origin;
                if (result.restartRequired) status.textContent = '连接信息已保存，请重启客户端生效。';
                doc.getElementById('nativeConnectionControls')?.dispatchEvent(
                    new doc.defaultView.CustomEvent('core-connection-applied', { detail: connection }));
                // Pairing does not enable, save or apply either native channel.
                await projection.refresh({ core: false });
            }
        } catch (error) { panel.dataset.connectionState = 'error'; status.textContent = failureText(error); }
        finally { busy = false; busyPanel(panel, false); }
    });
    refresh.addEventListener('click', refreshStatus);
    projection.subscribe(value => { if (!busy && value.core) show(value.core, true); }, { target: panel });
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
    const errorsByCode = { PAIR_REQUIRED: '需要重新配对', CORE_REMOTE_PAIR_REQUIRED: '需要配对',
        CORE_WS_FORBIDDEN: '未授权', WS_TICKET_UNSUPPORTED: '服务器版本不支持',
        CORE_DATABASE_IDENTITY_MISMATCH: '数据身份冲突', CORE_WS_CONNECTION_REPLACED: '连接已被接替', NETWORK_UNAVAILABLE: '暂时无法连接',
        CORE_REMOTE_KEYRING_REQUIRED: '系统密钥环不可用' };
    let result = label + '：' + (errorsByCode[value.error] || stateLabels[state] || '状态待确认');
    if (value.needsApply && value.activeConnected) result += '（旧连接仍在运行）';
    return result;
}

export function buildNativeConnectionPanel(doc) {
    const panel = panelFor(doc, 'nativeConnectionControls');
    const projection = getDesktopConnectionProjection(doc.defaultView);
    const notifications = inputField(doc, 'enableVcpNotifications', '接收服务器通知', { type: 'checkbox' });
    const tools = inputField(doc, 'enableDistributedServer', '允许这台电脑提供本机工具', { type: 'checkbox' });
    const key = inputField(doc, 'vcpLogKey', '原生 WebSocket Key', {
        type: 'password', placeholder: '首次启用时填写', hint: '通知和本机工具共用此 Key；留空保留已保存的值。',
    });
    const legacyMode = inputField(doc, 'nativeWsLegacyMode', '使用独立原生直连（共享 Key）', { type: 'checkbox' });
    const sameServer = inputField(doc, 'nativeWsUseSameServer', '与 Core 使用同一服务器地址', { type: 'checkbox', checked: true });
    const address = inputField(doc, 'vcpLogUrl', 'WebSocket 地址覆盖', { type: 'url', placeholder: 'wss://vcp.example.com' });
    const nativeUrl = inputField(doc, 'vcpServerUrl', '原生 VCP 服务器根地址', {
        type: 'url', placeholder: '例如 http://localhost:5890（不填 /v1）',
        hint: '直接使用原生 HTTP 功能时填写；Core 会话无需重复填写。',
    });
    const nativeKey = inputField(doc, 'vcpApiKey', 'VCP API Key', { type: 'password', placeholder: '留空保留已保存的值' });
    const fileKey = inputField(doc, 'fileKey', 'VCP 文件 / 图床密码', { type: 'password', placeholder: '留空保留已保存的值' });
    function advanced(id, title, ...children) {
        const node = doc.createElement('details'); node.id = id; node.className = 'vcp-settings-disclosure';
        const summary = doc.createElement('summary'); summary.className = 'vcp-settings-disclosure-summary'; summary.textContent = title;
        node.append(summary, ...children); return node;
    }
    const details = advanced('nativeConnectionAdvanced', '高级：独立原生直连与地址覆盖', legacyMode.row, sameServer.row, address.row);
    const httpDetails = advanced('nativeHttpAdvanced', '原生 HTTP 与文件服务（按需）', nativeUrl.row, nativeKey.row, fileKey.row);
    const preview = statusLine(doc, 'nativeConnectionAddress', '连接地址待确认。');
    const configuration = doc.createElement('div'); configuration.id = 'nativeConnectionConfiguration';
    const modeNote = statusLine(doc, 'nativeWsAuthModeStatus', '');
    configuration.append(modeNote, key.row, preview, details);
    const disabledNote = doc.createElement('p'); disabledNote.id = 'nativeConnectionDisabledNote'; disabledNote.className = 'native-connection-disabled-note';
    disabledNote.textContent = '通知和本机工具可按需启用。修改开关后，请保存并应用。';
    const apply = actionButton(doc, 'nativeConnectionApply', '保存并应用');
    const refresh = actionButton(doc, 'nativeConnectionRefresh', '刷新状态', 'outline');
    const status = statusLine(doc, 'nativeConnectionStatus', '正在读取原生连接状态…');
    const notificationStatus = statusLine(doc, 'nativeNotificationStatus', '');
    const toolStatus = statusLine(doc, 'nativeToolsStatus', '');
    panel.append(notifications.row, tools.row, disabledNote, configuration, httpDetails,
        actionRow(doc, apply, refresh), status, notificationStatus, toolStatus);
    let currentCore = null, nativeStatus = null, dirty = false, busy = false, refreshQueued = false;
    const remoteCore = () => Boolean(currentCore?.origin || nativeStatus?.authMode === 'core');
    const usingCore = () => remoteCore() && !legacyMode.input.checked;
    function updateAddress() {
        const enabled = notifications.input.checked || tools.input.checked;
        const useCore = usingCore();
        configuration.hidden = !enabled && !remoteCore(); disabledNote.hidden = enabled;
        legacyMode.row.hidden = !remoteCore();
        key.row.hidden = useCore;
        sameServer.row.hidden = useCore;
        address.input.disabled = useCore || sameServer.input.checked || busy;
        address.row.hidden = useCore || sameServer.input.checked;
        const permissions = nativeStatus?.permissions;
        const available = nativeStatus?.coreTicketSupported === true && nativeStatus?.coreAuthenticated === true;
        // Existing enabled channels can always be turned off, even after revocation.
        notifications.input.disabled = busy || (useCore && !notifications.input.checked && (!available || !permissions?.notifications));
        tools.input.disabled = busy || (useCore && !tools.input.checked && (!available || !permissions?.distributed));
        modeNote.textContent = useCore ? !nativeStatus?.coreAuthenticated ? '先完成 Core 设备配对。'
            : !nativeStatus?.coreTicketSupported ? '服务器尚不支持设备票据。'
            : '使用 Core 设备身份，无需共享 Key。' + (permissions?.approveTools ? ' 已获普通审批权限。' : ' 普通审批未授权。')
            : '使用独立原生地址和共享 Key。';
        let derived = '';
        try { derived = deriveWebSocketAddress(currentCore?.origin || normalizeNativeServerAddress(doc, nativeUrl.input.value)); } catch {}
        preview.textContent = '拟使用地址：' + (useCore || sameServer.input.checked ? derived || '连接 Core 或填写原生服务器地址后自动使用'
            : address.input.value.trim() || '请填写高级地址覆盖');
    }
    function show(value) {
        nativeStatus = value;
        notificationStatus.textContent = connectionText('通知', value?.notification);
        toolStatus.textContent = connectionText('本机工具远程通道', value?.distributed);
        key.input.placeholder = value?.keyConfigured ? '已配置，留空保留；填写新 Key 可更新' : '首次启用时填写';
        panel.dataset.connectionState = value?.needsApply ? 'pending_apply'
            : value?.success === false ? 'error' : 'ready';
    }
    function finish() {
        busy = false; busyPanel(panel, false); updateAddress();
        if (refreshQueued) { refreshQueued = false; void refreshStatus(); }
    }
    async function refreshStatus({ initial = false } = {}) {
        if (busy) { refreshQueued = true; return; }
        const api = apiFor(doc);
        if (!api?.getNativeConnectionStatus || !api?.loadSettings) { status.textContent = '原生连接功能尚未就绪。'; return; }
        busy = true; busyPanel(panel, true);
        try {
            const [settings, snapshot] = await Promise.all([
                api.loadSettings(), initial ? projection.ready : projection.refresh({ native: false }).then(() => projection.refresh({ core: false })),
            ]);
            currentCore = snapshot.core || currentCore; show(snapshot.native);
            if (!dirty) {
                legacyMode.input.checked = settings.nativeWsAuthMode === 'legacy';
                const configured = snapshot.native?.keyConfigured === true;
                const coreSelected = usingCore();
                notifications.input.checked = coreSelected
                    ? settings.nativeWsAuthMode === 'core' && settings.enableVcpNotifications === true
                    : settings.enableVcpNotifications === true || (configured && settings.enableVcpNotifications !== false);
                tools.input.checked = (!coreSelected || settings.nativeWsAuthMode === 'core') && settings.enableDistributedServer === true;
                nativeUrl.input.value = settings.vcpServerUrl || ''; address.input.value = settings.vcpLogUrl || '';
                let derived = '';
                try { derived = deriveWebSocketAddress(currentCore?.origin || normalizeNativeServerAddress(doc, settings.vcpServerUrl)); } catch {}
                try { sameServer.input.checked = !settings.vcpLogUrl || Boolean(derived && explicitWebSocketAddress(settings.vcpLogUrl) === derived); }
                catch { sameServer.input.checked = false; }
            }
            status.textContent = dirty ? '连接修改尚未保存并应用。'
                : snapshot.native?.needsApply ? '设置已保存，等待应用。' : '连接状态已更新。';
        } catch { status.textContent = '无法读取原生连接状态，请重试。'; }
        finally { finish(); }
    }
    panel.addEventListener('input', () => { dirty = true; status.textContent = '连接修改尚未保存并应用。'; updateAddress(); });
    panel.addEventListener('change', () => { dirty = true; status.textContent = '连接修改尚未保存并应用。'; updateAddress(); });
    panel.addEventListener('core-connection-applied', event => {
        currentCore = event.detail;
        if (!dirty && remoteCore()) { notifications.input.checked = false; tools.input.checked = false; }
        updateAddress();
        if (busy) refreshQueued = true;
        else void refreshStatus();
    });
    apply.addEventListener('click', async () => {
        if (busy) return;
        const api = apiFor(doc);
        if (!api?.saveSettings || !api?.applyNativeConnections) { status.textContent = '原生连接功能尚未就绪。'; return; }
        busy = true; busyPanel(panel, true); status.textContent = '正在保存连接设置…';
        let settingsSaved = false;
        try {
            const [settings, snapshot] = await Promise.all([api.loadSettings(), projection.refresh({ core: false })]);
            if (settings?.error) throw Error('SETTINGS_UNAVAILABLE');
            currentCore = snapshot.core || currentCore; nativeStatus = snapshot.native || nativeStatus;
            const origin = normalizeNativeServerAddress(doc, nativeUrl.input.value);
            const enabled = notifications.input.checked || tools.input.checked;
            const useCore = usingCore();
            const patch = { enableVcpNotifications: notifications.input.checked, enableDistributedServer: tools.input.checked,
                nativeWsAuthMode: useCore ? 'core' : remoteCore() ? 'legacy' : '', vcpServerUrl: origin };
            if (useCore) {
                if (enabled && nativeStatus?.coreAuthenticated !== true) { status.textContent = '请先完成 Core 配对。'; return; }
                if (enabled && nativeStatus?.coreTicketSupported !== true) { status.textContent = failureText({ code: 'WS_TICKET_UNSUPPORTED' }); return; }
                if ((notifications.input.checked && !nativeStatus?.permissions?.notifications) ||
                    (tools.input.checked && !nativeStatus?.permissions?.distributed)) {
                    status.textContent = failureText({ code: 'CORE_WS_FORBIDDEN' }); return;
                }
                // Leave other independent Key consumers untouched. Neither legacy
                // endpoint nor secret belongs to the device-ticket connection.
            } else {
                let wsUrl;
                try { wsUrl = sameServer.input.checked ? deriveWebSocketAddress(currentCore?.origin || origin) : explicitWebSocketAddress(address.input.value); }
                catch (error) {
                    if (enabled) throw error;
                    wsUrl = sameServer.input.checked ? settings.vcpLogUrl || '' : address.input.value.trim();
                }
                if (enabled && !wsUrl) { status.textContent = '请先连接 Core，或在高级选项中填写服务器地址。'; return; }
                if (enabled && !key.input.value.trim() && !nativeStatus?.keyConfigured) { status.textContent = '首次启用通知或本机工具，请填写原生 WebSocket Key。'; return; }
                patch.vcpLogUrl = wsUrl;
                if (key.input.value.trim()) patch.vcpLogKey = key.input.value.trim();
            }
            for (const [name, input] of [['vcpApiKey', nativeKey.input], ['fileKey', fileKey.input]]) {
                if (input.value.trim()) patch[name] = input.value.trim();
            }
            const coordinator = getSaveCoordinator(panel.closest('form'));
            const saved = coordinator
                ? await coordinator.savePatch(patch, { owner: 'native-connections', expectedRevision: settings.__vcpSettingsRevision })
                : await api.saveSettings({ __vcpSettingsPatch: patch, expectedRevision: settings.__vcpSettingsRevision });
            if (!saved?.success) { status.textContent = failureText(saved, '连接设置未保存，请重试。'); panel.dataset.connectionState = 'error'; return; }
            settingsSaved = true;
            const owner = owners.get(doc.defaultView);
            const publicPatch = { ...patch }; delete publicPatch.vcpLogKey;
            owner?.replace?.({ ...publicPatch, ...(saved.currentRevision !== undefined && { __vcpSettingsRevision: saved.currentRevision }) });
            const publicSettings = { ...(owner?.get?.() || settings), ...publicPatch }; delete publicSettings.vcpLogKey;
            dispatch(doc, 'global-settings-updated', { settings: publicSettings, source: 'connection-settings-save' });
            key.input.value = ''; nativeKey.input.value = ''; fileKey.input.value = ''; dirty = false;
            status.textContent = '连接设置已保存，正在应用…';
            const result = await api.applyNativeConnections();
            projection.acceptNative(result); show(projection.get().native);
            status.textContent = result?.restartRequired ? '连接设置已保存，请重启客户端生效。'
                : !result?.success ? failureText(result, '连接设置已保存，但应用失败。请刷新状态后重试。')
                    : [nativeStatus?.notification, nativeStatus?.distributed].some(value => value?.enabled && !value.connected)
                        ? '连接设置已保存；请查看下方各连接的实际状态。' : '连接设置已保存并应用。';
        } catch (error) {
            status.textContent = error.message === 'INVALID_CONNECTION_URL' ? '服务器地址格式不正确，请检查地址。'
                : failureText(error, settingsSaved ? '连接设置已保存，但连接应用失败。请刷新状态后重试。' : '连接设置未完成，请刷新状态后重试。');
            panel.dataset.connectionState = 'error';
        } finally { finish(); }
    });
    refresh.addEventListener('click', refreshStatus);
    projection.subscribe(snapshot => {
        currentCore = snapshot.core || currentCore; nativeStatus = snapshot.native || nativeStatus;
        if (!busy && nativeStatus) { show(nativeStatus); updateAddress(); }
    }, { target: panel });
    void refreshStatus({ initial: true });
    return panel;
}
