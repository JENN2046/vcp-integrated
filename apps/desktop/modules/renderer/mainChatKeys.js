// During IME confirmation Chromium can clear isComposing before dispatching
// the Enter event while still signalling a composition key (229).
export function isCompositionKey(event) {
    return event.isComposing || event.keyCode === 229;
}

export function bindComposerEnter(input, listen, send) {
    let composing = false;
    listen(input, 'compositionstart', () => { composing = true; });
    const reset = () => { composing = false; };
    listen(input, 'compositionend', reset);
    listen(input, 'blur', reset);
    listen(input, 'keydown', event => {
        if (event.defaultPrevented || composing || isCompositionKey(event) || event.repeat) return;
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            send();
        }
    });
}

// Keep these commands in the main renderer. An auxiliary window, embedded
// view, or a modal editing another document owns its own Command shortcuts.
export function macChatCommand(event, win) {
    if (!event.metaKey || !/^Mac/.test(win.navigator?.platform || '')) return null;
    const action = { ',': 'settings', n: 'newTopic', f: 'find' }[event.key?.toLowerCase()];
    if (!action) return null;
    if (event.ctrlKey || event.shiftKey || event.altKey || event.defaultPrevented ||
        event.repeat || isCompositionKey(event) ||
        event.target?.closest?.('#vcpSidePane, [contenteditable="true"], .xterm') ||
        win.document.body?.matches('.next-ui-internal-app-open, .next-ui-launchpad-open') ||
        win.document.querySelector('.modal.active, dialog[open], #globalSearchModal.active')) {
        return 'skip';
    }
    return action;
}
