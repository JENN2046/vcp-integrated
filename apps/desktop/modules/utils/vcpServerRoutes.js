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

    // Only an explicit standalone result may select credentials from settings.
    async function connectionStatus(api, options = {}) {
        const status = await api?.nativeAppRequest?.(options);
        if (status?.error === 'CORE_PAIR_REQUIRED') throw Error('请在主窗口重新连接已配对的 Core。');
        if (status?.error || typeof status?.paired !== 'boolean') throw Error('Core 连接暂不可用，请恢复连接后重试。');
        return status;
    }
    async function paired(api) {
        return (await connectionStatus(api)).paired;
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
    // Stateless helpers (translation, title, tags, widgets) do not own chat
    // history. Only standalone VCP needs to construct an API Authorization header.
    function auxiliaryChat({api,apps,url,key,fetcher=fetch},payload,signal) {
        const options = {method:'POST',body:JSON.stringify(payload),signal};
        if (apps) return apps.chat(options);
        if (api) return pairedFetch(api,'/ai/chat',options);
        if (!url || !key) throw Error('未配置 VCP 对话连接');
        return fetcher(vcpChatUrl(url),{...options,redirect:'error',
            headers:{'Content-Type':'application/json',Authorization:'Bearer '+key}});
    }

    // Resolve one transport per page. Once paired, an expired/revoked session
    // must never fall through to a stored password or replay a submission.
    async function adminConnection(api, {settings, credentials, interactive=false}={}) {
        const status = await connectionStatus(api, {check:true});
        if (status?.paired) {
            if (!status.owner) throw Error('当前 Core 设备未取得 Owner 会话，请检查连接和设备权限。');
            return {paired:true, request:(path,options)=>pairedFetch(api,path,options)};
        }
        if (interactive && !credentials) return null;
        settings ??= await api.loadSettings();
        const origin = normalizeVcpServerUrl(settings?.vcpServerUrl);
        if (!origin) throw Error('请先在主设置中配置 VCP 服务器 URL');
        const account = typeof credentials === 'function' ? await credentials(settings)
            : credentials ?? await api.loadForumConfig();
        if (!account?.username || !account.password) throw Error('请在论坛模块登录并保存管理员凭据');
        const bytes = new TextEncoder().encode(account.username + ':' + account.password);
        const auth = 'Basic ' + btoa(Array.from(bytes, b=>String.fromCharCode(b)).join(''));
        return {
            paired:false, replyUsername:account.replyUsername || account.username,
            request(path,options={}) {
                const url = new URL('/admin_api'+path,origin);
                if (!path.startsWith('/') || url.origin!==origin || !url.pathname.startsWith('/admin_api/'))
                    throw Error('Invalid VCP admin path');
                return fetch(url.href,{...options,redirect:'error',credentials:'omit',
                    headers:{'Content-Type':'application/json',...options.headers,Authorization:auth}});
            }
        };
    }

    return Object.freeze({ connectionStatus, paired, pairedFetch, adminConnection, auxiliaryChat, normalizeVcpServerUrl, vcpServerEndpoint, vcpChatUrl, postHumanTool });
});