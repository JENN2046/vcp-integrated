import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createRendererFixture, disposeFixture} from './message-renderer-fixture.mjs';
import {createChatHistoryMutationAuthority} from '../modules/chat/chatHistoryMutationAuthority.js';
import {createChatRepository} from '../modules/chat/chatRepository.js';
import {stripHiddenToolResults} from '../modules/renderer/toolResultRegions.js';

const require = createRequire(import.meta.url);
const {CoreSingleClient} = require('../modules/services/nativeSync/coreSingleClient.js');
const handlers = require('../modules/ipc/nativeHistoryHandlers.js');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('shared result visibility uses the versioned edit and does not claim success on a stale snapshot', async () => {
    const id = 'tool-card-message';
    const content = '[[VCP调用结果信息汇总:\n- 工具名称: Demo\n- 执行状态: ✅ SUCCESS\n- 返回内容: sample-731\nVCP调用结果结束]]';
    let saved = {id, role:'assistant', content, revision:1, timestamp:1};
    let rejectEdit = false;
    const sent = [];
    const client = Object.assign(Object.create(CoreSingleClient.prototype), {
        owns: () => true, mapping: d => d, route: (_,path) => path,
        history: async () => ({history:[structuredClone(saved)],syncEnabled:true,core:true,revision:'r'+saved.revision,seq:saved.revision}),
        runtime:{send:async (path,{body}) => {
            sent.push([path, body.revision, body.remove]);
            if (rejectEdit) throw Object.assign(new Error('conflict'),{code:'MESSAGE_REVISION_CONFLICT'});
            saved = {...saved, content:body.text, revision:saved.revision+1};
        }}
    });
    const ipc = new Map();
    handlers.initialize({ipcMain:{handle:(k,h)=>ipc.set(k,h)},historyMutationQueue:{coreClient:client}});
    const repository = createChatRepository({
        getNativeHistorySnapshot:(...args)=>ipc.get('native-history:snapshot')({},...args),
        commitNativeHistoryMessages:(...args)=>ipc.get('native-history:messages')({},...args),
    });
    const authority = createChatHistoryMutationAuthority({repository});
    const f = await createRendererFixture(content,{toolPresentation:'legacy'},undefined,{}, {},authority);
    try {
        f.historyRef.set([structuredClone(saved)]);
        const button = f.messageItem.querySelector('.vcp-tool-result-delete-btn');
        async function click(){
            button.click();
            for (let i=0; i<80 && button.disabled; i++) await wait(5);
            assert.equal(button.disabled,false);
            assert.ok(button.isConnected);
        }
        await click();
        assert.equal(button.dataset.vcpHidden,'true');
        assert.doesNotMatch(stripHiddenToolResults(saved.content),/sample-731/);
        assert.equal(f.historyRef.get()[0].revision,2);
        rejectEdit = true;
        await click();
        assert.equal(button.dataset.vcpHidden,'true');
        assert.equal(f.historyRef.get()[0].content,saved.content);
        rejectEdit = false;
        await click();
        assert.equal(button.dataset.vcpHidden,'false');
        assert.equal(saved.content,content);
        assert.deepEqual(sent,[1,2,2].map(rev=>['messages/'+id,rev,false]));
    } finally { await authority.dispose(); await disposeFixture(f); }
});

test('a previously scheduled history callback cannot replace text arriving during active stream recovery', async () => {
    const f = await createRendererFixture('');
    try {
        const p=f.streamProjection, id='tool-card-message';
        const ctx={agentId:'tool-card-agent',topicId:'tool-card-topic'};
        const root=f.messageItem.parentElement;
        const append=text=>p.appendStreamChunk(id,text,ctx);
        await p.startStreamingMessage({...f.historyRef.get()[0],...ctx}, f.messageItem);
        append('FIRST\n\nSECOND\n\nTHIRD\n\n');
        await wait(120);
        assert.match(root.textContent,/THIRD/);
        f.messageItem.remove();
        append('REBUILT\n\n');
        for(let i=0;i<80&&!root.querySelector('.md-content');i++)await wait(2);
        assert.match(root.textContent,/REBUILT/);
        append('LAST-INCREMENT\n\n');
        await wait(150);
        assert.match(root.textContent,/LAST-INCREMENT/);
        assert.equal(root.querySelectorAll('[data-message-id="tool-card-message"]').length,1);
    } finally { await disposeFixture(f); }
});
