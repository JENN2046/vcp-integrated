import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { mountDocumentAnimationIsland } from '../modules/renderer/documentAnimationIslands.js';

test('document animation waits for the approved local library and discards a disposed preload', async () => {
    const { window } = new JSDOM('<main id="island"></main>', { runScripts: 'outside-only' });
    const placeholder = window.document.getElementById('island');
    let resolveLibrary;
    let requests = 0;
    window.utilityAPI = {
        readDocumentAnimationLibrary: name => {
            assert.equal(name, 'anime');
            requests++;
            return new Promise(resolve => { resolveLibrary = resolve; });
        },
    };
    window.eval(readFileSync(new URL('../vendor/purify.min.js', import.meta.url), 'utf8'));
    const source = '<div><script src="https://cdn.jsdelivr.net/npm/animejs@3.2.2/lib/anime.min.js"></script>'
        + '<script>window.fixtureBoot = true;</script></div>';
    const unmount = mountDocumentAnimationIsland(placeholder, source, window.DOMPurify.sanitize);
    assert.equal(placeholder.children.length, 0);
    resolveLibrary('window.fixtureLibrary = true;');
    await new Promise(setImmediate);
    const frame = placeholder.querySelector('iframe');
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
    const library = frame.srcdoc.indexOf('window.fixtureLibrary');
    assert.ok(library > 0 && frame.srcdoc.indexOf('window.fixtureBoot') > library);
    unmount();

    const disposePending = mountDocumentAnimationIsland(placeholder, source, window.DOMPurify.sanitize);
    disposePending();
    resolveLibrary('window.fixtureLibrary = true;');
    await new Promise(setImmediate);
    assert.equal(requests, 2);
    assert.equal(placeholder.children.length, 0);
    window.close();
});
