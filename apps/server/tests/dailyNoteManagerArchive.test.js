const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const manager = require('../Plugin/DailyNoteManager/daily-note-manager');
test('archive does not create a merged note or enqueue an upsert', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vscholar-'));
  const prev = process.env.KNOWLEDGEBASE_ROOT_PATH;
  process.env.KNOWLEDGEBASE_ROOT_PATH = root;
  t.after(async () => { await manager.shutdown(); if (prev === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH; else process.env.KNOWLEDGEBASE_ROOT_PATH = prev; await fs.rm(root,{recursive:true,force:true}); });
  manager.initialize({}, { knowledgeBaseManager: { runExternalFileMutation: (_, op, opts) => { assert.equal(opts.waitForIndex,false); return op(); } } });
  for (const folder of ['V学术论文库','已整理']) await fs.mkdir(path.join(root,folder));
  const url = 'V学术论文库/a.md';
  const src = path.join(root,url);
  await fs.writeFile(src,'new'); await fs.writeFile(path.join(root,'已整理/a.md'),'old');
  const call = urls => manager.processToolCall({command:'archive',urls});
  const r = await call([url,url,'../bad.md','已整理/a.md'].join('\n'));
  assert.equal(r.status,'partial'); assert.deepEqual(r.mutationPaths,{upserts:[],deletes:[src]}); assert.equal(r.items.length,3);
  assert.deepEqual(await fs.readdir(path.dirname(src)),[]);
  assert.equal(await fs.readFile(path.join(root,'已整理/a.md'),'utf8'),'old');
  assert.equal(await fs.readFile(path.join(root,'已整理/a(2).md'),'utf8'),'new');
  assert.equal((await call(url)).status,'error'); assert.equal((await call('')).status,'error');
  await fs.writeFile(src,'again'); assert.equal((await call(url)).status,'success');
  const { createHash } = require('node:crypto');
  const { createLocalHumanTool } = require('../modules/localHumanTool');
  const manifest = JSON.parse(await fs.readFile(path.join(__dirname, '../Plugin/DailyNoteManager/plugin-manifest.json.block'), 'utf8'));
  assert.ok(manifest.capabilities.invocationCommands.some(row => row.commandIdentifier === 'archive'));
  const key = 'fixture-human-tool-archive';
  const { server } = createLocalHumanTool({
    tokenHash: createHash('sha256').update(key).digest('hex'),
    allow: { DailyNoteManager:['archive'] },
    dispatch: (_, args) => manager.processToolCall(args),
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1/human/tool';
    await fs.writeFile(src,'isolated HumanTool note');
    const response = await fetch(endpoint, {
      method:'POST', headers:{ Authorization:'Bearer ' + key, 'Content-Type':'application/json' },
      body:JSON.stringify({ name:'DailyNoteManager', arguments:{ command:'archive', urls:url } }),
    });
    assert.equal(response.status,200);
    const receipt=await response.json();
    assert.deepEqual(receipt.mutationPaths,{upserts:[],deletes:[src]});
    await assert.rejects(fs.stat(src),{code:'ENOENT'});
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }

  await fs.writeFile(src,'again');
  const merged = await manager.processToolCall({ command:'organize', urls:url, maid:'V学术', folder:'V学术论文库', Date:'2026-12-07', Content:'合并正文', Tag:'测试' });
  assert.equal(merged.status,'success'); assert.equal(merged.mutationPaths.upserts.length,1); assert.match(await fs.readFile(merged.mutationPaths.upserts[0],'utf8'),/合并正文/);
});
test('the additive archive action preserves an existing native plugin state', async () => {
  const state = require('../modules/nativePluginState');
  const manifest = JSON.parse(await fs.readFile(path.join(__dirname, '../Plugin/DailyNoteManager/plugin-manifest.json.block'), 'utf8'));
  const original = { ...manifest, capabilities: { ...manifest.capabilities,
    invocationCommands: manifest.capabilities.invocationCommands.filter(command => command.commandIdentifier !== 'archive'),
  } };
  const settings = { name:manifest.name, enabled:true, configText:'DebugMode=false\n', contract:state.contract(original) };
  const record = state.apply({ name:manifest.name, manifest, enabled:false }, settings);
  assert.equal(record.enabled, true);
  assert.equal(record.managedState.configText, settings.configText);
  assert.equal(state.apply({ name:manifest.name, manifest:{...manifest, entryPoint:{ script:'other.js' }}, enabled:false }, settings).staleState, true);
});
