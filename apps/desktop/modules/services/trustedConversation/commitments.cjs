'use strict';

const { createHumanClientTransport } = require('./humanClientTransport.cjs');

const activity=require('./activity.cjs');
const labels = {
    ...activity.labels,
    dismiss:'搁置这条建议',renew:'仅延长后台授权',release:'解除原话题阻塞',enable:'开启资料等待', accept:'接纳长期责任', revise:'更新长期责任', pause:'暂停', resume:'恢复',
    withdraw:'停止跟进', revoke:'撤销委托'
};
const fail = code => Object.assign(Error(code), {code});

// Keep the private key, authenticated session and proof in the main process.
// A chat renderer can ask for a review. It cannot decide what the dialog signs.
function createCommitmentReview({ identityFor, confirm, cloud, transportFor=createHumanClientTransport }) {
    let busy=false;
    return async ({origin,workspace,owner,topic,storageId,deviceId,send,current},request) => {
        if (busy || !current() || !(cloud ? /^https:\/\//.test(origin) && new URL(origin).origin===origin :
            /^https:\/\/127\.0\.0\.1:\d+$/.test(origin)) ||
            !(request?.kind==='depositEvidence'||Object.hasOwn(labels,request?.kind))) throw fail('RESPONSIBILITY_UNAVAILABLE');
        if (cloud && (cloud.origin !== origin || cloud.workspace !== workspace || cloud.ownerId !== owner ||
            cloud.storageId !== storageId)) throw fail('CORE_CONNECTION_CHANGED');
        busy=true;
        try {
            const identity=await identityFor(origin);
            if (!identity) throw fail('R3_IDENTITY_REQUIRED');
            const transport=transportFor(origin,identity);
            const {session,client}=await transport.authenticate();
            if (client.implementationProfileId!==(cloud?.daily ? 'vcp_chat.r3.daily' : 'vcp_chat.c2.r3') ||
                client.productionAdmission!=='DENIED' || (cloud?.daily && (client.r3DeviceId!==deviceId ||
                    client.publicKeyFingerprint!==cloud.fingerprint || identity.fingerprint!==cloud.fingerprint)))
                throw fail('R3_IDENTITY_REQUIRED');
            const post=proof=>{
                if (!current()) throw fail('CORE_CONNECTION_CHANGED');
                return send({sessionId:session.sessionId,request,...(proof && {proof})});
            };
            let preview=await post();
            // The desktop waits for the original Work only. The server binds
            // each poll to this operation and never interprets silence as assent.
            const deadline=Date.now()+120000;
            while(preview.choice==='pending' && Date.now()<deadline){
                await new Promise(resolve=>setTimeout(resolve,250));
                preview=await post();
            }
            if(preview.choice)return {choice:preview.choice};
            const {decision,challenge,text,previous}=preview;
            const target={origin,workspace,owner,topic,storageId,deviceId,controller:session.clientEnrollmentId};
            const sign=transport.commitmentProof(target,session.sessionId,request,decision,challenge,text,previous);
            const grant=decision.background || decision.resumeScope;
            const publicStudy=grant?.method==='public-tree-v1';
            const autonomous=grant?.method==='native-workspace-v1';
            const label=request.kind==='depositEvidence'?'将这份资料登记到原委托（不立即执行）':request.kind==='resume'?'恢复原责任及仍有效的原授权':request.kind==='renew'?labels.renew:grant?.build?'授权诺宝在隔离工程中创造与修复':grant?.lab?'授权诺宝编写并运行隔离实验':grant?.trial?'授权诺宝自主验证异步委托':grant?.integrated?'授权对照 Integrated 隔离版与公开上游':grant?.explore?(publicStudy?'授权诺宝探索 VCPToolBox 公开上游':'授权诺宝只读主动探索'):autonomous?'委托诺宝自主推进':publicStudy?(request.kind==='revise'?'更新目标并重新调查':'授权研究 VCPToolBox 公开上游'):grant && request.kind==='accept'?'接纳并在资料到齐时继续':labels[request.kind];
            const lines=decision.scope==='personal-activity-v1'?activity.explain(decision):[
                ...(cloud ? [cloud.title+' · 云端存储 '+storageId, '设备 '+deviceId+' · 签署登记 '+session.clientEnrollmentId,
                    ...(grant ? ['授权截止（UTC） '+new Date(grant.until).toISOString()] : []),
                    ...(request.kind==='renew' ? ['原授权 '+request.grant+' · 原截止（UTC） '+new Date(request.from).toISOString()] : [])] : []),
                'Agent  '+owner+'　·　'+workspace+'　·　'+origin,
                ...(request.evidenceSource && !request.sourceIssuer?['允许同一话题中由原签署人明确登记一份只读补充资料。不会立即执行。']:[]),
                ...(request.sourceIssuer?['仅接受独立资料来源的一份定稿。不会立即执行，也不会让来源读取本话题。',
                    '来源公钥指纹 '+request.sourceIssuer.issuer+' · 资料 '+request.sourceIssuer.resource+' · 版本 '+request.sourceIssuer.version]:[]),
                ...(request.evidenceSource==='original-topic-owner-document-choice-v1'?['同时允许诺宝对这份委托的有效补证作一次私有选择：继续独立复核或暂缓；不增加工具、发布或对外权限。']:[]),
                ...(request.selfRevisit===true?['暂缓时，可在原授权仍有效期间自选一次重新考虑的时间；不是自动执行，也不会循环提醒。']:[]),
                ...(request.selfExtend===true?['此委托可在原授权到期前自行加时一次，最多两小时；不改变范围，也不能突破已有正式交付期限。']:[]),
                ...(request.hardDeliveryDeadline!==undefined?['明确交付截止（UTC）：'+new Date(request.hardDeliveryDeadline).toISOString()+'；只限制自行加时上限。']:[]),
                ...(request.kind==='depositEvidence'?['将以下原文登记为补充资料；不执行、不扩大授权：',text]:[]),
                ...(request.kind==='resume'?['按下列已签署版本恢复。原授权若已到期，需先续权。不会增加权限或延长期限。']:[]),
                ...(request.kind==='renew'?['原期限 '+new Date(request.from).toLocaleString('zh-CN',{hour12:false})+
                    '。本次只延长原范围，保留原目录、已交付版本和历史。不会重发未知请求。']:[]),
                ...(request.id ? ['责任 '+request.id+'　版本 '+request.expected,previous||'原文已不可用'] : []),
                ...(text ? ['本次委托原文（只含文字）',text] : []),
                ...(decision.assent ? ['本人已明确同意本版。提议 '+decision.assent.proposal.slice(0,12)+
                    ' · 本人决定 '+decision.assent.work+'。签署后才按下列条件生效。'] : []),
                '同一工作空间有权查看和执行的设备可跨话题查看。询问责任时会把摘要交给该 Agent 的模型。',
                ...(grant?[cloud?'可在“长期责任”中暂停、停止跟进或撤销。退出客户端后，云端 Core 仍按签署范围执行，离线设备的本机工具不可用。':'在“长期责任”中可暂停、停止跟进或撤销。关窗时需选择保持后台，桌面专属工具在关窗后不可用。']:[]),
                ...(grant?.review?[
                    '独立复核模型 '+grant.review.model+' 可接收本轮目标、同一批原件、稿件和本授权上次交付。按需修订并复核，使用现有模型额度。未通过的稿件不进入对话，无实质变化时不重复交付。',
                    grant.review.independence==='distinct-model'?
                        '复核单独使用上下文及不同模型标识。另须证实实际模型不同，否则保留初稿并暂停复核或交付。':
                        '复核单独使用上下文及不同模型标识。无法据此保证服务商实际使用不同模型。',
                    ...(grant.review.authorRoute||grant.review.reviewRoute?
                        ['实际请求标识 · 起草 '+(grant.review.authorRoute||grant.model)+' · 复核 '+(grant.review.reviewRoute||grant.review.model)]:[])
                ]:[]),
                ...(decision.candidate?['搁置建议 · '+decision.candidate.value,'不再展示或重复提醒同一依据。保留历史和原观察范围，不执行建议。']:decision.review?['原工作 '+decision.review.work+' · '+decision.review.error,
                    '已发出的请求结果仍然未知。只解除原话题排队阻塞，不重新提交，也不认定原工作成功。']:autonomous?[
                    ...(grant.group?['每期允许 ProjectForge 在本隔离工程的现有目录内，整组新建或精确修复 2–8 个 JS 源文件。不能更改测试、配置或删除文件。先在断网快照执行工程代码、测试和自写实验；无法可靠整组提交时仅保存差异，不逐文件写入。独立复核报告不通过不会自动回滚。执行器 '+grant.build.slice(0,12)+'。']:grant.build?['每期可新建或精确修复一个 JS 模块。允许在断网快照中执行项目代码、项目测试和诺宝自写的实验。通过本地验证后由 ProjectForge 写入原工作区，随后独立复核报告。复核未通过不会自动回滚已写入文件。不能更改测试、配置或删除文件。执行器 '+grant.build.slice(0,12)+'。']:[]),
                    ...(grant.lab?['允许诺宝自行编写 JavaScript 用例和测量程序，运行本目录的代码，失败后调整并重试。只在断网、只读的临时快照中运行，不修改原件，不安装依赖。代码和结果会用于模型分析与复核。仅放公开或合成材料。运行器 '+grant.lab.slice(0,12)+'。']:[]),
                    ...(grant.explore?['诺宝可自主选题，观察本目录的新线索并只读初查。能运行隔离快照测试，不可编辑。仅在发现有依据的建议时交付；建议最多保留 7 天，不会自动立项、写入记忆或获得执行权。']:[]),
                    '隔离工作区 · '+grant.space+(grant.spaceIdentity?'（目录身份 '+grant.spaceIdentity.slice(0,10)+'）':''),
                    (grant.access==='edit'?'可在该工作区读取、编辑和验证文件':'只读该工作区，可运行隔离验证')+'。不得借此取得其他目录、外部写入或高敏操作权限。',
                    '允许该 Agent 在原有权限内使用原生工具、查询自己的可读历史、委派核查。委托、相关材料及工具结果可发送至 '+(grant.providerChain?grant.providerChain[0]:grant.model)+'（'+grant.endpoint+'）。只放公开或合成材料。',
                    ...(grant.providerChain?['已登记备用模型 '+grant.providerChain[1]+'。仅首轮明确限流且符合接续条件时，等待 30 秒后核对并最多继续一次。超时或 503 不自动换路。']:[]),
                    (grant.watch?'交付后继续观察工作区内容变化。':'本次交付后停止。')+'授权截止 '+new Date(grant.until).toLocaleString('zh-CN',{hour12:false})+'，可提前撤销。'
                ]:publicStudy?[
                    ...(grant.trial?['允许诺宝设计对照条件并重复运行安装包内的固定实验程序 '+grant.trial.slice(0,12)+'。仅用断网临时空间内的合成任务、数据库和归档，不执行模型脚本或上游代码。实验记录交给主模型和复核模型。']:[]),
                    ...(grant.integrated?['仅可对照隔离版 '+grant.integrated.revision.slice(0,10)+' 已加载的下列文件。相关源码摘录可发给本次主模型、同模型核查员及复核模型。排除配置、用户资料及其他工作区。',
                        Object.keys(grant.integrated.files).map(n=>n.slice(12)).join('、')]:[]),
                    ...(grant.explore?['自主选题、查找反证，仅有新价值且通过独立复核才提出建议。建议最多保留 7 天，可搁置。不会安装、改动工程或新增委托。']:[]),
                    grant.repository+' · main　每 15 分钟检查版本。上游仅读取公开源码和文档，不运行上游代码。',
                    '本次目标、公开摘录及本次授权内的历史报告可发送给 '+grant.model+'（'+grant.endpoint+'）。允许按需多轮取证并暂存有来源的机会线索，不自动增加委托。',
                    ...(grant.maxOutputTokens?['沿用话题设置，每次调查回复最多输出 '+grant.maxOutputTokens+' 个 token。']:[]),
                    ...(grant.peers?.length?['仅可临时咨询同模型伙伴 '+grant.peers.map(p=>p.name+'（'+p.baseName+'）').join('、')+'，仅传递本次获准的调查材料。']:['未授权咨询其他伙伴。']),
                    ...(grant.reads?.length?['允许只读分析本次公开摘录，限以下操作。',...grant.reads.map(r=>r.name+' · '+r.commands.join('、'))]:[]),
                    '可用能力 '+grant.capabilities.join('、')+'。使用已有模型额度，授权截止 '+new Date(grant.until).toLocaleString('zh-CN',{hour12:false})+'。'
                ]:grant?[
                    '只读下列独立目录，至少 '+grant.count+' 份不同内容的 UTF-8 文本到齐后自动分析。仅 .txt 或 .md，最多 12 份，共 48 KiB。请勿放入私密资料。',
                    grant.directory,
                    '本次委托及文件名、全文将发送给 '+grant.model+'（'+grant.endpoint+'）。使用已有模型额度。资料变化可再次分析，结论发回委托来源话题。无其他工具或写入权限。',
                    '授权截止 '+new Date(grant.until).toLocaleString('zh-CN',{hour12:false})+'。可随时暂停或撤销。'
                ]:[request.kind==='revise'?'更新目标会停止原后台授权。新目标只登记，可在责任下直接授权。':
                    request.kind==='resume'?'恢复原责任，保留原有授权边界。':
                    request.kind==='accept'?'只管理责任记录。未授权自动执行、工具或对外操作。':'本次只变更该责任的状态，不增加权限。'])
            ];
            const paragraphs=lines.map(line=>({text:line,quote:line===text || line===previous}));
            if(!await confirm({label,paragraphs,expiresAt:challenge.expiresAt}) || !current()) return {cancelled:true};
            const proof=sign();
            let result;
            try { result=await post(proof); }
            catch (error) {
                if (!current() || error.status>=400 && error.status<500) throw error;
                // A lost response is never permission to issue a second decision.
                try {result=await send({sessionId:session.sessionId,request,receiptOnly:true});}
                catch {throw error;}
            }
            if(result.operationId!==request.operationId || result.id!==decision.id ||
                result.version!==request.expected+(['release','depositEvidence'].includes(request.kind)?0:1)) throw fail('R3_RECEIPT_INVALID');
            return {receipt:result};
        } finally { busy=false; }
    };
}
module.exports={createCommitmentReview};
