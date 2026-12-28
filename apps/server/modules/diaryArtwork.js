'use strict';
// Diary images belong to their author, independently of chat upload expiry.
// Keep the note small: only a full single-note read expands the local link.
const fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const digest=b=>createHash('sha256').update(b).digest('hex');
const ref=id=>'![作品](.artwork/'+id+'.png)';
const maxBytes=4*1024*1024;
function read(dir,id){
    const file=path.join(dir,'.artwork',id+'.png');
    if(fs.realpathSync(file)!==file)throw Error('INVALID_ART_PATH');
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try{
        const st=fs.fstatSync(fd);
        if(!st.isFile()||st.nlink!==1||st.size>maxBytes)throw Error('INVALID_ART_FILE');
        const data=fs.readFileSync(fd);
        if(digest(data)!==id||!data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))throw Error('ART_CHANGED');
        return data;
    }finally{fs.closeSync(fd);}
}

async function prepare(folder,args){
    const diary=require('./nativeDiaryAuthority');
    if(!diary.ownsDiary(folder))throw require('../core/nativeCapabilityGrants').denied();
    const {read:load,preview}=require('./projectArtwork');
    const art=load(args);
    const png=await preview(art);
    if(png.length>maxBytes)throw Error('ART_TOO_LARGE');
    art.check();
    return {png,check:art.check};
}

function save(root,folder,{png,check}){
    const diary=require('./nativeDiaryAuthority');
    check();
    const dir=path.join(root,folder),id=digest(png),target=path.join(dir,'.artwork',id+'.png');
    diary.assertWriteCurrent(root,path.dirname(target),folder);
    fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
    diary.assertWriteCurrent(root,target,folder);
    try{fs.writeFileSync(target,png,{flag:'wx',mode:0o600});}
    catch(e){if(e.code!=='EEXIST')throw e;}
    read(dir,id);
    return ref(id);
}

function expand(dir,text){
    let remaining=maxBytes;
    return text.replace(/!\[作品\]\(\.artwork\/([a-f0-9]{64})\.png\)/g,(link,id)=>{
        if(remaining<=0)return link;
        try {
            const bytes=read(dir,id);
            remaining-=bytes.length;
            return remaining<0 ? link : '![作品](data:image/png;base64,'+bytes.toString('base64')+')';
        }catch{return link;}
    });
}
function compact(dir,text){
    return text.replace(/!\[作品\]\(data:image\/png;base64,([a-zA-Z0-9+/=]+)\)/g,(link,b64)=>{
        const bytes=Buffer.from(b64,'base64'),id=digest(bytes);
        try{return read(dir,id).equals(bytes)?ref(id):link;}catch{return link;}
    });
}
module.exports={prepare,save,expand,compact};
