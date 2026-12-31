'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const dir = path.resolve(__dirname, '../../apps/desktop/VCPDistributedServer/Plugin/PTYShellExecutor');
const manifest = require(path.join(dir, 'plugin-manifest.json'));
const parser = require(path.join(dir, 'terminalKeyParser'));
const query = require('../../apps/server/Plugin/ToolQuery');

function fixture() {
    // Exercise the entry and its dispatcher without loading Electron, settings or a real PTY.
    const events = [];
    const src = fs.readFileSync(path.join(dir,'PTYShellExecutor.impl.js'),'utf8');
    const dispatch = vm.runInNewContext('(' + src.slice(src.indexOf('async function processToolCall('),
        src.indexOf('function cleanup()')).trim() + ')', {
        ...parser, terminalTarget: () => 'sidebar',
        ensureInteractiveTerminal: async () => {
            events.push('open');
            return {write: text => events.push(text)};
        }
    });
    const impl = {processToolCall: dispatch, cleanup: () => events.push('cleanup')};
    const load = id => {
        if (id === './PluginErrorReporter') return class { installProcessHooks() {} capture() {} };
        if (id === './terminalKeyParser') return parser;
        if (id === './PTYShellExecutor.impl') return impl;
        throw new Error('Unexpected dependency '+id);
    };
    load.resolve = id => id;
    load.cache = {};
    const entry = {exports:{}};
    vm.runInNewContext(fs.readFileSync(path.join(dir,'PTYShellExecutor.js'),'utf8'),{module:entry,require:load});
    return {events, call:entry.exports.processToolCall};
}

for (const args of [{action:'StartInteractive',newSession:true}, {command:'StartInteractive'}, {command:'StartInteractive', powershell:'  ', newSession:true},
    {command:'StartInteractive', powershell:42}, {command:'StartInteractive', newSession:true}]) {
    test('invalid request has no terminal effects '+JSON.stringify(args), async () => {
        const {events,call} = fixture();
        const error = await call(args).then(()=>null,err=>err);
        assert.deepEqual(events,[]);
        assert.match(error.message,/StartInteractive.*powershell/);
    });
}
test('structured selector and legacy action both preserve the supplied payload', async () => {
    const {events,call} = fixture();
    const sample = 'fixture "text" [a-z]+';
    await call({command:'StartInteractive',powershell:sample});
    await call({action:'startinteractive',command:sample});
    assert.deepEqual(events,['open',sample+'\r','open',sample+'\r']);
});
test('native catalog separates selector, payload and interpreter', () => {
    query.initialize({}, {pluginManager:{plugins:new Map([[manifest.name,manifest]])}});
    const help = targetCommand => query.processToolCall({targetTool:manifest.name,targetCommand});
    assert.match(help('StartInteractive'),/command=StartInteractive.*powershell/);
    assert.match(help('ExecutePowerShell'),/不切换.*解释器/);
    assert.match(help('ExecuteCommand'),/command=ExecuteCommand.*script/);
});

test('terminal help identifies the actual platform shell before normal or interactive use', () => {
    for (const [file, platform] of [
        ['PowerShellExecutor/plugin-manifest.json', /macOS 和 Linux.*Bash/],
        ['MacPowerShell/plugin-manifest.json.block', /macOS.*未找到 pwsh.*Bash/],
    ]) {
        const plugin = JSON.parse(fs.readFileSync(path.join(dir, '..', file), 'utf8'));
        query.initialize({}, {pluginManager:{plugins:new Map([[plugin.name, plugin]])}});
        for (const targetCommand of ['ExecutePowerShell', 'StartInteractive']) {
            const text = query.processToolCall({targetTool:plugin.name, targetCommand});
            assert.match(text, platform);
            assert.doesNotMatch(text, /真pwsh\(PowerShell 7\.6\.3\)/);
        }
    }
});

test('the built-in desktop tool form avoids suggesting PowerShell syntax on Bash hosts', async () => {
    const source = fs.readFileSync(path.resolve(dir, '../../../VCPHumanToolBox/renderer_modules/config.js'));
    const { tools } = await import('data:text/javascript;base64,' + source.toString('base64'));
    const tool = tools.PowerShellExecutor;
    assert.match(tool.description, /Windows.*PowerShell.*macOS.*Linux.*Bash/);
    assert.doesNotMatch(tool.params.find(p => p.name === 'command').placeholder, /Get-ChildItem/);
});
