'use strict';

// VCP uses image_url for all three kinds internally. Change only the
// provider request, never the URI used by the native SQLite cache.
function mediaInput(url, config) {
    const audio = /^data:audio\/([\w.+-]+);base64,/i.exec(url);
    if (audio && config.MultiModalAudioModel) {
        const mime = audio[1].toLowerCase();
        const format = ({mpeg:'mp3', 'x-wav':'wav', 'mp4':'m4a'})[mime] || mime;
        return {model: config.MultiModalAudioModel,
            part:{type:'input_audio',input_audio:{format,data:url.slice(audio[0].length)}}};
    }
    if (/^data:video\//i.test(url) && config.MultiModalVideoModel) {
        return {model: config.MultiModalVideoModel, part:{type:'video_url',video_url:{url}}};
    }
    return {model:config.MultiModalModel, part:{type:'image_url',image_url:{url}}};
}

module.exports = {mediaInput};
