'use strict';

(function (factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else globalThis.vcpServerRoutes = factory();
})(function () {
    const paths = Object.freeze({
        chat: '/v1/chat/completions',
        chatWithTools: '/v1/chatvcp/completions',
        models: '/v1/models',
        interrupt: '/v1/interrupt',
        humanTool: '/v1/human/tool',
        weather: '/admin_api/weather',
    });

    // The global VCP setting denotes an HTTP origin, never an API endpoint.
    // Accept past path-bearing values and bare host[:port] during migration.
    function normalizeVcpServerUrl(value) {
        const raw = typeof value === 'string' ? value.trim() : '';
        if (!raw || /^[/?#]/.test(raw) || /[\s\\]/.test(raw)) return '';
        const absolute = /^[a-z][a-z\d+.-]*:\/\//i.test(raw);
        if (!absolute && /^[a-z][a-z\d+.-]*:(?!\d+(?:[/?#]|$))/i.test(raw)) return '';
        const candidate = absolute ? raw : `http://${raw}`;
        try {
            const url = new URL(candidate);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
            return url.origin;
        } catch {
            return '';
        }
    }

    function vcpServerEndpoint(value, route) {
        const origin = normalizeVcpServerUrl(value);
        if (!origin) throw new TypeError('VCP 服务器地址必须是有效的 HTTP(S) URL');
        if (!Object.hasOwn(paths, route)) throw new TypeError(`Unknown VCP route: ${route}`);
        return origin + paths[route];
    }

    function vcpChatUrl(value, enableVcpToolInjection) {
        return vcpServerEndpoint(value, enableVcpToolInjection === true ? 'chatWithTools' : 'chat');
    }

    function postHumanTool(settings, name, args, { signal } = {}) {
        const { humanToolUrl, humanToolToken } = settings ?? {};
        if (!humanToolUrl || !humanToolToken) throw new Error('HumanTool 独立入口或凭据未配置');
        const endpoint = new URL(vcpServerEndpoint(humanToolUrl, 'humanTool'));
        if (endpoint.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
            throw new Error('HumanTool 明文连接仅支持本机回环');
        }
        return fetch(endpoint.href, {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${humanToolToken}` },
            body: JSON.stringify({ name, arguments: args }),
            signal
        });
    }

    async function paired(api) {
        if(!api?.nativeAppRequest)return false;
        const status=await api.nativeAppRequest({});
        return status?.paired===true;
    }
    // Adapt the original window's fetch call, retaining cancellation and SSE.
    function pairedFetch(api,path,{method='GET',body,signal}={}){
        const id=crypto.randomUUID();
        return new Promise((resolve,reject)=>{
            let stream, cancelled=false;
            function begin(type){
                if(!stream)resolve(new Response(new ReadableStream({
                    start(controller){stream=controller;},
                    cancel(){cancelled=true;stream=null;abort();}
                }),{headers:{'content-type':type}}));
            }
            const abort=()=>api.cancelNativeAppRequest(id);
            signal?.throwIfAborted();
            const off=api.onNativeAppChunk(({id:source,chunk})=>{
                if(cancelled||source!==id||signal?.aborted)return;
                begin('text/event-stream');
                stream.enqueue(new Uint8Array(chunk));
            });
            signal?.addEventListener('abort',abort,{once:true});
            api.nativeAppRequest({path,method,body,id}).then(result=>{
                if(cancelled)return;
                if(signal?.aborted||result?.error==='ABORTED')throw new DOMException('Aborted','AbortError');
                if(result?.error)throw Error(result.error);
                if(result.stream){begin(result.type);stream.close();return;}
                resolve(new Response(result.status===204?null:result.text,{status:result.status,headers:{'content-type':result.type}}));
            }).catch(error=>stream?stream.error(error):reject(error)).finally(()=>{
                signal?.removeEventListener('abort',abort);off();
            });
        });
    }
    async function checkOwner(api) {
        const result = await api.nativeAppRequest({check:true});
        if (!result?.owner) throw Error('当前 Core 设备未取得 Owner 会话，请检查连接和设备权限。');
    }
    return Object.freeze({ paired, pairedFetch, checkOwner, normalizeVcpServerUrl, vcpServerEndpoint, vcpChatUrl, postHumanTool });
});