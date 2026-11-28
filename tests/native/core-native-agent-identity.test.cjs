'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const BOX = process.env.VCP_TEST_SERVER || path.resolve(__dirname, '../../apps/server');
const { createGrantReader, createWorkAuthority } = require(BOX + '/core/nativeCapabilityGrants');
const { ExecutionConfiguration } = require(BOX + '/core/executionConfiguration');

const prompt = 'Kerr native persona fixture';
const hash = s => createHash('sha256').update(s).digest('hex');
const binding = { ownerId: 'Kerr', aaBaseName: 'Kerr', aaName: 'Kerr', agentAlias: 'Kerr', promptSha256: hash(prompt) };
const owner = { kind: 'owner', alias: 'Kerr', prompt };
const aa = { kind: 'aa', name: 'Kerr', alias: 'Kerr', prompt };
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-native-persona-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'native-capability-grants.json');
    const write = (bindings = [binding], agents = { Kerr: { diaries: ['Kerr notes'], TopicMemo: ['Peer'] } }) => {
        const doc = { version: 1, workspace: 'personal', agents, ...(bindings === null ? {} : { diaryBindings: bindings }) };
        fs.writeFileSync(file + '.next', JSON.stringify(doc), { mode: 0o600, flag: 'wx' });
        fs.renameSync(file + '.next', file);
    };
    write();
    const read = createGrantReader(dir);
    return { write, create: (id, persona, workspace = 'personal') => createWorkAuthority(read, workspace, id, () => {}, persona) };
}
test('one explicit native diary scope, independent execution and implicit history ownership', t => {
    const f = fixture(t), a = f.create('Kerr', owner), b = f.create('aa:Kerr', aa);
    assert.equal(a.allows('diaries', 'Kerr notes'), true);
    assert.equal(b.allows('diaries', 'Kerr notes'), true);
    assert.equal(b.agentId, 'aa:Kerr');
    assert.equal(a.allows('TopicMemo', 'Kerr'), true);
    assert.equal(b.allows('TopicMemo', 'Kerr'), false);
    assert.equal(b.allows('DeepMemo', 'Kerr'), false);
    assert.equal(b.allows('TopicMemo', 'Peer'), false);
    assert.equal(a.allows('TopicMemo', 'Peer'), true);
    assert.equal(b.allows('diaries', 'Other'), false);
});
test('wrong owner, wrong role, alias spoofing, same-name and persona drift deny sharing', t => {
    const f = fixture(t);
    for (const [id, p, w] of [
        ['Other', owner], ['aa:Other', aa], ['Kerr', aa], ['aa:Kerr', owner],
        ['aa:Kerr', {...aa,name:'Other'}], ['aa:Kerr', {...aa,alias:'Other'}],
        ['Kerr', {...owner,prompt:'new version'}], ['aa:Kerr', {...aa,prompt:'new version'}],
        ['Kerr', {...owner,alias:'Other'}], ['Kerr', undefined],
        ['aa:Kerr', aa, 'another-workspace']
    ]) assert.equal(f.create(id,p,w).allows('diaries','Kerr notes'),false);
});
test('binding ambiguity, invalid metadata and duplicate route-local grants fail closed', t => {
    const f=fixture(t);
    for (const bindings of [[binding,binding], [binding,{...binding,ownerId:'Other',aaBaseName:'Other'}],
        [{...binding,ownerId:42}], [{...binding,promptSha256:'bad'}], {invalid:true}]) {
        f.write(bindings);
        assert.equal(f.create('Kerr',owner).allows('diaries','Kerr notes'),false);
        assert.equal(f.create('aa:Kerr',aa).allows('diaries','Kerr notes'),false);
    }
    f.write([binding],{Kerr:{diaries:['Kerr notes']},'aa:Kerr':{diaries:['Other']}});
    assert.equal(f.create('aa:Kerr',aa).allows('diaries','Other'),false);
    assert.equal(f.create('Kerr',owner).allows('diaries','Kerr notes'),false);
});
test('live scope and binding revocation fence both accepted routes; no fallback within execution', t => {
    const f=fixture(t), a=f.create('Kerr',owner), b=f.create('aa:Kerr',aa);
    for(const x of [a,b])assert(x.allows('diaries','Kerr notes'));
    f.write([]);
    for(const x of [a,b]){
        assert.throws(()=>x.assertCurrent(),{code:'CORE_NATIVE_CAPABILITY_REVOKED'});
        x.beginResourceRead();
        assert.equal(x.allows('diaries','Kerr notes'),false);
    }
    f.write();
    const c=f.create('aa:Kerr',aa);
    assert(c.allows('diaries','Kerr notes'));
    f.write([binding],{Kerr:{diaries:[]}});
    assert.throws(()=>c.assertCurrent(),{code:'CORE_NATIVE_CAPABILITY_REVOKED'});
    // Without binding, legacy exact route-local grants still behave as before.
    f.write(null,{'aa:Other':{diaries:['Other']}});
    assert(f.create('aa:Other').allows('diaries','Other'));
});
test('native alias snapshot reuses original resolver; untrusted aliases and nested persona references reject', async () => {
    const m = new Map([['Kerr',prompt],['Other','{{Kerr}}']]);
    const ec=new ExecutionConfiguration({isAgent:name=>m.has(name),getAgentPrompt:async name=>m.get(name)});
    const cfg=await ec.normalize({ownerType:'agent'},{name:'Kerr',model:'fixture',systemPrompt:'{{Kerr}}'});
    assert.equal(cfg.promptPolicy,'native-alias-snapshot');
    assert.equal(cfg.agentAlias,'Kerr');
    assert.equal(cfg.systemPrompt,prompt);
    assert.equal(await ec.resolveAgentAlias('Kerr'),prompt);
    await assert.rejects(ec.resolveAgentAlias('Other'),{code:'CONFIG_PROMPT_SNAPSHOT_UNAVAILABLE'});
    await assert.rejects(ec.resolveAgentAlias('Unknown'),{code:'CONFIG_PROMPT_SNAPSHOT_UNAVAILABLE'});
});
