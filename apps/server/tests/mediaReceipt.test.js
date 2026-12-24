'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {mediaInput} = require('../Plugin/ImageProcessor/mediaInput');
const config = {MultiModalModel:'base',MultiModalAudioModel:'audio',MultiModalVideoModel:'video'};

test('provider format selection preserves VCP media identity and legacy defaults', () => {
    for (const mime of ['image/png','audio/mpeg','audio/wav','video/mp4']) {
        const url = 'data:'+mime+';base64,QUJD';
        const original = {model:'base',part:{type:'image_url',image_url:{url}}};
        assert.deepEqual(mediaInput(url,{MultiModalModel:'base'}),original);
        const projected = mediaInput(url,config);
        if (mime.startsWith('audio')) assert.deepEqual(projected,{model:'audio',part:{
            type:'input_audio',input_audio:{format:mime==='audio/mpeg'?'mp3':'wav',data:'QUJD'}}});
        else if (mime.startsWith('video')) assert.deepEqual(projected,{model:'video',part:{type:'video_url',video_url:{url}}});
        else assert.deepEqual(projected,original);
    }
});

test('simultaneous receipt recovery joins a cold translation; subsequent loads use native SQLite', async t => {
    const fs = require('node:fs/promises');
    const root = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'media-resume-'));
    const previous = process.env.VCP_PLUGIN_DATA_DIR;
    process.env.VCP_PLUGIN_DATA_DIR = root;
    const plugin = require('../Plugin/ImageProcessor/image-processor');
    const calls = [];
    const server = require('node:http').createServer(async (req,res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        calls.push(JSON.parse(raw));
        await new Promise(resolve => setTimeout(resolve,100));
        res.end(JSON.stringify({choices:[{message:{content:'The synthetic sample says number 4217.'}}]}));
    });
    t.after(async () => {
        await plugin.shutdown();
        server.close();
        if (previous === undefined) delete process.env.VCP_PLUGIN_DATA_DIR;
        else process.env.VCP_PLUGIN_DATA_DIR = previous;
        await fs.rm(root,{recursive:true,force:true});
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const cfg = {MultiModalModel:'fixture',MultiModalPrompt:'describe',API_Key:'fixture',API_URL:'http://127.0.0.1:'+server.address().port};
    const audio = {type:'image_url',image_url:{url:'data:audio/mpeg;base64,QUJD'}};
    const read = () => plugin.processMessages([{role:'user',content:[audio]}]);
    await plugin.initialize(cfg);
    assert.equal(plugin.cachedDescription(audio.image_url.url),undefined);
    const [one,two] = await Promise.all([read(),read()]);
    assert.deepEqual(one,two);
    assert.match(one[0].content[0].text,/4217/);
    assert.equal(calls.length,1);
    await plugin.shutdown();
    await plugin.initialize(cfg);
    assert.match(plugin.cachedDescription(audio.image_url.url),/4217/);
    assert.equal(plugin.cachedDescription(audio.image_url.url+'AA'),undefined);
    assert.deepEqual(await read(),one);
    assert.equal(calls.length,1);
});
