'use strict';
const labels={activityGrant:'开放自主时段',activityPause:'暂停自主活动',activityRevoke:'撤销自主许可',
    activityResume:'恢复自主许可',activityWindow:'另开一次自主时段',activityRenew:'延长自主许可'};
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function decision(target,r,d){
    const {workspace,storageId,controller,owner,topic,deviceId}=target;
    const {kind,operationId,expected}=r;
    const grant=kind==='activityGrant',window=kind==='activityWindow',renew=kind==='activityRenew';
    const id=grant?operationId:r.id;
    const {model,endpoint,directory,until}=d.policy||{};
    const url=new URL(endpoint);
    if(!Object.hasOwn(labels,kind)||!uuid.test(id)||!uuid.test(operationId)||!uuid.test(d.domain)||
        !Number.isSafeInteger(expected)||expected<0||!Number.isSafeInteger(until)||
        ((grant||renew)&&(until!==r.until||until<=Date.now()||until>Date.now()+30*86400000))||
        ((window||grant)&&!(grant&&r.at===null)&&(!Number.isSafeInteger(r.at)||r.at<=Date.now()||r.at>=until))||
        !/^[a-zA-Z0-9_.:/-]{1,128}$/.test(model)||url.href!==endpoint||url.username||url.password||url.search||url.hash||
        !(url.protocol==='https:'||url.protocol==='http:'&&url.hostname==='127.0.0.1')||
        !url.pathname.endsWith('/v1/chat/completions')||typeof directory!=='string'||!directory.startsWith('/')||
        /[\p{Cc}\p{Cf}]/u.test(directory)||!directory.endsWith('/inbox/'+id))throw Error('ACTIVITY_INVALID');
    return {workspace,storageId,controller,owner,topic,principal:'desktop:'+deviceId,domain:d.domain,
        scope:'personal-activity-v1',kind,operationId,id,expected,...((grant||window)&&{at:r.at}),
        ...((grant||renew)&&{until}),policy:{purpose:'personal',access:'read',tool:'R3Source',directory,
            recipient:'self',contact:false,retention:'choice-only',model,endpoint,until}};
}
function explain(d){
    const p=d.policy;
    const time=ms=>new Date(ms).toLocaleString('zh-CN',{hour12:false});
    return ['独立于聊天和委托。仅本人临时思考或阅读，也可以休息。不会自动联系任何人或交付成果。',
        '主体 '+d.owner+' · '+d.workspace+' · 存储 '+d.storageId,'许可 '+d.id+' · 当前版本 '+d.expected,
        d.at?'开放一次选择，最早 '+time(d.at)+'。此后可自行安排下次时间。':
            d.kind==='activityGrant'?'暂不开启首次选择。':'不新增选择机会，不重放旧工作。',
        '原生 R3Source 仅可读取此专属目录的 .txt 和 .md 文件（合计 48 KiB）。只放合成或公开材料。',
        p.directory,'人格、目录标题和选读内容可发送给 '+p.model+' · '+p.endpoint+'。使用已有模型额度，服务方留存无法核验。',
        '本机只记录必要选择、时间与效果凭据。无正文归档、写入或分享权。',
        '许可截止 '+time(p.until)+'。可随时暂停或撤销。退出客户端时需选择保留后台。'];
}
module.exports={labels,decision,explain};
