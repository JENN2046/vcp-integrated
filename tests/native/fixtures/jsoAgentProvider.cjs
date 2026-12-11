'use strict';

const names = { url: 'VCP_JSO_DINGTALK_PROVIDER_URL', model: 'VCP_JSO_DINGTALK_PROVIDER_MODEL',
    apiKey: 'VCP_JSO_DINGTALK_PROVIDER_API_KEY' };

function providerPreflight(env) {
    const url = URL.parse(env[names.url] ?? '');
    const validUrl = url && env[names.url] === url.origin &&
        (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port));
    const validModel = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(env[names.model] ?? '') &&
        env[names.model] !== 'synthetic';
    const check = (key, valid) => env[key] ? (valid ? 'valid' : 'invalid') : 'missing';
    return { url: check(names.url, validUrl), model: check(names.model, validModel), ready: !!(validUrl && validModel) };
}

module.exports = { names, providerPreflight };
