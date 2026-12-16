'use strict';

const {BrowserWindow, screen} = require('electron');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const page = path.join(__dirname, 'commitmentReview.html');
const url = pathToFileURL(page).href;
const windows = new WeakSet();

// This function runs only inside the sandboxed modal. No preload, IPC endpoint,
// secrets, raw HTML or navigation are needed for the user's decision.
function present({label, paragraphs, expiresAt}) {
    document.querySelector('h1').textContent = label;
    const body = document.querySelector('main');
    for (const {text, quote} of paragraphs) {
        const node = document.createElement(quote ? 'blockquote' : 'p');
        node.textContent = text;
        body.append(node);
    }
    const cancel = document.querySelector('#cancel');
    const sign = document.querySelector('#sign');
    const note = document.querySelector('small');
    const expire = () => {
        sign.disabled = true;
        note.textContent = '本次核对已过期。请取消后重新核对。';
    };
    setTimeout(expire, Math.max(0, expiresAt - Date.now()));
    cancel.focus();
    return new Promise(resolve => {
        window.addEventListener('keydown', event => {
            if (event.key === 'Escape') resolve(false);
        });
        cancel.onclick = () => resolve(false);
        sign.onclick = event => {
            if (Date.now() >= expiresAt) return expire();
            if (event.isTrusted && document.hasFocus() && document.visibilityState === 'visible') resolve(true);
        };
    });
}

async function showCommitmentReview(parent, review) {
    const {width, height} = screen.getDisplayMatching(parent.getBounds()).workAreaSize;
    const modal = new BrowserWindow({
        parent, modal:true, show:false, title:'诺宝 · 长期责任',
        width:Math.min(width - 24, 720), height:Math.min(height - 80, 760),
        minimizable:false, maximizable:false, fullscreenable:false, resizable:false,
        webPreferences:{sandbox:true, contextIsolation:true, nodeIntegration:false, devTools:false,
            partition:'r3-commitment-review', webSecurity:true, webviewTag:false}
    });
    const contents = modal.webContents;
    windows.add(contents);
    modal.setMenu(null);
    contents.setWindowOpenHandler(() => ({action:'deny'}));
    for (const event of ['will-navigate','will-redirect','will-frame-navigate']) {
        contents.on(event, e => e.preventDefault());
    }
    const cancelled = new Promise(resolve => {
        modal.once('closed', () => resolve(false));
        contents.once('render-process-gone', () => resolve(false));
    });
    try {
        await modal.loadFile(page);
        if (contents.getURL() !== url || parent.isDestroyed()) return false;
        const response = contents.executeJavaScript('(' + present.toString() + ')(' + JSON.stringify(review) + ')');
        modal.show();
        modal.focus();
        return await Promise.race([response,cancelled]) === true && !modal.isDestroyed() &&
            modal.isVisible() && modal.isFocused() && contents.getURL() === url;
    } catch {
        return false;
    } finally {
        if (!modal.isDestroyed()) modal.destroy();
    }
}
module.exports = {showCommitmentReview, ownsReview:contents => windows.has(contents)};
