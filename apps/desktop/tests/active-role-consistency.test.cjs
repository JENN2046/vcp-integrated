'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const idle = require('../modules/deskpet/idleChat');

const cases = {
    A: [{ originalSystemPrompt: '', systemPrompt: 'stale' }, ''],
    B: [{ promptMode: 'modular', originalSystemPrompt: 'inactive', advancedSystemPrompt: { blocks: [
        { content: 'hidden', disabled: true }, { content: 'old', variants: ['old', ''], selectedVariant: 1 },
        { content: 'active' }, { type: 'newline' }, { content: 'B' }
    ] } }, 'active\nB'],
    legacy: [{ systemPrompt: 'legacy' }, 'legacy'],
    preset: [{ promptMode: 'preset', originalSystemPrompt: 'inactive', presetSystemPrompt: '' }, ''],
    plain: [{ promptMode: 'modular', advancedSystemPrompt: 'plain' }, 'plain']
};

test('idle chat uses the selected role and never restores a cleared variant', () => {
    for (const [id, [config, expected]] of Object.entries(cases)) {
        const messages = idle.buildMessages({ config, agentName: id });
        assert.equal(messages.find(m => m.role === 'system')?.content ?? '', expected, id);
    }
});

test('active prompt IPC matches the editor for independent agents and explicit empty prompts', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-scope-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const handlers = new Map();
    const load = Module._load;
    const file = require.resolve('../modules/ipc/promptHandlers');
    const previous = require.cache[file];
    try {
        Module._load = function (name, parent, ...args) {
            if (parent?.filename === file) {
                if (name === 'electron') return { ipcMain: { handle: (k, fn) => handlers.set(k, fn) } };
                if (name === './agentHandlers') return { getAgentConfigById: async id => cases[id][0] };
            }
            return load.call(this, name, parent, ...args);
        };
        delete require.cache[file];
        require(file).initialize({ AGENT_DIR: root, APP_DATA_ROOT_IN_PROJECT: root });
        for (const id of [...Object.keys(cases), 'A']) {
            const result = await handlers.get('get-active-system-prompt')(null, id);
            assert.equal(result.success, true);
            assert.equal(result.systemPrompt, cases[id][1], id);
        }
    } finally {
        Module._load = load;
        if (previous) require.cache[file] = previous;
        else delete require.cache[file];
    }
});
