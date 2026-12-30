import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('inline animation APIs survive deferred frames and remain content-owned', async () => {
    const dom = new JSDOM('<body></body>', { runScripts: 'dangerously', pretendToBeVisual: true });
    const previous = Object.fromEntries(['window', 'document', 'Node'].map(key => [key, globalThis[key]]));
    Object.assign(globalThis, { window: dom.window, document: dom.window.document, Node: dom.window.Node });
    const contexts = new Map();
    const {processAnimationsInContent,cleanupAnimationsInContent} = await import('../modules/renderer/animation.js');
    const observer = { registerIsolatedFrame(item, handle) {
        contexts.set(item.id,handle);
        return () => contexts.delete(item.id);
    }};
    try {
        const items = ['a','b'].map(id => {
            const item = document.createElement('div');
            item.className = 'message-item';
            item.id = id;
            document.body.append(item);
            item.innerHTML = '<div><canvas></canvas><script>requestAnimationFrame(()=>window.drawn=true);</script></div>';
            processAnimationsInContent(item,observer);
            return item;
        });
        await new Promise(resolve=>setTimeout(resolve,0));
        const [a,b] = contexts.values();
        assert.equal(contexts.size,2);
        assert.ok(a.frame.srcdoc.includes('requestAnimationFrame(()=>window.drawn=true)'));
        assert.equal(a.frame.getAttribute('sandbox'),'allow-scripts');
        assert.equal(dom.window.drawn,undefined);
        a.resume(); a.pause();
        assert.equal(a.isPaused,true);
        b.resume();
        assert.equal(b.isPaused,false);
        cleanupAnimationsInContent(items[0]);
        assert.ok(a.isDestroyed && !a.frame.isConnected);
        assert.ok(!b.isDestroyed && b.frame.isConnected);
        assert.deepEqual([...contexts.keys()],['b']);
        cleanupAnimationsInContent(items[1]);
        assert.equal(contexts.size,0);
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete globalThis[key];
            else globalThis[key] = value;
        }
        dom.window.close();
    }
});
