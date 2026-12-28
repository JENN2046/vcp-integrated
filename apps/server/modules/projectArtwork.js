'use strict';

// A deliberate reference to one file in the current native project. Never
// follow a local URL, look up a second workspace or trust a supplied owner.
const path=require('node:path');
const {createHash}=require('node:crypto');
const execution=require('./requestExecutionContext');
const {denied}=require('../core/nativeCapabilityGrants');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const invalid=()=>{throw Error('PROJECT_ARTWORK_UNAVAILABLE');};

function workspace(){
    execution.assertWorkCurrent();
    const root=execution.ownerProject();
    const owner=execution.currentCoreNativeAuthority()?.agentId;
    if(!root || !owner || owner!==process.env.VCP_CORE_R3_NATIVE_OWNER ||
        root!==process.env.VCP_CORE_R3_NATIVE_SPACE)throw denied();
    return root;
}

function read(args){
    const root=workspace(), file=args.project_file;
    if(typeof file!=='string'||file.length>512||file.split('/').some(x=>!x||x.startsWith('.')||/[\\:\x00-\x1f]/u.test(x)))invalid();
    const name=path.posix.basename(file);
    if(name.length>180||!/[.](?:svg|png|jpg|jpeg|webp|gif|txt|md|csv|json|pdf|wav|mp4)$/i.test(name))invalid();
    let bytes;
    const {snapshot}=require('./commitments/nativeWork');
    const state=snapshot(root,(key,content)=>{if(key===file)bytes=content;});
    if(!bytes?.length)invalid();
    const sha=hash(bytes);
    if(args.project_sha256!==undefined && sha!==args.project_sha256)invalid();
    return {name,bytes,sha,check(){
        const next=snapshot(workspace());
        if(next.directories!==state.directories || !next.files.some(f=>f.name===file && f.sha256===sha))invalid();
    }};
}

// Keep vector originals downloadable as inert source. The chat/diary preview
// is a bounded PNG; no script, external resource, CSS or nested use graph.
function staticSvg(bytes){
    if(bytes.length>512000)invalid();
    const xml=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    const parser=new (require('saxes').SaxesParser)();
    let nodes=0,depth=0,ids=0;
    const tags=/^(svg|title|desc|defs|g|path|circle|ellipse|rect|line|polyline|polygon|text|tspan|use|linearGradient|radialGradient|stop)$/;
    const attrs=/^(xmlns|viewBox|width|height|preserveAspectRatio|id|href|fill|stroke|stroke-width|stroke-linecap|stroke-linejoin|fill-rule|opacity|fill-opacity|stroke-opacity|stroke-dasharray|transform|d|r|rx|ry|x|y|x1|x2|y1|y2|cx|cy|points|font-size|font-family|font-weight|letter-spacing|text-anchor|offset|stop-color|stop-opacity)$/;
    parser.on('doctype',invalid);parser.on('processinginstruction',invalid);parser.on('opentag',({name,attributes:a})=>{
        if(!nodes && (name!=='svg'||a.xmlns!=='http://www.w3.org/2000/svg'))invalid();
        if(++nodes>5000||++depth>48||!tags.test(name))invalid();
        if(a.id)ids++;
        if(name==='use' && (ids || !/^#[a-zA-Z_][\w.-]*$/.test(a.href||'')))invalid();
        for(const [k,v] of Object.entries(a)){
            if(!attrs.test(k)||k==='href'&&name!=='use'||k==='xmlns'&&nodes!==1 ||
                k!=='xmlns' && /[\\:]|url\s*\(/i.test(v))invalid();
        }
    });parser.on('closetag',tag=>{depth--;if(tag.attributes.id)ids--;});
    parser.write(xml).close();
    if(!nodes)invalid();
}

async function preview({name,bytes}){
    if(/\.svg$/i.test(name))staticSvg(bytes);
    else {
        const ext=path.extname(name).toLowerCase();
        const valid={
            '.png':()=>bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')),
            '.jpg':()=>bytes[0]===255&&bytes[1]===216&&bytes[2]===255,
            '.gif':()=>/^GIF8[79]a$/.test(bytes.toString('latin1',0,6)),
            '.webp':()=>bytes.toString('latin1',0,4)==='RIFF'&&bytes.toString('latin1',8,12)==='WEBP'
        };
        if(!valid[ext==='.jpeg'?'.jpg':ext]?.())invalid();
    }
    const image=require('sharp')(bytes,{limitInputPixels:16000000});
    const meta=await image.metadata();
    if(meta.format==='svg'&&!/\.svg$/i.test(name))invalid();
    return image.resize({width:1600,height:1600,fit:'inside',withoutEnlargement:true}).png().toBuffer();
}

async function stage(store,key,principal,invocation,args){
    const art=read(args);
    const files=[art];
    if(/\.svg$/i.test(art.name))files.unshift({name:art.name+'.png',bytes:await preview(art)});
    const ids=[];
    for(const {name,bytes} of files){
        art.check();
        const upload=store.begin(principal,key,{requestId:'art_'+invocation.invocationId+'_'+ids.length,
            name,size:bytes.length,expectedHash:hash(bytes)});
        for(let offset=upload.offset;offset<bytes.length;offset+=65536)
            store.chunk(principal,key,upload.uploadId,{offset,data:bytes.subarray(offset,offset+65536).toString('base64')});
        await store.finish(principal,key,upload.uploadId);
        ids.push(upload.uploadId);
    }
    return {ids,sha:art.sha,check:art.check};
}

// Use the same single writer and upload claims as a normal message. Recheck
// the live destination and source after the async image/attachment operations.
async function post(core,work,invocation,args,target,validate){
    const {key,ownerId}=target;
    let staged;
    try {
        if(args.command!=='ReplyToTopic'||typeof args.message!=='string'||!args.message.trim()||
            args.message.length>12000||args.timely_contact||args.__vcp_timed_call||args.mode||
            args.target_agent||args.group||args.maid && args.maid!==ownerId||
            target.ownerType!=='agent'||target.game||args.topic_id && args.topic_id!==key||
            ownerId!==execution.currentCoreNativeAuthority()?.agentId)invalid();
        staged=await stage(core.attachments,key,work.principal,invocation,args);
        staged.check();
        if(validate().key!==key)invalid();
    }catch(error){
        if(error.code==='TOOL_NOT_SENT')throw error;
        throw execution.notSent('TopicSponsor','作品未发送。仅限本人已绑定工程中的有效文件、当前本人话题和即时留言。请核对文件、格式和最新版本。');
    }
    const content=args.message.trim();
    const id='note_'+hash(JSON.stringify([work.id,key,content,staged.sha]));
    const receipt=core.store.command(work.principal,id,{key,content,sha:staged.sha},()=>{
        core.store.ensureConversation(target);
        const at=Date.now();
        const attachments=core.attachments.claim(work.principal,key,staged.ids,at);
        const seq=core.store.insertMessage({id,key,role:'assistant',content,attachments,
            historyMetadata:{sponsorId:ownerId,isPluginReply:true}});
        attachments.forEach((a,i)=>core.attachments.linkClaimedUpload(work.principal,key,staged.ids[i],id,a,at));
        return {messageId:id,seq,sha256:staged.sha};
    });
    core.runner.publish(key,'change_seq',{seq:receipt.seq});
    return {status:'success',result:{...receipt,delivered:true,triggerPolicy:'none'}};
}

module.exports={read,preview,post,staticSvg,hash};
