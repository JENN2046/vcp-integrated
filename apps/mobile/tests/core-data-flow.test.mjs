import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parse} from 'vue/compiler-sfc';
import {compile,createSSRApp} from 'vue';
import {renderToString} from 'vue/server-renderer';

test('F10 mobile Core settings disclose storage, sync and model transfer before and after pairing',async t=>{
    const {descriptor,errors}=parse(readFileSync(new URL('../src/App.vue',import.meta.url),'utf8'));
    assert.deepEqual(errors,[]);
    const settings=descriptor.template.content.split('<main v-if="settingsOpen||!paired"')[1].split('<form')[0];
    const render=compile('<main '+settings+'</main>');
    const view=(paired,mode)=>renderToString(createSSRApp({data:()=>({paired,server:{mode}}),render}));
    const before=await view(false,'core'),after=await view(true,'core');
    t.diagnostic(JSON.stringify({before,after}));
    for(const html of [before,after]){
        for(const word of ['主聊','正式分叉','保存','授权','同步','远程 Core','本机 Core','云端模型','发送'])assert.ok(html.includes(word),word);
    }
    assert.doesNotMatch(await view(true,'legacy'),/正式分叉/);
});
