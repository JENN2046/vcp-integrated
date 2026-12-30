import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parse} from 'vue/compiler-sfc';
import {compile,createSSRApp} from 'vue';
import {renderToString} from 'vue/server-renderer';

test('S5 mobile activity renders projected facts as text, no control or private body',async()=>{
    const source=readFileSync(new URL('../src/App.vue',import.meta.url),'utf8');
    const template=parse(source).descriptor.template.content;
    const card=template.match(/<article [^>]*aria-label="自主活动">[\s\S]*?<\/article>/u)?.[0];
    assert.ok(card);
    const render=compile(card);
    const view=activity=>renderToString(createSSRApp({data:()=>({responsibilities:{activity}}),render}));
    const html=await view({toggle:true,next:'等待唤醒',waiting:true,at:123456789,
        receipt:{decision:'保持安静',actions:[{name:'<test>',label:'已返回',target:'Core',result:'HIDDEN'}]}});
    assert.match(html,/保持安静/);
    assert.match(html,/&lt;test&gt; · Core · 已返回/);
    assert.match(html,/下次唤醒/);
    assert.doesNotMatch(html,/<button|<input|HIDDEN/);
    assert.doesNotMatch(await view(undefined),/自主活动/);
    assert.match(await view({toggle:true,next:'等待核对，不自动重做'}),/不自动重做/);
});
