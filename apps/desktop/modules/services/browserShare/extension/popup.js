const el=id=>document.getElementById(id);
let view={},busy=false;
async function update(action){
    if(busy)return;
    busy=true;
    try{
        const last=view;
        view=await chrome.runtime.sendMessage({action,id:view.id});
        if(view.error)el('notice').textContent='未发送。请确认是普通网页，回到该标签页并重新打开扩展。';
        else if(action!=='status'||view.id)el('notice').textContent='';
        else if(last.id&&!view.id)el('notice').textContent='本次请求已结束。';
        el('state').textContent=({off:'未连接',connecting:'连接中',blocked:'未获授权',reconnecting:'重新连接中',online:'已连接'})[view.state];
        const off=['off','blocked'].includes(view.state);
        el('tip').textContent=view.state==='blocked'?'请检查配对是否有效，以及这台设备是否已获得单页读取权限。':
            view.state==='reconnecting'?'连接中断，正在核对原请求。请勿重复发送。':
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
    }finally{busy=false;}
}
el('connect').onclick=()=>update(['off','blocked'].includes(view.state)?'connect':'disconnect');
el('share').onclick=()=>update(view.preview?'allow':'preview');
el('deny').onclick=()=>update('deny');
update('status');setInterval(()=>update('status'),600);
