import { connectCommitments, needsAttention, shouldSuggest } from './commitmentDock.mjs';

// Never show raw Core exceptions, private payloads or unknown diagnostic strings.
const activityReasons=new Map([
    ['ACTIVITY_PERSONA_UNAVAILABLE','角色配置暂时不可用'],
    ['ACTIVITY_PERSONA_CHANGED','角色身份已变化'],
    ['ACTIVITY_CHANNEL_CHANGED','模型或连接配置已变化'],
    ['ACTIVITY_FENCED','当前活动与授权记录不匹配'],
    ['RESPONSIBILITY_RECEIPT_UNCONFIRMED','授权回执未确认'],
    ['WRITE_AUTHORITY_RECEIPT_INVALID','授权记录格式校验失败'],
    ['ACTIVITY_PREFLIGHT_FAILED','派工前检查未通过']
]);

function intervals(lines){
    const result=[];
    for(const n of lines){
        if(result.length && result.at(-1)[1]===n-1)result.at(-1)[1]=n;
        else result.push([n,n]);
    }
    return result;
}
function ranges(lines){
    return intervals(lines).map(([start,end])=>start===end?String(start):start+'–'+end).join('、');
}
const states={enabled:'已开放',accepted:'已接纳',paused:'已暂停',withdrawn:'已停止',revoked:'已撤销'};
const actions={activityShare:'调整主动留言',activityWeb:'调整公开资料访问',activityGrant:'开放自主时段',activityRenew:'续期一天',activityWindow:'另开一次时段',
    activityPause:'暂停自主活动',activityResume:'恢复自主许可',activityRevoke:'撤销自主许可',identity:'登记或查看签署身份',dismiss:'搁置建议',renew:'按原范围续权',release:'核对并解除原话题阻塞',enable:'开启资料等待',accept:'只接纳',revise:'用上面的消息更新',pause:'暂停',resume:'恢复',withdraw:'停止跟进',revoke:'撤销委托'};
export function agentCommitments(container,api,refresh) {
    const doc=container.ownerDocument;
    const element=(tag,text)=>{const el=doc.createElement(tag);el.textContent=text;return el;};
    const panel=element('details','');
    panel.className='native-sync-execution-status agent-commitments';
    panel.hidden=true;
    const dock=connectCommitments(container,panel,refresh);
    let manual=null,latest,releaseNote=false;
    let selected,seen,note='',pending=false,shown;
    let timer, countdown;
    const preciseDates=new Map();
    const fmt=ms=>new Date(ms).toLocaleString('zh-CN',{hour12:false});
    const hours48=48*3600000;
    const localInput=ms=>{
        const d=new Date(ms);
        return new Date(ms-d.getTimezoneOffset()*60000).toISOString().slice(0,19);
    };
    const remaining=until=>{
        const s=Math.max(0,Math.floor((until-Date.now())/1000));
        return Math.floor(s/3600)+'时 '+Math.floor(s/60)%60+'分 '+s%60+'秒';
    };
    function refreshCountdown(){
        for(const node of panel.querySelectorAll?.('[data-precise-countdown]')||[]){
            const until=Number(node.dataset.preciseCountdown);
            node.textContent=until>Date.now()?'原授权还剩 '+remaining(until):'原授权已到期，不可精确续签';
            const button=node.parentElement?.querySelector('[data-action="renew-precise"]');
            if(button && until<=Date.now())button.disabled=true;
        }
    }
    function update(value,scope) {
        clearTimeout(timer);
        latest=value;
        dock.context(value,scope);
        const identity=Boolean(scope && api.manageCommitment && value?.commitmentIdentity && !value.readOnly && !value.responsibilities?.observerOnly);
        const data=(value?.readOnly || !api.manageCommitment) && value?.responsibilities ? {...value.responsibilities,observerOnly:true} : value?.responsibilities || (identity && {owner:scope.ownerId,items:[],authority:'unavailable'});
        const current=JSON.stringify(scope);
        const opened=current===selected ? new Set(Array.from(panel.querySelectorAll?.('details[data-experiment][open]')||[],
            el=>el.dataset.experiment)) : new Set();
        const priorScroll=current===selected && opened.size?panel.scrollTop:0;
        if(current!==selected){
            selected=current;manual=null;panel.open=false;seen=null;note='';shown=null;releaseNote=false;preciseDates.clear();
        }
        if(!data||data.owner!==scope?.ownerId||scope?.ownerType!=='agent'||value.freshness!=='current'||(value.connection && value.connection!=='online')||value.responsibilityUnavailable){
            clearInterval(countdown);countdown=null;
            panel.hidden=!value?.responsibilityUnavailable;
            panel.replaceChildren(element('summary',panel.hidden?'':'长期责任暂时无法核实，记录已保留'));
            shown=null;
            manual=null;
            note='';releaseNote=false;
            dock.update(value?.responsibilityUnavailable ? {count:0,unavailable:true} : null);
            return;
        }
        if(data.activity?.toggle || data.activity?.waiting || data.items.some(item=>item.progress?.due || item.proposal || item.state==='paused' || item.state==='accepted'))
            timer=setTimeout(()=>{if(!pending)void refresh();},data.items.some(i=>i.progress?.due)?4500:15000);
        const offer=shouldSuggest(data);
        if(manual!==data.candidate?.id)manual=null;
        const showCandidate=!!data.candidate && !data.observerOnly && (offer || (manual && manual===data.candidate.id));
        const signature=JSON.stringify([data,note,pending,identity,manual,dock.enabled()]);
        if(shown===signature)return;
        shown=signature;
        if(data.preciseRenew && data.signingOnly && !countdown)countdown=setInterval(refreshCountdown,1000);
        if(!data.signingOnly && countdown){clearInterval(countdown);countdown=null;}
        const count=data.items.filter(row=>!row.progress?.fulfilled && ['accepted','paused'].includes(row.state)).length;
        const attention=data.items.filter(needsAttention).length;
        const title=element('summary',(dock.enabled()?'跨话题责任':'长期责任')+(value.responsibilities?' · '+count:'')+(identity && data.authority!=='enrolled'?'　登记签署身份':'')+(attention?'　待处理 '+attention:'')+(data.observerOnly?'　查看进度':offer?'　有新的责任建议':''));
        panel.hidden=false;
        panel.replaceChildren(title);
        const reviews=new Map();
        if(data.messageId!==seen){
            seen=data.messageId;
            if(offer || data.mode==='query')panel.open=true;
        }
        function waiting(parent,item) {
            if(!data.canWait)return;
            const label=element('label','等资料到齐　');
            const count=element('select','');
            count.setAttribute('aria-label','资料份数');
            for(let i=1;i<=12;i++){
                const option=element('option',i+' 份');
                option.value=String(i);option.selected=i===2;count.append(option);
            }
            label.append(count);parent.append(label);
            const duration=element('select','');
            duration.setAttribute('aria-label','等待授权时长');
            for(const [minutes,text] of [[1440,'24 小时'],[480,'8 小时'],[60,'1 小时'],[15,'15 分钟'],[2,'2 分钟']]){
                const option=element('option',text);option.value=String(minutes);duration.append(option);
            }
            const untilLabel=element('label','授权时长 ');untilLabel.append(duration);parent.append(untilLabel);
            control(parent,item?'enable':'accept',item,count,false,null,null,null,duration);
        }
        function study(parent,kind,item) {
            if(!data.canResearch)return;
            control(parent,kind,item,null,true);
            if(data.canExplorePublic)control(parent,kind,item,null,'explore');
            if(data.canExplorePublic && data.integrated)control(parent,kind,item,null,'compare');
            if(data.canExplorePublic && data.integrated && data.trial)control(parent,kind,item,null,'trial');
        }
        function autonomous(parent,kind,item){
            if(!data.nativeSpace)return;
            const row=element('div','');
            const space=element('details','');
            space.append(element('summary','隔离工作区 · 查看位置'),element('p',data.nativeSpace));
            row.append(space);
            const access=element('select','');
            access.setAttribute('aria-label','工作区范围');
            for(const [value,label] of [['read','只读与验证'],['edit','可编辑与验证']]){
                const option=element('option',label);option.value=value;access.append(option);
            }
            const watch=element('input','');watch.type='checkbox';
            const label=element('label','');label.append(watch,' 交付后继续观察变化 ');
            row.append(label,element('br',''),access);
            const duration=element('select','');
            duration.setAttribute('aria-label','工作区授权时长');
            for(const [minutes,text] of [[1440,'24 小时'],[60,'1 小时'],[15,'15 分钟'],[2,'2 分钟']]){
                const option=element('option',text); option.value=String(minutes); duration.append(option);
            }
            row.append(duration);

            row.append(element('p','起草和复核分开上下文，使用不同模型标识，不保证底层型号不同。'));
            const strict=element('input',''); strict.type='checkbox';
            strict.setAttribute('aria-label','要求核实不同实际模型');
            const strictLabel=element('label','');
            strictLabel.append(strict,' 只读委托另要求证实实际模型不同。通道无法证明时保留初稿，暂停复核或交付。');
            strict.addEventListener('change',()=>{access.disabled=strict.checked;if(strict.checked)access.value='read';});
            row.append(strictLabel);
            control(row,kind,item,null,false,{access,watch,duration,strict});
            if(data.lab || data.build)row.append(element('br',''));
            if(data.lab)control(row,kind,item,null,false,{lab:data.lab,watch});
            if(data.build){
                control(row,kind,item,null,false,{build:data.build,watch});
                control(row,kind,item,null,false,{build:data.build,group:true,watch});
            }
            const probe=element('div','');
            control(probe,kind,item,null,false,{explore:true});
            probe.append(element('span',' 只读观察，发现值得验证的线索再告诉我'));
            row.append(probe);
            parent.append(row);
        }
        function renewal(parent,item){
            if(data.preciseRenew){
                const old=item.progress.until;
                if(!data.signingOnly || !(old>Date.now()))return;
                const row=element('div',''), caption=element('label','精确续至（本机时间） ');
                const when=element('input',''), badge=element('small','');
                const key=item.id+':'+item.version;
                when.type='datetime-local'; when.step='1';
                when.dataset.action='precise-renew-until';when.setAttribute('aria-label','精确续至');
                when.min=localInput(old+1000); when.max=localInput(Date.now()+hours48);
                when.value=preciseDates.get(key)||localInput(Math.min(Date.now()+hours48,Math.max(old+1000,Date.now()+27*3600000)));
                when.addEventListener('input',()=>preciseDates.set(key,when.value));
                badge.dataset.preciseCountdown=String(old); badge.setAttribute('aria-live','off');
                badge.textContent='原授权还剩 '+remaining(old);
                caption.append(when);row.append(caption,badge,element('p','只延长时间，原范围、模型与原件保持不变。启程后不再续。'));
                control(row,'renew',item,null,false,null,when);
                parent.append(row);
                return;
            }
            const period=element('select','');
            period.setAttribute('aria-label','从现在起授权至');
            for(const days of [7,30]){
                if(Date.now()+days*86400000<=item.progress.until+3600000)continue;
                const choice=element('option',days+' 天后');
                choice.value=String(days);period.append(choice);
            }
            if(!period.options.length)return;
            const label=element('label','续至 ');
            label.append(period);parent.append(label);
            control(parent,'renew',item,null,false,null,period);
        }
        function control(parent,kind,item,count,research=false,native,period,candidate,duration,source){
            if(data.observerOnly)return;
            const trial=research==='trial',compare=trial||research==='compare',scout=compare||research==='explore';
            const button=element('button',kind==='activityShare'?(item.shareTopic?'关闭主动留言':'允许给当前单聊留言'):kind==='activityWeb'?(item.publicWeb?'关闭公开资料访问':'允许查公开资料（AnySearch）'):source?'接纳并等待这份独立资料':native?.group?(kind==='revise'?'修订并写入多文件':'多文件创造与修复（可写）'):native?.build?(kind==='revise'?'修订并写入单文件':'创造与修复（可写）'):native?.lab?(kind==='revise'?'修订并实验':'通用实验'):trial?(kind==='revise'?'修订并验证':'自主验证'):compare?(kind==='revise'?'修订并重新对照':'对照 Integrated'):scout?(kind==='revise'?'修订并探索上游':'探索上游机会'):native?.explore?(kind==='revise'?'修订并只读探索':'主动探索'):native?(kind==='revise'?'修订并自主推进':'自主推进'):research?(kind==='revise'?'换题并重新调查':'研究 VCPToolBox 上游'):count&&!item?'接纳并等待资料':actions[kind]);
            button.type='button';button.disabled=pending;button.dataset.action=source?'accept-independent-source':period?.type==='datetime-local'?'renew-precise':native?.group?'group-'+kind:native?.build?'build-'+kind:native?.lab?'lab-'+kind:trial?'trial-'+kind:compare?'compare-'+kind:scout?'public-explore-'+kind:native?.explore?'explore-'+kind:native?'native-'+kind:research?'research-'+kind:count&&!item?'accept-wait':kind;
            button.onclick=async()=>{
                if(selected!==current||!button.isConnected||pending||!dock.canAct(kind))return;
                const intent={kind,operationId:crypto.randomUUID(),expected:item?.version||0,
                    ...(kind==='release'&&{review:item.review}),
                    ...(candidate&&{candidate:{key:candidate.key,value:candidate.value}}),
                    ...(native&&{native:native.build?{access:'edit',build:native.build,...(native.group&&{group:true}),watch:native.watch.checked,until:Date.now()+86400000}:native.lab?{access:'read',lab:native.lab,watch:native.watch.checked,until:Date.now()+86400000}:native.explore?{access:'read',watch:true,explore:true,until:Date.now()+86400000}:
                        {access:native.access.value,watch:native.watch.checked,until:Date.now()+Number(native.duration.value)*60000,...(native.strict.checked&&{distinctModel:true})}}),
                    ...(research&&{research:{until:Date.now()+86400000,...(scout&&{explore:true}),...(compare&&{integrated:data.integrated}),...(trial&&{trial:data.trial})}}),
                    ...(count&&{wait:{count:Number(count.value),until:Date.now()+Number(duration.value)*60000}}),
                    ...(source&&{evidenceSource:'original-topic-owner-document-choice-v1',sourceIssuer:source,
                        // Only new one-off source choices acquire the signed default. Clear opt-outs are stricter.
                        ...(!/(?:不续时|不续期|不加时|不得续时|不能续时|不要续时|禁止续时|不得续期|不能续期|不要续期|禁止续期|不得加时|不能加时|不要加时|禁止加时|不延长(?:授权|权限|时间)|(?:不得|不能|不要|禁止)延长(?:授权|权限|时间)|\b(?:no (?:renewal|extension)|do not (?:renew|extend))\b)/i.test(data.candidate.text)&&{selfExtend:true}),
                        native:{access:'read',watch:false,until:Date.now()+Number(duration.value)*60000}}),
                    ...(item&&{id:item.id}),...(['accept','revise'].includes(kind)&&{messageId:data.candidate.id})};
                if(kind.startsWith('activity')){
                    const now=Date.now();
                    if(kind==='activityGrant'||kind==='activityWindow')
                        intent.at=delay.value==='off'?null:now+Number(delay.value)*60000;
                    if(kind==='activityShare')intent.share=!activity.shareTopic;
                    if(kind==='activityWeb')intent.publicWeb=activity.publicWeb?false:activity.webOffer;
                    if(kind==='activityRenew')intent.until=Math.max(now,item.until)+86400000;
                    if(kind==='activityGrant'){
                        delete intent.id;
                        if(access.value==='owner'){intent.nativeOwner=true;if(activity.projectOffer)intent.project=activity.projectOffer;if(share.checked)intent.share=true;if(web.checked && activity.webOffer)intent.publicWeb=activity.webOffer;}
                        intent.until=validity.value==='standing'?8640000000000000:now+Number(validity.value)*60000;
                        if(!intent.nativeOwner && activity.memoryOffer && memory.checked)intent.memory=activity.memoryOffer;
                    }
                    if(intent.at && intent.at>=(intent.until||item.until)){
                        note='开放时间须早于许可截止时间。请调整时间或延长期限。';
                        update(latest,scope);return;
                    }
                }
                if(period){
                    const p=item.progress,precise=period.type==='datetime-local',now=Date.now();
                    const until=precise?new Date(period.value).getTime():now+Number(period.value)*86400000;
                    if(precise&&(!data.signingOnly || p.until<=now || !p.renewableGrant ||
                        !Number.isSafeInteger(until) || until<=p.until || until>now+hours48)){
                        note='请选比原截止更晚、且距今不超过 48 小时的时间。原授权已到期时不能操作。';
                        update(latest,scope);return;
                    }
                    intent.grant=p.renewableGrant;intent.from=p.until;
                    if(p.native)intent.native={access:p.access,watch:p.watch,until,...(p.independence==='distinct-model'&&{distinctModel:true}),...(p.build&&{build:p.build}),...(p.group&&{group:true}),...(p.lab&&{lab:p.lab}),...(p.explore&&{explore:true})};
                    else if(p.repository)intent.research={until,...(p.explore&&{explore:true}),...(p.integrated&&{integrated:p.integrated}),...(p.trial&&{trial:p.trial})};
                    else intent.wait={count:p.needed,until};
                }
                releaseNote=kind==='release';
                pending=true;note=['accept','revise','enable'].includes(kind)?'正在询问本人是否愿意按这版条件接纳。她同意后再由你确认。':'请在桌面确认本次操作。';update(latest,scope);
                try {
                    const reply=await api.manageCommitment({descriptor:{itemType:'agent',itemId:scope.ownerId,topicId:scope.topicId},intent});
                    if(current!==selected)return;
                    note=reply?.choice?({decline:'本人已拒绝。',negotiate:'本人希望先协商，请在聊天中商定新条件。',defer:'本人暂不决定。',unanswered:'尚未收到本人答复。'}[reply.choice]||'尚无可核实的决定。')+' 本次没有改变责任。':kind==='identity' && reply?.success?'':reply?.receipt?.released?'已解除阻塞，原工作仍未确认。':reply?.cancelled?'已取消，本次没有改变责任。':reply?.receipt?
                        '已确认 · '+states[reply.receipt.state]+' · 版本 '+reply.receipt.version:
                        ['R3_IDENTITY_REQUIRED','TRUSTED_CLIENT_NOT_ENROLLED','TRUSTED_CLIENT_KEYRING_REQUIRED'].includes(reply?.error)?
                            '请在绑定的桌面端登记签署身份。':reply?.error==='CORE_CONNECTION_CHANGED'?'签署目标与当前设备连接不一致，请核对工作区和云端入口。':'未取得确认，请先核对最新责任记录。';
                } catch {if(current===selected)note='未取得确认，请先刷新核对。';}
                finally {pending=false;await refresh();}
            };
            parent.append(button);
        }
        if(releaseNote && dock.enabled())dock.ui.signedFeedback.textContent=note;
        else if(note){const notice=element('p',note);notice.setAttribute('role','status');panel.append(notice);}
        const activity=data.activity;
        if(activity?.toggle){
            const box=element('section','');
            box.className='r3-activity-switch';
            const label=element('label','自主活动');
            label.style.cssText='display:flex;align-items:center;justify-content:space-between;font-weight:600;gap:1em';
            const input=element('input','');
            input.type='checkbox';input.setAttribute('role','switch');input.setAttribute('aria-label','自主活动');
            input.dataset.action='activityToggle';
            input.checked=activity.enabled;
            input.disabled=pending || value.readOnly || !activity.canConfigure || !api.manageCommitment ||
                (!activity.enabled && (activity.running || activity.unknown));
            input.style.cssText='appearance:none;cursor:pointer;width:36px;height:21px;border-radius:20px;border:1px solid #8886;background:radial-gradient(circle at '+
                (activity.enabled?'72%':'28%')+' 50%,white 7px,transparent 8px) '+(activity.enabled?'#24845c':'#8889')+';opacity:'+(input.disabled?'.55':'1');
            input.onchange=async()=>{
                input.checked=activity.enabled;
                if(input.disabled || pending || current!==selected || !input.isConnected || !dock.canAct('activityToggle'))return;
                const intent={kind:'activityToggle',enabled:!activity.enabled,operationId:crypto.randomUUID(),expected:activity.version};
                pending=true;note='正在更新自主活动…';releaseNote=false;update(latest,scope);
                try{
                    const reply=await api.manageCommitment({descriptor:{itemType:'agent',itemId:scope.ownerId,topicId:scope.topicId},intent});
                    if(current===selected){
                        const reason=activityReasons.get(reply?.error);
                        note=reply?.receipt?'':intent.enabled && reason?'未开启自主活动，'+reason+'。':'未确认开关状态，正在重新读取。';
                    }
                }catch{if(current===selected)note='连接中断，正在核对开关状态。';}
                finally{pending=false;shown=null;await refresh();}
            };
            label.append(input);box.append(label);
            const reason=activityReasons.get(activity.blockedReason)||'派工前检查未通过';
            const when=activity.at?' · '+(activity.enabled?'下次唤醒 ':'保留安排 ')+fmt(activity.at):'';
            box.append(element('p',activity.unknown?'有待核对的执行记录，已停止派工。':!activity.enabled?
                (activity.running?'已关闭，正在结束本轮活动。':'已关闭'+when):
                activity.blocked?'本轮未派工，'+reason+'。'+(activity.at?'原安排已保留。':''):
                activity.running?'正在活动':activity.waiting?'已开启'+when:'已开启 · 暂无唤醒安排'));
            box.append(element('p',!activity.enabled?'开启后按本人权限自主活动，可查公开资料并给当前单聊留言。':
                '沿用本人权限。公开资料'+(activity.web?'可用':'未启用')+'，主动留言'+(activity.contact?'已启用':'未启用')+'。'));
            if(activity.lastAt)box.append(element('p','上次活动 '+fmt(activity.lastAt)));
            if(activity.receipt?.decision)box.append(element('p','上次选择 · '+activity.receipt.decision));
            for(const action of activity.receipt?.actions||[])
                box.append(element('p',[action.name,action.target,action.label].join(' · ')));
            if(activity.next)box.append(element('p','下一步 · '+activity.next));
            panel.append(box);
        }
        if(data.observerOnly)panel.append(element('p','本机可查看长期责任进度。请在已绑定的签署设备上管理长期责任。'));
        const settings=element('details','');
        settings.dataset.experiment='authority';
        settings.open=opened.has('authority') || data.authority!=='enrolled';
        settings.append(element('summary',activity?.toggle?'长期责任签署身份':'签署身份与自主时段'));
        if(identity)control(settings,'identity');
        panel.append(settings);
        if(!data.observerOnly && data.authority && data.authority!=='enrolled') {
            panel.append(element('p',activity?.toggle?'仅长期责任需要登记签署身份。':'聊天照常进行。首次使用请在本机登记签署身份。若已登记，请核对原身份与 Core 服务，切勿重新建库。'));
            if(!value.responsibilities){ dock.update({count,attention,offer}); return; }
        }
        settings.append(element('p','长期责任由同一助手的有权话题共享，签署委托后生效。'));
        const delay=element('select',''),validity=element('select',''),access=element('select',''),memory=element('input',''),share=element('input',''),web=element('input','');
        if(activity && !activity.toggle && data.authority==='enrolled'){
            const box=element('details','');
            box.dataset.experiment='personal';box.open=opened.has('personal');
            const granting=['off','revoked'].includes(activity.state);
            const status=activity.state==='enabled'?
                (activity.until<=Date.now()?'已到期':activity.modelMismatch?'等待原模型恢复':activity.blocked?'待核实':activity.needsRenewal?'下次安排超出许可期':activity.waiting?'已有安排':activity.failed?'上次判断未完成':'无待执行安排'):states[activity.state]||'未开放';
            box.append(element('summary','自主时段 · '+status));
            box.append(element('p','无需委托。可以自行思考、使用已授权的资源或休息。'));
            if(granting && activity.ownerModeAvailable && !data.observerOnly){
                access.setAttribute('aria-label','自主活动权限');
                for(const [value,text] of [['owner','本人原生权限'],['read','临时只读']]){
                    const option=element('option',text);option.value=value;access.append(option);
                }
                box.append(access);
            }
            if(activity.nativeOwner || granting && activity.ownerModeAvailable){
                const project=granting?activity.projectOffer:activity.project;
                const info=element('p','可读本人话题、读写整理个人日记，承接近期对话、摘要、时间线和留言。'+
                    (project?'可在本人独立工程自主创作和修改源码，运行隔离实验和测试，通过验证后写入。目录 '+project:'绑定工程仅可读取。'));
                box.append(info);
                if(granting && !data.observerOnly && activity.webOffer){
                    const label=element('label','');
                    web.type='checkbox';
                    label.append(web,' 允许查公开资料（查询词、网址发送到 AnySearch）');
                    box.append(label);
                    access.addEventListener('change',()=>{label.hidden=access.value!=='owner';if(label.hidden)web.checked=false;});
                }else if(activity.nativeOwner){
                    if(activity.publicWeb)box.append(element('p','公开资料访问已授权 · AnySearch'));
                    if(!data.observerOnly && (activity.webOffer||activity.publicWeb) && activity.until>Date.now())
                        control(box,'activityWeb',activity);
                }
                if(granting && !data.observerOnly){
                    const label=element('label','');
                    share.type='checkbox';
                    label.append(share,' 允许主动给 Jenn 留言（仅当前单聊，可即时或定时，不自动回复）');
                    box.append(label);
                    access.addEventListener('change',()=>{label.hidden=access.value!=='owner';if(label.hidden)share.checked=false;});
                }else if(activity.shareTopic){
                    box.append(element('p','允许向签署时的单聊留言 · '+activity.shareTopic));
                }
                if(!granting && !data.observerOnly && activity.shareOffer && activity.until>Date.now())
                    control(box,'activityShare',activity);
                access.addEventListener('change',()=>{info.hidden=access.value!=='owner';});
            }
            if(granting && activity.memoryOffer && !data.observerOnly){
                const label=element('label','');
                memory.type='checkbox';memory.checked=false;
                memory.setAttribute('aria-label','允许按需回忆本人日记');
                label.append(memory,' 允许按需回忆本人日记（最新一篇，只读，内容可发给签署模型）');
                if(activity.ownerModeAvailable){
                    label.hidden=true;
                    access.addEventListener('change',()=>{label.hidden=access.value==='owner';});
                }
                box.append(label);
            }else if(!activity.nativeOwner && !activity.ownerModeAvailable)box.append(element('p',activity.memoryEnabled?
                (activity.memoryAvailable?'按需只读本人最新日记，不能写入。':'个人记忆暂不可用，不改读其他来源。'):
                '本时段不读写日记。'));
            if(activity.modelMismatch && activity.state==='enabled' && activity.until>Date.now())
                box.append(element('p','当前模型与签署时不一致，这次安排尚未执行。许可有效时恢复原模型，后台会重新核验原安排，无需另开时段。'));
            const standing=activity.nativeOwner && activity.until===8640000000000000;
            if(!granting)box.append(element('p',standing?'持续有效，可随时暂停或撤销':
                '有效至 '+fmt(activity.until)+(activity.nativeOwner?'':' · 临时阅读目录 '+activity.directory)));
            if(!data.observerOnly && (granting || activity.state==='enabled'&&!activity.waiting&&!activity.needsRenewal&&!activity.blocked&&activity.until>Date.now())){
                delay.setAttribute('aria-label','开放时间');
                for(const n of [5,1,15,60,180,...(granting?['off']:[])]){
                    const option=element('option',n==='off'?'暂不开启选择':n+' 分钟后');
                    option.value=String(n);delay.append(option);
                }
                box.append(delay);
                if(granting){
                    validity.setAttribute('aria-label','自主许可期限');
                    if(activity.ownerModeAvailable){
                        const option=element('option','持续至撤销');
                        option.value='standing';validity.append(option);
                        access.addEventListener('change',()=>{
                            option.disabled=option.hidden=access.value!=='owner';
                            if(option.disabled && validity.value==='standing')validity.value='60';
                        });
                    }
                    for(const n of [1440,15,60,10080,43200]){
                        const option=element('option','许可 '+(n>=1440?n/1440+' 天':n+' 分钟'));
                        option.value=String(n);validity.append(option);
                    }
                    box.append(validity);
                }
                control(box,granting?'activityGrant':'activityWindow',activity);
            }
            if(!granting){
                control(box,activity.state==='enabled'?'activityPause':'activityResume',activity);
                if(!standing)control(box,'activityRenew',activity);
                control(box,'activityRevoke',activity);
            }
            settings.firstChild.textContent='签署身份 · 自主时段'+status;
            settings.append(box);
        }
        if(showCandidate){
            const next=element('div','');
            next.className='r3-offer';
            next.append(element('strong',offer?'新建议 · 尚未接纳':'手动选择 · 尚未接纳'));
            const original=element('details','');
            original.append(element('summary','查看本话题原话'),element('p',data.candidate.text));
            next.append(element('p',data.candidate.text.slice(0,96)+(data.candidate.text.length>96?'…':'')));
            if(data.candidate.text.length>96) next.append(original);
            next.append(element('p','普通对话和即时工作无需签署。点击后会先询问本人是否愿意，再由你签署。只接纳会记录目标，之后可以再授权。'));
            control(next,'accept');
            const options=element('details','');
            options.dataset.experiment='options-'+data.candidate.id;
            options.open=opened.has(options.dataset.experiment);
            options.append(element('summary','资料等待、研究与工作区选项'));
            waiting(options);
            if(data.independentSource){
                const source=data.independentSource;
                const box=element('div','');
                box.append(element('p','已配置独立来源 · 公钥 '+source.issuer+' · 资料 '+source.resource+' · 版本 '+source.version));
                const label=element('label','授权时长 ');
                const duration=element('select','');
                for(const [minutes,text] of [[60,'1 小时'],[120,'2 小时']]){
                    const option=element('option',text);option.value=String(minutes);duration.append(option);
                }
                label.append(duration);box.append(label);
                control(box,'accept',null,null,false,null,null,null,duration,source);
                options.append(box);
            }
            study(options,'accept');
            autonomous(options,'accept');
            next.append(options);
            if(!offer){
                const cancel=element('button','取消选择');
                cancel.type='button';
                cancel.onclick=()=>{if(selected===current && cancel.isConnected && !pending){manual=null;update(latest,scope);}};
                next.append(cancel);
            }
            panel.append(next);
        }
        if(!data.items.length)panel.append(element('p','还没有接纳的责任。可直接在聊天中交代，再确认接纳。'));
        for(const item of [...data.items].sort((a,b)=>Number(needsAttention(b))-Number(needsAttention(a)))) {
            const row=element('section','');
            if(needsAttention(item)){
                row.className='r3-attention';
                const reason=item.progress?.state==='unknown' && !item.review?'执行结果待核实':
                    item.proposal?'操作待确认':item.progress?.deliveryPending?'交付待核对':
                    ({blocked:'执行受阻',expired:'授权已到期',stalled:'进度停滞',invalidReview:'复核未通过',
                        authorityUnavailable:'签署身份待核实'})[item.progress?.state];
                row.append(element('div',reason));
            }
            row.dataset.responsibility=item.id;
            row.append(element('strong',states[item.state]+'　·　版本 '+item.version));
            if(item.state==='revoked')row.append(element('p','委托已撤销，原文不再展示。'));
            else {
                const version=item.intentVersion?' · 意图版本 '+item.intentVersion:'';
                row.append(element('p',item.goal?'已签目标'+version+'　'+item.goal:'原消息已更改或不可用，请重新核实。'));
                if(item.originalGoal && item.originalGoal!==item.goal){
                    const original=element('details','');
                    original.append(element('summary','最初的委托原文'),element('p',item.originalGoal));
                    row.append(original);
                }
                if(item.goal && typeof item.understanding==='string' && item.understanding){
                    const understanding=element('details','');
                    understanding.append(element('summary','当时的理解 · 对话摘录，不授予权限'),element('p',item.understanding));
                    row.append(understanding);
                }
            }
            if(item.proposal){
                row.append(element('p','PWA 提请「'+actions[item.proposal.action]+'」 · 尚未生效。请核对责任后签名，或等待请求到期。'));
            }
            if(item.review?.work && !reviews.has(item.review.work)){
                // Only the signed review from Core identifies a releasable responsibility.
                // A grant expiring or delivery being pending is a lifecycle event.
                const card=element('section','');
                card.className='r3-signed-review';
                card.dataset.reviewWork=item.review.work;
                const heading=element('strong','长期责任 · 原话题待核对');
                const description=element('p',item.state==='revoked'?'已撤销的委托':item.goal||'原消息已更改或不可用');
                const detail=element('details','');
                detail.append(element('summary','工作记录'),element('p',item.review.work+
                    (item.review.error?' · '+item.review.error:'')));
                card.append(heading,description,element('p','执行结果未知，已禁止重发。'),detail);
                if(data.observerOnly)card.append(element('p','请在已绑定的签署设备上核对。'));
                else control(card,'release',item);
                reviews.set(item.review.work,card);
                if(dock.enabled() && !data.observerOnly){
                    const locate=element('button','查看原工作核对记录');
                    locate.type='button';
                    locate.onclick=()=>dock.ui.locate(item.review.work);
                    row.append(locate);
                }
            }
            const info=item.progress;
            if(info) {
                row.append(element('p',info.label+'　·　有效至 '+fmt(info.until)));
                if(info.independence)row.append(element('p',info.independence==='distinct-model'?
                    '独立上下文与不同模型标识，另须核实实际模型不同。':'独立上下文与不同模型标识，未承诺底层型号不同。'));
                if(info.explore){
                    row.append(element('p',info.trial?'自主验证 · 合成任务 · 隔离运行':info.integrated?'对照 Integrated '+info.integrated.revision.slice(0,10)+' · 只读 · 不自动实施':'主动探索 · 只读 · 不自动立项'));
                    for(const o of info.opportunities){
                        const box=element('details','');
                        box.append(element('summary',o.experiments?'自主验证 · '+o.judgment:o.judgment?'引入评估 · '+o.judgment:'建议 · '+o.finding),
                            ...(o.judgment?[element('p',o.finding)]:[]),element('p',o.value),
                            element('p','可验证的下一步 · '+o.next),element('p','局限 · '+o.limits),
                            element('p',(o.head?'VCPToolBox · '+o.head.slice(0,10)+' · ':'')+fmt(o.until)+' 到期'));
                        if(o.experiments){
                            box.append(element('p','验证结论 · '+o.reflection));
                            for(const experiment of o.experiments){
                                const proof=element('details','');
                                proof.append(element('summary',experiment.summary),element('p',experiment.plan.hypothesis),
                                    ...experiment.groups.map(text=>element('p',text)),
                                    element('p','测量 Core 上下文中的报告展开。未测客户端显示。程序 '+experiment.program.slice(0,12)));
                                box.append(proof);
                            }
                        }
                        if(o.head)for(const ref of o.originals){
                            const source=element('details','');
                            source.append(element('summary',ref.id+' · '+ref.name+' · 已读 '+ref.lines.length+' 行'));
                            if(ref.local){
                                source.append(element('p','本机隔离版 '+o.revision.slice(0,10)+' · SHA-256 '+ref.blob.slice(0,12)+' · 行号 '+ranges(ref.lines)));
                                box.append(source);
                                continue;
                            }
                            const path=ref.name.split('/').map(encodeURIComponent).join('/');
                            for(const [from,to] of intervals(ref.lines)){
                                const link=element('a',from===to?String(from):from+'–'+to);
                                link.href='https://github.com/lioensky/VCPToolBox/blob/'+o.head+'/'+path+
                                    '#L'+from+(from===to?'':'-L'+to);
                                link.target='_blank';link.rel='noopener noreferrer';
                                source.append(link,doc.createTextNode('　'));
                            }
                            box.append(source);
                        }else box.append(element('p',o.originals.map(r=>r.id+' '+r.name+' ('+r.sha256.slice(0,8)+')').join('、')));
                        if(info.canDismiss && item.state==='accepted')control(box,'dismiss',item,null,false,null,null,o);
                        row.append(box);
                    }
                }else if(info.native)row.append(element('p',(info.access==='edit'?'可编辑':'只读')+' · '+(info.watch?'持续观察':'本期交付后停止')));
                if(info.build){
                    row.append(element('p',info.group?'多文件创造与修复 · 仅整组写入':'创造与修复 · 先验证候选，再写入隔离工程'));
                    if(info.groupOperation)row.append(element('strong','整组待核 · 可能仅部分写入 · 不重发 · '+info.groupOperation.id.slice(0,12)));
                    if(info.heldCandidate)row.append(element('p','整组未写入 · '+info.heldCandidate.files.join('、')+' · 候选 '+info.heldCandidate.version.slice(0,12)));
                    if(info.written)row.append(element('strong','文件已写入 · '+info.written.slice(0,12)+' · 报告尚未通过验收'));
                    for(const attempt of info.last?.builds||[]){
                        const box=element('details','');
                        box.dataset.experiment=attempt.invocation;
                        box.open=opened.has(attempt.invocation);
                        const label=attempt.applied?(attempt.operation==='create'?'已新建':'已修复'):attempt.verified?'无需改动':'未写入';
                        box.append(element('summary',attempt.id+' · '+attempt.file+' · '+label),
                            element('p',attempt.hypothesis),element('p',attempt.reason));
                        for(const [title,run,suite] of [['原版',attempt.before,attempt.testsBefore],['候选',attempt.after,attempt.testsAfter]]){
                            if(!suite)continue;
                            const result=suite.verified?'通过':suite.available===false?'无自带测试':'未通过';
                            box.append(element('strong',title+' · 工程测试'+result));
                            if(!suite.verified && suite.available!==false){
                                const log=element('details',''),pre=element('pre',suite.output);
                                pre.style.whiteSpace='pre-wrap';
                                log.append(element('summary','查看工程测试输出'),pre);box.append(log);
                            }
                            if(run?.error)box.append(element('p',run.error));
                            for(const c of run?.cases||[])box.append(element('p',(c.matched?'相符':'差异')+' · '+c.label+
                                '　输入 '+JSON.stringify(c.input)+'　预期 '+JSON.stringify(c.expected)+'　实测 '+JSON.stringify(c.actual)));
                        }
                        for(const c of attempt.changes||[])box.append(element('p',c.path+' · '+(c.expectedHash?.slice(0,12)||'新增')+' → '+(c.candidateHash?.slice(0,12)||'未组装')));
                        if(attempt.batch)box.append(element('p','ProjectForge '+attempt.batch+' · SHA-256 '+attempt.candidate.slice(0,12)));
                        row.append(box);
                    }
                }
                if(info.lab){
                    row.append(element('p','通用实验 · 断网临时快照 · 原件只读'));
                    for(const run of info.last?.experiments||[]){
                        const box=element('details','');
                        box.dataset.experiment=run.invocation;
                        box.open=opened.has(run.invocation);
                        const cases=run.cases||[],miss=cases.filter(c=>!c.matched).length;
                        box.append(element('summary',run.id+' · '+run.file+' · '+(run.error?'执行出错':
                            cases.length+' 个用例，'+miss+' 个差异')),element('p',run.hypothesis));
                        if(run.error)box.append(element('p',run.error));
                        for(const c of cases)box.append(element('p',(c.matched?'相符':'差异')+' · '+c.label+
                            '　输入 '+JSON.stringify(c.input)+'　预期 '+JSON.stringify(c.expected)+'　实测 '+JSON.stringify(c.actual)));
                        const code=element('details','');
                        code.dataset.experiment=run.invocation+'-code';
                        code.open=opened.has(code.dataset.experiment);
                        code.append(element('summary','实验代码 · '+run.program.slice(0,10)));
                        for(const [label,text] of [['生成用例',run.design],['测量',run.probe]]){
                            const pre=element('pre',text);
                            pre.style.whiteSpace='pre-wrap';
                            code.append(element('strong',label),pre);
                        }
                        box.append(code);row.append(box);
                    }
                }
                if(info.feedback)row.append(element('p','修订依据 · '+info.feedback));
                if(info.decision)row.append(element('p','验收说明 · '+info.decision));
                if(info.last?.reviewer){
                    const audit=element('details','');
                    audit.append(element('summary','上次交付已通过独立复核 · '+info.last.reviewer));
                    for(const check of info.last.checks) {
                        audit.append(element('p',(check.decision==='pass'?'通过':check.decision==='incomplete'?'补充复核':'退回修订')+' · '+check.reason));
                    }
                    row.append(audit);
                }
                if(info.unresolved)row.append(element('p','尚未确认的原工作 '+info.unresolved.work.slice(0,8)));
                if(info.directory){
                    const field=element('input','');
                    field.readOnly=true;field.value=info.directory;field.className='r3-directory';
                    field.setAttribute('aria-label','独立资料目录');field.onclick=()=>field.select();
                    row.append(element('span','独立资料目录 · 单击选中路径'),field);
                }
                if(info.checked)row.append(element('p','最近核对 '+fmt(info.checked)));
                if(info.due)row.append(element('p','下次核对 '+fmt(info.due)));
                if(info.repository) {
                    row.append(element('p','VCPToolBox · main　'+(info.head?.slice(0,12)||'正在读取版本')));
                    if(info.examined?.length)row.append(element('p','本轮已读 '+info.examined.length+' 份 · '+info.examined.slice(-3).join('、')));
                    if(info.last){
                        const details=element('details','');
                        details.append(element('summary','已核查 '+info.last.refs.length+' 份原件 · '+info.last.head.slice(0,10)+' · '+fmt(info.last.at)));
                        for(const ref of info.last.refs){
                            if(ref.local){
                                details.append(element('p',ref.name+' · SHA-256 '+ref.blob.slice(0,12)+' · 行号 '+ranges(ref.lines)));
                                continue;
                            }
                            const link=element('a',ref.name);
                            link.href='https://github.com/lioensky/VCPToolBox/blob/'+info.last.head+'/'+ref.name.split('/').map(encodeURIComponent).join('/')+
                                (ref.lines.length?'#L'+ref.lines[0]:'');
                            link.target='_blank';link.rel='noopener noreferrer';
                            const para=element('p','');para.append(link,doc.createTextNode(ref.lines.length?'　行号 '+ranges(ref.lines):'　所查关键词未命中'));
                            details.append(para);
                        }
                        row.append(details);
                    }
                    if(!info.explore)for(const candidate of info.opportunities){
                        row.append(element('strong','值得关注 · 仅建议'),element('p',candidate.value+'　'+candidate.next),
                            element('p',candidate.source.name+' · '+candidate.head.slice(0,10)+' · '+fmt(candidate.until)+' 到期'));
                    }
                } else if(info.last)row.append(element('p','上次交付 '+fmt(info.last.at)+' · '+info.last.refs.map(r=>r.name+' ('+r.sha256.slice(0,8)+')').join('、')));
            }
            const closed=info?.fulfilled||info?.deliveryPending;
            if(!data.observerOnly && !closed && info?.renewableGrant && item.goal && !(info.state==='delivered' && info.watch===false))renewal(row,item);
            if(!data.observerOnly && !item.review && item.state==='accepted'&&item.goal&&!info){
                row.append(element('p','已接纳，尚未授权后台工作。可直接选择范围，无需重发原文。'));
                waiting(row,item);study(row,'enable',item);
                autonomous(row,'enable',item);
            }
            if(!data.observerOnly && item.state!=='revoked'){
                const manage=element('details','');
                manage.dataset.experiment='manage:'+item.id;
                manage.open=opened.has(manage.dataset.experiment) || !!item.proposal;
                manage.append(element('summary','管理责任'));
                if(['accepted','paused'].includes(item.state)){
                    if(!closed && item.goal)control(manage,item.state==='paused'?'resume':'pause',item);
                    if(showCandidate){
                        if(item.state==='accepted'&&info?.native)autonomous(manage,'revise',item);
                        if(item.state==='accepted'&&info?.repository)study(manage,'revise',item);
                        control(manage,'revise',item);
                    }
                    control(manage,'withdraw',item);
                }
                control(manage,'revoke',item);
                row.append(manage);
            }
            panel.append(row);
        }
        if(!data.observerOnly && data.candidate && !showCandidate){
            const choose=element('button','将本话题最近一条消息用于接纳或修订');
            choose.type='button';
            choose.className='r3-manual';
            choose.disabled=pending;
            choose.onclick=()=>{
                if(selected!==current||!choose.isConnected||pending||!dock.canAct('accept'))return;
                manual=data.candidate.id;
                update(latest,scope);
                panel.querySelector('.r3-offer')?.scrollIntoView?.({block:'nearest'});
            };
            panel.append(choose);
        }
        if(data.authority==='enrolled')panel.append(settings);
        dock.update({count,attention,offer},reviews);
        if(priorScroll)panel.scrollTop=priorScroll;
    }
    return {update,dock,dispose(){clearTimeout(timer);clearInterval(countdown);selected=null;preciseDates.clear();dock.dispose();panel.remove();}};
}
