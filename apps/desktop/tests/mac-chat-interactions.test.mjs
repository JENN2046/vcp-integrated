import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { bindComposerEnter, macChatCommand } from '../modules/renderer/mainChatKeys.js';
import { connectionMenuItems } from '../modules/services/macTray.cjs';

test('Enter commits IME candidates without sending, including the Chromium key code fallback', t => {
    const { window } = new JSDOM('<textarea></textarea>');
    t.after(() => window.close());
    const input = window.document.querySelector('textarea');
    let sent = 0;
    bindComposerEnter(input, (el, type, fn) => el.addEventListener(type, fn), () => sent++);
    const enter = (opts = {}) => input.dispatchEvent(new window.KeyboardEvent('keydown',
        { key: 'Enter', cancelable: true, ...opts }));
    input.dispatchEvent(new window.Event('compositionstart'));
    assert.equal(enter(), true);
    input.dispatchEvent(new window.Event('compositionend'));
    for (const option of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { shiftKey: true }]) {
        assert.equal(enter(option), true);
    }
    assert.equal(sent, 0);
    assert.equal(enter(), false);
    assert.equal(sent, 1);
    input.dispatchEvent(new window.Event('compositionstart'));
    input.dispatchEvent(new window.Event('blur'));
    assert.equal(enter(), false);
    assert.equal(sent, 2);
});

test('Mac chat command keys yield to side panes, overlays, composition and other shortcut owners', t => {
    const { window } = new JSDOM('<input><div id="vcpSidePane"><textarea></textarea></div><div class="modal"></div>');
    t.after(() => window.close());
    const command = (key, options = {}) => macChatCommand({
        key, metaKey: true, target: window.document.querySelector('input'), ...options
    }, window);
    assert.equal(command('n'), null);
    Object.defineProperty(window.navigator, 'platform', { value: 'MacIntel' });
    for (const [key, expected] of [[',', 'settings'], ['n', 'newTopic'], ['f', 'find']]) {
        assert.equal(command(key), expected);
        assert.equal(command(key, { metaKey: false }), null);
        for (const field of ['defaultPrevented', 'isComposing', 'repeat', 'ctrlKey', 'altKey', 'shiftKey']) {
            assert.equal(command(key, { [field]: true }), 'skip');
        }
        assert.equal(command(key, { target: window.document.querySelector('textarea') }), 'skip');
    }
    for (const page of ['next-ui-internal-app-open', 'next-ui-launchpad-open']) {
        window.document.body.classList.add(page);
        assert.equal(command('f'), 'skip');
        assert.equal(command('n'), 'skip');
        window.document.body.classList.remove(page);
    }
    window.document.querySelector('.modal').classList.add('active');
    assert.equal(command('n'), 'skip');
    assert.equal(command(','), 'skip');
    assert.equal(command('q'), null);
});

test('menu bar uses channel state only, with no server or error text in the menu', () => {
    const items = connectionMenuItems({
        wsOrigin: 'private-origin',
        notification: { state: 'open', connected: true },
        distributed: { state: 'reconnecting', error: 'private-error' }
    });
    assert.deepEqual(items, [
        { label: '通知 · 已连接', enabled: false },
        { label: '分布式服务 · 重连中', enabled: false },
        { type: 'separator' }
    ]);
    assert.equal(connectionMenuItems()[0].label, '通知 · 尚未连接');
});
