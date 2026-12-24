'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { BOX, coreFixture, host, localProvider } = require('./fixtures/coreSingleHarness.cjs');
const { createGrantReader, createWorkAuthority } = require(BOX + '/core/nativeCapabilityGrants');
const native = require(BOX + '/modules/requestExecutionContext');
const diary = require(BOX + '/modules/nativeDiaryAuthority');
const DirectDiaryTextProcessor = require(BOX + '/Plugin/RAGDiaryPlugin/DirectDiaryTextProcessor');

async function grants(directory, workspace, agents, extra = {}) {
    const file = path.join(directory, 'native-capability-grants.json');
    const pending = file + '.pending';
    await fs.writeFile(pending, JSON.stringify({ version: 1, workspace, agents, ...extra }), { mode: 0o600 });
    await fs.rename(pending, file);
}

test('native text diary reads honor identity, roots and live revocation while standalone keeps native behavior', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'core-diary-scope-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    await fs.mkdir(path.join(directory, 'Harbor'));
    await fs.mkdir(path.join(directory, 'Other'));
    await fs.writeFile(path.join(directory, 'Harbor/diary.txt'), 'authorized native note');
    await fs.writeFile(path.join(directory, 'Other/hidden.txt'), 'hidden native note');
    await fs.symlink('../Other/hidden.txt', path.join(directory, 'Harbor/linked.txt'));
    await grants(directory, 'workspace', { 'agent-a': { diaries: ['Harbor'] } });
    const read = createGrantReader(directory);
    const create = (id, workspace = 'workspace') => createWorkAuthority(read, workspace, id, () => {});
    const inTurn = (authority, run) => native.runCoreTurn({
        workId: 'diary-work', coreNativeAuthority: authority, signal: new AbortController().signal, fence() {}
    }, run);
    const processor = new DirectDiaryTextProcessor();
    processor.setDailyNoteRootPath(directory);
    const prompt = '{{Harbor日记本}}';
    const authority = create('agent-a');
    await inTurn(authority, async () => {
        const allowed = await processor.processContent(prompt);
        assert.match(allowed, /authorized native note/);
        assert.doesNotMatch(allowed, /hidden native note/);
        assert.equal(await processor.processContent('{{Other日记本}}'), '');
        const oldBlock = '<!-- VCP_RAG_BLOCK_START {"dbName":"Harbor"} -->stale<!-- VCP_RAG_BLOCK_END -->';
        assert.equal(diary.canRefresh(oldBlock), false);
        assert.equal(diary.stripOldBlocks([{ role: 'system', content: oldBlock }])[0].content, '');
        diary.rememberBlock(oldBlock);
        assert.equal(diary.canRefresh(oldBlock), true);
        await grants(directory, 'workspace', {});
        assert.throws(native.assertDispatch, { code: 'CORE_NATIVE_CAPABILITY_REVOKED' });
        assert.equal(await processor.processContent(prompt), '');
    });
    await grants(directory, 'workspace', { 'agent-a': { diaries: ['Harbor'] } });
    assert.equal(await inTurn(create('agent-b'), () => processor.processContent(prompt)), '');
    assert.equal(await inTurn(create('agent-a', 'different-workspace'), () => processor.processContent(prompt)), '');
    assert.match(await processor.processContent('{{Other日记本}}'), /hidden native note/);
});

test('Core memory tools follow workspace history with explicit narrower routes', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { core, workspace, directory } = f;
    const source = await f.define({});
    const sourceOwner = core.local.row(workspace, source.key).owner_id;
    await core.local.defineAgent(sourceOwner, {
        config: { name: 'Fixture', model: 'synthetic', systemPrompt: 'Isolated fixture.' }
    }, () => {});
    const peer = 'peer-agent';
    const destination = await f.define({ ownerId: peer, topicId: 'peer-topic', name: 'Peer archive',
        config: { name: 'Peer fixture', model: 'peer-model', systemPrompt: 'Fixture only' } });
    const actor = core.local.actor;
    const origin = { ...core.topic(actor, workspace, source.key, 'execute'), actor };
    const target = core.topic(actor, workspace, destination.key, 'read');
    core.store.ensureConversation(target);
    core.store.insertMessage({ id: 'peer_history', key: target.key, role: 'user', content: 'Peer archive marker' });
    const authority = () => createWorkAuthority(core.readNativeGrants, workspace, origin.ownerId, () => {}, { kind: 'owner' });
    const run = (fn) => native.runCoreTurn({ workId: 'peer-read-work',
        coreNativeAuthority: authority(), signal: new AbortController().signal, fence() {} }, fn);
    const args = { maid: 'Peer fixture', command: 'GetTopicContent', topic_id: destination.key };
    await assert.rejects(run(() => core.memoryTool(origin, 'TopicMemo', args)), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    await grants(directory, workspace, {}, { version: 3, personalMemory: {} });
    assert.match(await run(() => core.memoryTool(origin, 'TopicMemo', args)), /Peer archive marker/);
    if (process.env.VCP_CORE_CDS_BINARY) {
        const result = await run(() => core.memoryTool(origin, 'DeepMemo', { agentId: peer, keyword: 'Peer archive marker' }));
        assert.match(JSON.stringify(result), /Peer archive marker/);
    }
    await grants(directory, workspace, { [origin.ownerId]: { TopicMemo: [], DeepMemo: [] } }, { version: 3 });
    await assert.rejects(run(() => core.memoryTool(origin, 'TopicMemo', args)), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    await assert.rejects(run(() => core.memoryTool(origin, 'DeepMemo', { agentId: peer, keyword: 'marker' })),
        { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    assert.equal(provider.calls.length, 0);
});


test('native public diaries share only inside an active persona and preserve existing exclusions', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'core-public-diary-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const workspace = 'personal';
    const read = createGrantReader(directory, id => id === 'Reader');
    const current = (space = workspace) => createWorkAuthority(read, space, 'Reader', () => {}, { kind: 'owner' });
    const privateRoutes = { Owner: { diaries: ['公共的既有私密', 'Owner notes'] } };
    await grants(directory, workspace, privateRoutes, { version: 3, personalMemory: { '公共_排除': null } });
    const access = current();
    assert(access.allows('diaries', '公共的资料'));
    assert(!access.allows('diaries', '公共的既有私密'));
    assert(!access.allows('diaries', '公共_排除'));
    assert(!access.allows('diaries', 'Owner notes'));
    assert(!access.allows('diaries', '公共的资料/../Owner notes'));
    assert(!access.allows('diaryWrites', '公共的资料'));
    assert(!current('other').allows('diaries', '公共的资料'));
    const shared = '公共的资料';
    await fs.mkdir(path.join(directory, shared));
    await fs.mkdir(path.join(directory, 'Private'));
    const relative = path.join(shared, 'note.txt');
    const file = path.join(directory, relative);
    const privateSource = path.join(directory, 'Private', 'note.txt');
    const checksum = require('node:crypto').createHash('md5').update('public source').digest('hex');
    await fs.writeFile(file, 'public source');
    await fs.writeFile(privateSource, 'public source');
    await fs.symlink(privateSource, path.join(directory, shared, 'link.txt'));
    await fs.link(privateSource, path.join(directory, shared, 'hard.txt'));
    const run = fn => native.runCoreTurn({ coreNativeAuthority: access }, fn);
    assert(run(() => diary.matchesPublicSource(directory, relative, shared, checksum)));
    assert(!run(() => diary.matchesPublicSource(directory, path.join(shared, 'link.txt'), shared, checksum)));
    assert(!run(() => diary.matchesPublicSource(directory, path.join(shared, 'hard.txt'), shared, checksum)));
    await fs.writeFile(file, 'replacement with stale indexed checksum');
    assert(!run(() => diary.matchesPublicSource(directory, relative, shared, checksum)));
    await grants(directory, workspace, privateRoutes, { version: 3, personalMemory: { '公共的资料': null } });
    assert.throws(() => access.assertCurrent(), { code: 'CORE_NATIVE_CAPABILITY_REVOKED' });
});

test('Core dependency injection loads RAG without consulting execution bridges', async () => {
    const { createDefaultDependencyBridgeRegistry } = require(BOX + '/modules/pluginBridgeRegistry');
    const registry = createDefaultDependencyBridgeRegistry();
    const manager = { index: 'fixture' };
    const manifest = { name: 'RAGDiaryPlugin' };
    await native.runCoreTurn({ workId: 'dependency-fixture' }, async () => {
        const dependencies = await registry.buildDependencies(manifest, {}, {
            vectorDBManager: manager,
            getMessagePreprocessor() { return null; },
            debugLog() {}
        });
        assert.equal(dependencies.vectorDBManager, manager);
    });
});

test('native resource checks share a snapshot and refresh at the next dispatch', () => {
    let reads = 0;
    let grants = { diaries: ['Harbor'], TopicMemo: ['peer'] };
    const authority = createWorkAuthority(() => { reads++; return grants; }, 'sandbox', 'agent-a', () => {});
    assert.equal(authority.allows('TopicMemo', 'agent-a'), true);
    assert.equal(authority.allows('DeepMemo', 'agent-a'), true);
    assert.equal(reads, 0);
    assert.equal(authority.allows('diaries', 'Harbor'), true);
    assert.equal(authority.allows('TopicMemo', 'peer'), true);
    assert.equal(authority.allows('TopicMemo', 'other'), false);
    assert.equal(reads, 1);
    grants = { diaries: ['Harbor'] };
    assert.throws(() => authority.assertCurrent(), { code: 'CORE_NATIVE_CAPABILITY_REVOKED' });
    assert.equal(reads, 2);
});

test('native DailyNoteSearcher pre-effect scope rejection settles as a known tool error, not an unknown side effect',async t=>{
    const directory=await fs.mkdtemp(path.join(os.tmpdir(),'core-diary-denial-receipt-'));
    t.after(()=>fs.rm(directory,{recursive:true,force:true}));
    await fs.mkdir(path.join(directory,'Other'));
    await fs.writeFile(path.join(directory,'Other','note.txt'),'private fixture');
    await grants(directory,'workspace',{reader:{diaries:[]}});
    const read=createGrantReader(directory),settlements=[],dispatches=[];
    const old=process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH=directory;
    t.after(()=>{if(old===undefined)delete process.env.KNOWLEDGEBASE_ROOT_PATH;else process.env.KNOWLEDGEBASE_ROOT_PATH=old;});
    const searcher=require(BOX+'/Plugin/DailyNoteSearcher/DailyNoteSearcher');
    await native.runCoreTurn({workId:'denial-fixture',signal:new AbortController().signal,fence(){},
        coreNativeAuthority:createWorkAuthority(read,'workspace','reader',()=>{}),
        bridge:{onToolDispatch:x=>dispatches.push(x),onToolSettled:x=>settlements.push(x)}},async()=>{
        await assert.rejects(native.trackToolInvocation({pluginName:'DailyNoteSearcher'},async dispatch=>{
            try { return await dispatch(()=>searcher.processToolCall({folder:'Other',query:'private fixture'})); }
            catch (error) {
                assert.equal(error.code,'CORE_NATIVE_CAPABILITY_DENIED');
                // Native result formatting wraps this original error.
                throw Error('wrapped native denial: '+error.message);
            }
        }),/CORE_NATIVE_CAPABILITY_DENIED/);
        assert.doesNotThrow(native.assertDispatch);
    });
    assert.equal(dispatches.length,1);
    assert.equal(settlements.length,1);
    assert.equal(settlements[0].outcome,'error');
    assert.equal(settlements[0].errorCode,'CORE_NATIVE_CAPABILITY_DENIED');
});

test('DailyNote resolves native commands before the v3 folder and author checks',async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'note-command-'));
    const prior=process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH=root;
    const mod=require.resolve(BOX+'/Plugin/DailyNote/dailynote.js'),cached=require.cache[mod];
    delete require.cache[mod];
    const daily=require(mod);
    t.after(async()=>{
        delete require.cache[mod];if(cached)require.cache[mod]=cached;
        if(prior===undefined)delete process.env.KNOWLEDGEBASE_ROOT_PATH;else process.env.KNOWLEDGEBASE_ROOT_PATH=prior;
        await fs.rm(root,{recursive:true,force:true});
    });
    const grant={version:3,personalMemory:{nobao:'Nuobao',peer:'Other'}};
    await grants(root,'personal',{},grant);
    const read=createGrantReader(root,id=>id==='nobao');
    const auth=createWorkAuthority(read,'personal','nobao',()=>{},{kind:'owner'});
    await native.runCoreTurn({workId:'daily-command',signal:new AbortController().signal,fence(){},coreNativeAuthority:auth},async()=>{
        const content='isolated marker 1234567890';
        const args={command:'CreateDailyNote',folder:'Nuobao',title:'fixture',content,Tag:'synthetic'};
        daily.assertCoreAuthority(args);
        assert.equal(args.command,'create');assert.equal(args.maid,'nobao');
        const created=await native.withResource(args.folder,()=>daily.dispatchCommand(Object.freeze(args)));
        assert.equal(created.status,'success');
        const update={target:content,replace:'revised synthetic marker',content:'must not append'};
        daily.assertCoreAuthority(update);
        assert.equal(update.command,'update');
        assert.equal((await native.withResource(update.folder,()=>daily.dispatchCommand(update))).status,'success');
        assert.equal((await fs.readdir(path.join(root,'Nuobao'))).length,1);
        for(const arg of [{Content:content},{command:' CrEaTe ',contentText:content}]){
            daily.assertCoreAuthority(arg);assert.equal(arg.command,'create');assert.equal(arg.folder,'Nuobao');
        }
        for(const change of [{folder:'Other'},{Folder:'Other'},{maid:'peer'},{folder:'../Other'}]){
            assert.throws(()=>daily.assertCoreAuthority({...args,...change,command:'CreateDailyNote'}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
        }
        assert.throws(()=>daily.assertCoreAuthority({command:'typo'}),{code:'DAILY_NOTE_INVALID_COMMAND'});
        await grants(root,'personal',{}, {...grant,personalMemory:{nobao:null}});
        assert.throws(()=>daily.assertCoreAuthority({...args}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    });
});
