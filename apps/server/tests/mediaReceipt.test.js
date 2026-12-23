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
