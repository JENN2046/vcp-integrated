import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import {
    getDesktopConnectionProjection, mountDesktopConnectionStatus,
    connectionPresentation, coreConnectionPresentation, nativeConnectionPresentation,
} from '../modules/renderer/desktopConnectionStatus.js';

const html = readFileSync(new URL('../main.html', import.meta.url), 'utf8');
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
const connectedCore = (extra = {}) => ({
    configured: true, origin: 'https://core.example.invalid:18443', workspace: 'personal',
    authenticated: true, read: true, config: true, error: null, state: 'connected',
    observation: 'idle', revision: 1, observedAt: '2026-11-30T03:00:00.000Z', ...extra,
});
const disabledChannel = () => ({
    enabled: false, requested: false, configured: false, connected: false,
    activeConnected: false, needsApply: false, state: 'disabled',
});
const nativeStatus = (extra = {}) => ({
    success: true, needsApply: false, restartRequired: false, revision: 1, keyConfigured: false,
    notification: disabledChannel(), distributed: disabledChannel(), ...extra,
});
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
async function fixture(t, options = {}) {
    const dom = new JSDOM(html, { url: 'https://fixture.invalid', pretendToBeVisual: true });
    const previous = {};
    for (const name of ['window', 'document', 'CustomEvent', 'HTMLElement', 'MutationObserver']) {
        previous[name] = globalThis[name]; globalThis[name] = dom.window[name];
    }
    if (options.platform) Object.defineProperty(dom.window.navigator, 'platform', {value: options.platform});
    let core = options.core ?? connectedCore(), native = options.native ?? nativeStatus();
    let coreListener, nativeListener;
    const calls = { core: 0, native: 0, settings: 0, uncore: 0, unnative: 0, order: [] };
    dom.window.chatAPI = {
        applyNativeConnections: options.applyNativeConnections,
        onCoreConnectionStatus(callback) {
            calls.order.push('subscribe-core'); coreListener = callback;
            return () => { calls.uncore++; coreListener = null; };
        },
        onNativeConnectionStatus(callback) {
            calls.order.push('subscribe-native'); nativeListener = callback;
            return () => { calls.unnative++; nativeListener = null; };
        },
        async getNativeSyncDesktopStatus() {
            calls.core++; calls.order.push('read-core');
            return options.getCore ? options.getCore() : { success: true, mode: 'integrated', connection: core };
        },
        async getNativeConnectionStatus() {
            calls.native++; calls.order.push('read-native');
            return options.getNative ? options.getNative() : native;
        },
    };
    dom.window.document.getElementById('globalSettingsBtn').addEventListener('click', () => { calls.settings++; });
    const mounted = mountDesktopConnectionStatus(dom.window);
    const projection = mounted.projection;
    const f = {
        dom, doc: dom.window.document, calls, mounted, projection,
        get: id => dom.window.document.getElementById(id),
        emitCore(value) { core = value; coreListener?.(value); },
        emitNative(value) { native = value; nativeListener?.(value); },
        async click(id) { this.get(id).click(); await settle(); },
        async dispose() { await mounted.dispose(); await projection.dispose(); },
    };
    t.after(async () => {
        await f.dispose(); dom.window.close();
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
        }
    });
    if (!options.pending) { await projection.ready; await settle(); }
    return f;
}

test('projection subscribes before reads and rejects late reads and stale operation results', async t => {
    const coreRead = deferred(), nativeRead = deferred();
    const f = await fixture(t, { pending: true, getCore: () => coreRead.promise, getNative: () => nativeRead.promise });
    await settle();
    assert.deepEqual(f.calls.order.slice(0, 4), ['subscribe-core', 'subscribe-native', 'read-core', 'read-native']);
    f.emitCore(connectedCore({ revision: 7, state: 'pair_required', authenticated: false, read: false, config: false }));
    f.emitNative(nativeStatus({ revision: 9 }));
    coreRead.resolve({ success: true, mode: 'integrated', connection: connectedCore({ revision: 6 }) });
    nativeRead.resolve(nativeStatus({ revision: 8, notification: { requested: true, state: 'error' } }));
    await f.projection.ready;
    f.projection.acceptCore(connectedCore({ revision: 5 }));
    f.projection.acceptNative(nativeStatus({ revision: 7 }));
    assert.equal(f.projection.get().core.state, 'pair_required');
    assert.equal(f.projection.get().core.revision, 7);
    assert.equal(f.projection.get().native.revision, 9);
    assert.equal(f.get('desktopConnectionButton').dataset.health, 'error');
    f.emitCore(connectedCore({ revision: 8 }));
    f.emitCore(connectedCore({ revision: 8, observedAt: '2026-11-30T03:01:00.000Z' }));
    assert.equal(f.projection.get().core.observedAt, '2026-11-30T03:01:00.000Z');
});

test('healthy read-only Core and unused optional channels remain green with accurate diagnostics', async t => {
    const f = await fixture(t, { core: connectedCore({ config: false }) });
    assert.equal(f.get('desktopConnectionButton').hidden, false);
    assert.equal(f.get('desktopConnectionButton').dataset.health, 'healthy');
    assert.equal(f.get('desktopConnectionLabel').hidden, true);
    assert.equal(f.get('desktopPairingNotice').hidden, true);
    await f.click('desktopConnectionButton');
    assert.match(f.get('desktopCoreConnectionStatus').textContent, /只读权限.*core\.example\.invalid:18443/);
    assert.equal(f.get('desktopNotificationConnectionStatus').textContent, '未启用');
    assert.equal(f.get('desktopToolsConnectionStatus').textContent, '未启用');
    assert.match(f.get('desktopConnectionObservedAt').textContent, /Core 最近确认/);
    assert.doesNotMatch(f.get('desktopConnectionObservedAt').textContent, /持续探测|实时在线/);
    assert.deepEqual([f.calls.core, f.calls.native], [1, 1]);
});

test('native channel push degrades only its row and restores without a Core probe or page refresh', async t => {
    const f = await fixture(t);
    await f.click('desktopConnectionButton');
    f.emitNative(nativeStatus({ revision: 2,
        notification: { requested: true, enabled: true, configured: true, connected: false, state: 'reconnecting' } }));
    assert.equal(f.get('desktopConnectionButton').dataset.health, 'attention');
    assert.match(f.get('desktopCoreConnectionStatus').textContent, /已连接.*可修改配置/);
    assert.equal(f.get('desktopNotificationConnectionStatus').textContent, '正在重连');
    assert.equal(f.get('desktopToolsConnectionStatus').textContent, '未启用');
    f.emitNative(nativeStatus({ revision: 3,
        notification: { requested: true, enabled: true, configured: true, connected: true, state: 'open' } }));
    assert.equal(f.get('desktopConnectionButton').dataset.health, 'healthy');
    assert.deepEqual([f.calls.core, f.calls.native], [1, 1]);
});

test('current binding revocation is visible from push, dismissible for the episode, and restored by later pairing', async t => {
    const f = await fixture(t);
    f.emitCore(connectedCore({ revision: 2, state: 'pair_required', authenticated: false, read: false, config: false, error: 'PAIR_REQUIRED' }));
    assert.equal(f.get('desktopConnectionButton').dataset.health, 'error');
    assert.equal(f.get('desktopConnectionLabel').textContent, '需配对');
    assert.equal(f.get('desktopPairingNotice').hidden, false);
    await f.click('desktopPairingDismiss');
    assert.equal(f.get('desktopPairingNotice').hidden, true);
    assert.equal(f.doc.activeElement, f.get('desktopConnectionButton'));
    f.emitCore(connectedCore({ revision: 3, state: 'pair_required', authenticated: false }));
    assert.equal(f.get('desktopPairingNotice').hidden, true);
    f.emitCore(connectedCore({ revision: 4, observation: 'open' }));
    assert.equal(f.get('desktopConnectionButton').dataset.health, 'healthy');
    assert.equal(f.get('desktopPairingNotice').hidden, true);
    f.emitCore(connectedCore({ revision: 5, state: 'pair_required', authenticated: false }));
    assert.equal(f.get('desktopPairingNotice').hidden, false);
    await f.click('desktopPairingRepair');
    assert.equal(f.calls.settings, 1);
    assert.deepEqual([f.calls.core, f.calls.native], [1, 1]);
});

test('diagnostic popover uses the existing fixed portal and supports Escape restoration and outside close', async t => {
    const f = await fixture(t);
    const style = f.doc.createElement('style');
    style.textContent = readFileSync(new URL('../styles/ui-system/status-panel.css', import.meta.url), 'utf8')
        + readFileSync(new URL('../styles/ui-system/desktop-connections.css', import.meta.url), 'utf8');
    f.doc.head.append(style);
    await f.click('desktopConnectionButton');
    assert(f.get('desktopConnectionPopover').parentElement.matches('.zc-scope.vcp-ui-scope.zc-portal'));
    assert.equal(f.dom.window.getComputedStyle(f.get('desktopConnectionPopover')).position, 'fixed');
    assert.equal(f.dom.window.getComputedStyle(f.get('desktopConnectionPopover').parentElement).position, 'fixed');
    assert.equal(f.get('desktopConnectionPopover').getAttribute('role'), 'dialog');
    assert.equal(f.doc.activeElement, f.get('desktopConnectionPopover'));
    assert.equal(f.get('desktopConnectionButton').getAttribute('aria-expanded'), 'true');
    f.doc.dispatchEvent(new f.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(f.get('desktopConnectionPopover'), null);
    assert.equal(f.get('desktopConnectionButton').getAttribute('aria-expanded'), 'false');
    assert.equal(f.doc.activeElement, f.get('desktopConnectionButton'));
    await f.click('desktopConnectionButton');
    f.doc.body.dispatchEvent(new f.dom.window.MouseEvent('mousedown', { bubbles: true }));
    assert.equal(f.get('desktopConnectionPopover'), null);
    await f.click('desktopConnectionButton');
    await f.click('desktopConnectionSettings');
    assert.equal(f.calls.settings, 1);
    assert.equal(f.get('desktopConnectionPopover'), null);
});

test('local Core does not request remote pairing and failed native status is unknown instead of green', async t => {
    const f = await fixture(t, { getCore: async () => ({ success: true, mode: 'integrated' }) });
    assert.equal(f.get('desktopConnectionButton').dataset.health, 'healthy');
    assert.equal(f.get('desktopPairingNotice').hidden, true);
    await f.click('desktopConnectionButton');
    assert.equal(f.get('desktopCoreConnectionStatus').textContent, '本地 Core');
    f.emitNative({ success: false, revision: 2 });
    assert.equal(f.get('desktopConnectionButton').dataset.health, 'unknown');
    assert.equal(f.get('desktopConnectionLabel').textContent, '待确认');
    assert.equal(f.get('desktopNotificationConnectionStatus').textContent, '状态待确认');
});

test('saved but unapplied shutdown cannot look disabled while its old connection remains open', () => {
    const pending = { enabled: false, requested: false, connected: false, activeConnected: true,
        state: 'pending_apply', needsApply: true };
    const view = nativeConnectionPresentation(pending);
    assert.equal(view.health, 'attention');
    assert.match(view.text, /关闭尚未应用.*旧连接仍在运行/);
    assert.equal(connectionPresentation({ core: connectedCore(), native: nativeStatus({ distributed: pending }) }).health, 'attention');
    assert.equal(nativeConnectionPresentation({ requested: true, enabled: true, configured: false, state: 'unconfigured' }).health, 'attention');
});

test('observation reconnection remains distinct from Core being offline and read-only is healthy', () => {
    const view = coreConnectionPresentation(connectedCore({ observation: 'reconnecting' }));
    assert.equal(view.health, 'attention');
    assert.match(view.text, /已连接.*观察流正在恢复/);
    assert.doesNotMatch(view.text, /无法连接|离线/);
    assert.equal(coreConnectionPresentation(connectedCore({ config: false })).health, 'healthy');
});

test('one shared projection owns push subscriptions and fully disposes popovers and callbacks', async t => {
    const f = await fixture(t);
    assert.equal(getDesktopConnectionProjection(f.dom.window), f.projection);
    assert.equal(mountDesktopConnectionStatus(f.dom.window), undefined);
    await f.click('desktopConnectionButton');
    await f.dispose();
    assert.equal(f.get('desktopConnectionPopover'), null);
    assert.equal(f.doc.querySelector('[data-desktop-connection-portal]'), null);
    assert.equal(f.get('desktopConnectionButton').hidden, true);
    assert.equal(f.get('desktopPairingNotice').hidden, true);
    assert.deepEqual([f.calls.uncore, f.calls.unnative], [1, 1]);
    f.emitCore(connectedCore({ revision: 10, state: 'pair_required' }));
    assert.equal(f.get('desktopPairingNotice').hidden, true);
});

test('detached settings subscribers stop receiving pushes after their panel was connected', async t => {
    const f = await fixture(t);
    const target = f.doc.createElement('section'); f.doc.body.append(target);
    let deliveries = 0;
    f.projection.subscribe(() => { deliveries++; }, { target });
    assert.equal(deliveries, 1);
    target.remove();
    f.emitNative(nativeStatus({ revision: 2 }));
    assert.equal(deliveries, 1);
});

test('only the Mac desktop asks for transport recovery on network return and releases the listener', async t => {
    const events = [];
    const applyNativeConnections = async intent => { events.push(intent); };
    const f = await fixture(t, { platform: 'MacIntel', applyNativeConnections });
    const online = () => f.dom.window.dispatchEvent(new f.dom.window.Event('online'));
    online();
    await f.dispose();
    online();
    assert.deepEqual(events, ['network-restored']);
});
