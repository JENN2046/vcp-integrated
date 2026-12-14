const el=id=>document.getElementById(id);
let view={state:'off'},pending=null,sequence=0;
const disconnected=state=>['off','blocked','unreachable','unavailable'].includes(state);
async function update(action){
    // Polling must not consume a click. A denial or disconnect takes
    // precedence even while a preview or an earlier poll is in flight.
    if(pending && pending!=='status' && !['deny','disconnect'].includes(action))return;
    if(pending==='status' && action==='status')return;
    const ticket=++sequence;
    pending=action;
    try{
        const last=view;
        const next=await chrome.runtime.sendMessage({action,id:view.id});
        if(ticket!==sequence)return;
        view=next;
        if(view.error)el('notice').textContent='未发送。请确认是普通网页，回到该标签页并重新打开扩展。';
        else if(action!=='status'||view.id)el('notice').textContent='';
        else if(last.id&&!view.id)el('notice').textContent='本次请求已结束。';
        el('state').textContent=({off:'未连接',connecting:'连接中',blocked:'未获授权',unreachable:'本机连接中断',unavailable:'Core 暂不可用',reconnecting:'重新连接中',online:'已连接'})[view.state];
        const off=disconnected(view.state);
        el('tip').textContent=view.state==='blocked'?'请检查配对是否有效，以及这台设备是否已获得单页读取权限。':
            view.state==='unreachable'?'请启动 VCPChat，确认单页分享已启用，再点击连接。':
            view.state==='unavailable'?'请检查网络和 VCPChat 的 Core 连接，恢复后再点击连接。':
            view.state==='reconnecting'?'正在重新连接，请勿重复发送请求。':
            view.id?'只分享本次预览。切换标签页或离开当前页面会取消分享。':
            (off?'只分享你确认的文字，不在后台监控网页。':'等待本机发起的任务。收到请求后，请在要分享的网页打开此扩展。');
        el('connect').textContent=off?'通过 VCPChat 连接':'断开连接';
        el('connect').className=off?'primary':'';
        el('request').hidden=!view.id;
        el('work').textContent='本机 · '+(view.agent||'')+' · '+(view.work||'');
        el('site').textContent=view.host||'';
        el('explain').textContent=view.preview?'请检查脱敏结果。文字将发给当前任务和模型，任务成果可在有权限的设备上查看。':'只在本机生成当前标签页的文字预览。确认后才发送。';
        if(el('preview').textContent!==(view.preview||''))el('preview').textContent=view.preview||'';
        el('preview').hidden=!view.preview;
        el('share').disabled=view.state!=='online'||view.sending;
        el('share').textContent=view.sending?'发送中…':view.preview?'仅分享这一次':'本地预览';
        el('deny').disabled=view.sending;
    }catch{
        if(ticket!==sequence)return;
        view={state:'off'};
        el('state').textContent='状态未知';
        el('connect').textContent='通过 VCPChat 连接';
        el('request').hidden=true;el('preview').textContent='';
        el('tip').textContent='请重新打开扩展核对连接。';
    }finally{if(ticket===sequence)pending=null;}
}
el('connect').onclick=()=>update(disconnected(view.state)?'connect':'disconnect');
el('share').onclick=()=>update(view.preview?'allow':'preview');
el('deny').onclick=()=>update('deny');
update('status');setInterval(()=>update('status'),600);
