'use strict';
const {validSignedModel}=require('@vcp/core-rules/signed-model');
const labels={activityShare:'调整主动留言',activityWeb:'调整公开资料访问',activityGrant:'开放自主时段',activityPause:'暂停自主活动',activityRevoke:'撤销自主许可',
    activityResume:'恢复自主许可',activityWindow:'另开一次自主时段',activityRenew:'延长自主许可'};
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function decision(target,r,d){
    const {workspace,storageId,controller,owner,topic,deviceId}=target;
    const {kind,operationId,expected}=r;
    const grant=kind==='activityGrant',window=kind==='activityWindow',renew=kind==='activityRenew';
    const id=grant?operationId:r.id;
    const {model,endpoint,directory,until,persona}=d.policy||{};
    if(persona!==undefined && (!persona || typeof persona.alias!=='string' || !persona.alias ||
        /[\p{Cc}\p{Cf}]/u.test(persona.alias) || typeof persona.snapshot!=='string' ||
        !/^[a-f0-9]{64}$/.test(persona.snapshot)))throw Error('ACTIVITY_INVALID');
    const memory=d.policy?.memory;
    if((memory!==undefined && (typeof memory!=='string'||!/^[a-f0-9]{64}$/.test(memory))) ||
        (grant ? r.memory!==memory : Object.hasOwn(r,'memory')))throw Error('ACTIVITY_INVALID');
    const nativeOwner=d.policy?.nativeOwner;
    if((grant?r.nativeOwner!==nativeOwner:Object.hasOwn(r,'nativeOwner')) ||
        (nativeOwner!==undefined && (nativeOwner!==true || memory!==undefined)))
        throw Error('ACTIVITY_INVALID');
    const publicWeb=d.policy?.publicWeb;
    const web=kind==='activityWeb';
    if((publicWeb!==undefined && (!nativeOwner || publicWeb!=='https://api.anysearch.com')) ||
        (web? !nativeOwner || r.publicWeb!==(publicWeb??false) :
            grant?r.publicWeb!==publicWeb:Object.hasOwn(r,'publicWeb')))throw Error('ACTIVITY_INVALID');
    const {project,spaceIdentity}=d.policy||{};
    if(project===undefined ? spaceIdentity!==undefined :
        typeof spaceIdentity!=='string'||!/^[a-f0-9]{64}$/.test(spaceIdentity))throw Error('ACTIVITY_INVALID');
    if((grant?r.project!==project:Object.hasOwn(r,'project')) ||
        project!==undefined && (!nativeOwner || typeof project!=='string' || /[\p{Cc}\p{Cf}]/u.test(project) ||
            !require('node:path').posix.isAbsolute(project) || require('node:path').posix.resolve(project)!==project || project==='/'))
        throw Error('ACTIVITY_INVALID');
    const share=d.policy?.contact==='owner-topic',sharing=kind==='activityShare';
    const shareGrant=d.policy?.shareGrant;
    if(shareGrant!==undefined && (!share || grant || typeof shareGrant!=='string' || !uuid.test(shareGrant)))
        throw Error('ACTIVITY_INVALID');
    if(sharing && (!nativeOwner || r.share!==share || (share && (d.policy.recipient!==topic || shareGrant!==operationId)) ||
        !share && (d.policy.contact!==false || d.policy.recipient!=='self') || until<=Date.now()))
        throw Error('ACTIVITY_INVALID');
    if((share && (!nativeOwner || typeof d.policy.recipient!=='string' || !/^local_[0-9a-f]{64}$/.test(d.policy.recipient))) ||
        (grant ? (r.share!==undefined && r.share!==true) || !!r.share!==share || (share && d.policy.recipient!==topic)
            : !sharing && Object.hasOwn(r,'share')))throw Error('ACTIVITY_INVALID');
    const url=new URL(endpoint);
    // A cloud path belongs to the issuing Core, even on a Windows desktop.
    const path=directory?.startsWith?.('/') ? require('node:path').posix : require('node:path');
    if(!Object.hasOwn(labels,kind)||!uuid.test(id)||!uuid.test(operationId)||!uuid.test(d.domain)||
        !Number.isSafeInteger(expected)||expected<0||!Number.isSafeInteger(until)||
        ((grant||renew)&&(until!==r.until||until<=Date.now()||!(grant&&nativeOwner&&until===8640000000000000)&&until>Date.now()+30*86400000))||
        ((window||grant)&&!(grant&&r.at===null)&&(!Number.isSafeInteger(r.at)||r.at<=Date.now()||r.at>=until))||
        !validSignedModel(model)||url.href!==endpoint||url.username||url.password||url.search||url.hash||
        !(url.protocol==='https:'||url.protocol==='http:'&&url.hostname==='127.0.0.1')||
        !url.pathname.endsWith('/v1/chat/completions')||(nativeOwner?directory!==undefined:typeof directory!=='string'||!path.isAbsolute(directory)||
        /[\p{Cc}\p{Cf}]/u.test(directory)||!directory.endsWith(path.sep+path.join('inbox',id))))throw Error('ACTIVITY_INVALID');
    return {workspace,storageId,controller,owner,topic,principal:'desktop:'+deviceId,domain:d.domain,
        scope:'personal-activity-v1',kind,operationId,id,expected,...((grant||window)&&{at:r.at}),
        ...((web||grant&&publicWeb)&&{publicWeb:r.publicWeb}),...(grant&&nativeOwner&&{nativeOwner}),...(grant&&project&&{project}),...(sharing?{share}:grant&&share&&{share:true}),...(grant&&memory&&{memory}),...((grant||renew)&&{until}),policy:{purpose:'personal',...(publicWeb&&{publicWeb}),access:nativeOwner?'owner':'read',tool:nativeOwner?'native':'R3Source',...(nativeOwner?{nativeOwner:true,...(project&&{project,spaceIdentity})}:{directory}),
            ...(memory && {memory}),
            ...(persona && {persona:{alias:persona.alias,snapshot:persona.snapshot}}),
            ...(shareGrant && {shareGrant}),recipient:share?d.policy.recipient:'self',contact:share?'owner-topic':false,retention:'choice-only',model,endpoint,until}};
}
function explain(d){
    const p=d.policy;
    const time=ms=>new Date(ms).toLocaleString('zh-CN',{hour12:false});
    if(p.nativeOwner)return [p.until===8640000000000000?'本人原生权限 · 持续至撤销。':'本人原生权限 · 许可截止 '+time(p.until)+'（本机时间）。',
        '可随时暂停或撤销。退出桌面后，在线的 Core 仍可在许可范围内运行。',
        '主体 '+d.owner+' · '+d.workspace+' · 存储 '+d.storageId+' · 许可 '+d.id+' · 当前版本 '+d.expected,
        ...(p.persona?['原生人格 '+p.persona.alias+' · '+p.persona.snapshot.slice(0,12)]:[]),
        ...(p.publicWeb?['允许自主搜索和阅读公开网页。查询词和网址会发送到 AnySearch（'+p.publicWeb+'），由该服务获取网页。服务方可能留存请求。不使用私人浏览器、登录态或发帖，不得提交私人资料。']:
            d.kind==='activityWeb'?['关闭公开搜索和网页读取。']:[]),
        ...(d.kind==='activityShare'?[d.share?'开启主动留言，目标仅为当前单聊。':'关闭主动留言。此前尚未送达的定时留言也将失效，重新开启不会补发。']:[]),
        d.kind==='activityWeb'||d.kind==='activityShare'?'保留原有休息和唤醒安排。':d.at?'最早 '+time(d.at)+' 开始，随后自行安排。':'不新增唤醒。可自主休息。',
        '可读本人话题，读写、整理个人日记。'+(p.project?
            '可自主读取、创建和修改本人独立工程中的源码，运行隔离实验和测试，通过验证后写入。工程目录 '+p.project+'（目录身份 '+p.spaceIdentity.slice(0,10)+'）':'可读取绑定工程。'),
        p.contact==='owner-topic'?'允许主动给 Jenn 留言，仅限签署时的本人单聊 '+p.recipient+'。可即时或在许可期内定时送达，留言进入共享记录，不触发自动回复。':'仅自己使用，不主动留言。',
        '唤醒时可带入本人近期对话、摘要、时间线、最近日记、上次活动及留言后的交流。',
        '人格、上述内容和工具结果可发给 '+p.model+' · '+p.endpoint+'，使用已有额度。服务方留存无法核验。',
        '活动只保存安排与执行凭据，原生工具的实际写入会保留。'];
    return ['独立于聊天和委托。仅本人临时思考或阅读，也可以休息。不会自动联系任何人或交付成果。',
        '主体 '+d.owner+' · '+d.workspace+' · 存储 '+d.storageId,'许可 '+d.id+' · 当前版本 '+d.expected,
        ...(p.persona?['原生人格 '+p.persona.alias+' · 版本摘要 '+p.persona.snapshot.slice(0,12)+
            '。仅使用本次确认的版本，不继承其他身份、日记或工具权限。']:[]),
        d.at?'开放一次选择，最早 '+time(d.at)+'。此后可自行安排下次时间。':
            d.kind==='activityGrant'?'暂不开启首次选择。':'不新增选择机会，不重放旧工作。',
        '原生 R3Source 仅可读取此专属目录的 .txt 和 .md 文件（最多 12 份，合计 48 KiB）。只放合成或公开材料。',
        ...(p.memory?['本时段可按需只读本人原生日记的最新一篇（最多 48 KiB）。内容可发给下列模型。每次自动核权，不含共享日记、对话历史、写入或转发。']:[]),
        p.directory,'人格、目录标题和选读内容可发送给 '+p.model+' · '+p.endpoint+'。使用已有模型额度，服务方留存无法核验。',
        '本机只记录必要选择、时间与效果凭据。无正文归档、写入或分享权。',
        '许可截止 '+time(p.until)+'。可随时暂停或撤销。退出客户端时需选择保留后台。'];
}
module.exports={labels,decision,explain};
