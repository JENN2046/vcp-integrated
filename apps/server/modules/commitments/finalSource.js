'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {createHash,createPublicKey,sign,verify,timingSafeEqual}=require('node:crypto');
const {digest}=require('../approvalReceiptAuthority');
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha=/^[a-f0-9]{64}$/;
const lane='r3-separate-final-source-v1';
const refuse=(code='R3_SOURCE_FINAL_INVALID')=>Object.assign(Error(code),{code,status:409});
const need=(ok,code)=>{if(!ok)throw refuse(code);};
const checksum=bytes=>createHash('sha256').update(bytes).digest('hex');
const exact=(x,keys)=>x && typeof x==='object' && !Array.isArray(x) && Object.keys(x).sort().join()===keys;

function bindingValid(b){
    return exact(b,'issuer,resource,version') && typeof b.issuer==='string' && sha.test(b.issuer) &&
        typeof b.resource==='string' && uuid.test(b.resource) &&
        Number.isSafeInteger(b.version) && b.version>0;
}
const validDocument=text=>typeof text==='string' && text.trim() && Buffer.byteLength(text)<=4096 &&
    Buffer.from(text).toString('utf8')===text;
const fingerprint=pubBytes=>checksum(pubBytes);
const message=record=>Buffer.from(digest([lane,record]));

// This verifies issuer, resource, version and byte identity, not original-duty
// authorization. The receiving Core must separately check the exact signed duty.
function readEnvelope(envelope,binding){
    need(bindingValid(binding) && exact(envelope,'key,proof,record,text'));
    const {key,proof,record,text}=envelope;
    need(typeof key==='string' && key.length<=128 && typeof proof==='string' && proof.length<=100 &&
        exact(record,'finalizedAt,hash,issuer,resource,version') && record.issuer===binding.issuer &&
        record.resource===binding.resource && record.version===binding.version &&
        Number.isSafeInteger(record.finalizedAt) && record.finalizedAt>=0 && validDocument(text) &&
        record.hash===checksum(text));
    let verified=false;
    try{
        const bytes=Buffer.from(key,'base64url'), sig=Buffer.from(proof,'base64url');
        const publicKey=createPublicKey({key:bytes,format:'der',type:'spki'});
        verified=bytes.toString('base64url')===key && sig.toString('base64url')===proof &&
            publicKey.asymmetricKeyType==='ed25519' && fingerprint(bytes)===binding.issuer &&
            verify(null,message(record),publicKey,sig);
    }catch{}
    need(verified);
    return {id:digest([lane,record]),text,record};
}

// A source-only, in-process service. Only its already selected resource is
// writable. It has no reference to the receiver/Core/topic and owns no pairing.
class FinalSource {
    #db; #key; #public; #binding; #credential; #writerActive; #now;
    constructor({file,create=false,key,resource,version,writerToken,writerActive,now=Date.now}){
        need(path.isAbsolute(file) && key?.type==='private' && key.asymmetricKeyType==='ed25519' &&
            typeof writerToken==='string' && writerToken.length>=32 && writerToken.length<=128 &&
            typeof writerActive==='function');
        this.#public=createPublicKey(key).export({format:'der',type:'spki'});
        this.#binding={issuer:fingerprint(this.#public),resource,version};
        need(bindingValid(this.#binding));
        if(create)fs.closeSync(fs.openSync(file,'wx',0o600));
        const stat=fs.lstatSync(file,{throwIfNoEntry:false});
        need(stat?.isFile() && stat.nlink===1 && (stat.mode&0o077)===0);
        this.#db=new DatabaseSync(file);
        this.#credential=Buffer.from(checksum(writerToken),'hex');
        this.#key=key;this.#writerActive=writerActive;this.#now=now;
        try{
            this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
            if(create)this.#db.exec('CREATE TABLE source(id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, state TEXT NOT NULL, text TEXT, content_hash TEXT, finalized_at INTEGER)');
            const binding=digest([this.#binding,this.#credential.toString('hex')]);
            if(create)this.#db.prepare("INSERT INTO source(id,binding,state) VALUES(1,?,'empty')").run(binding);
            need(this.#db.prepare('SELECT binding FROM source WHERE id=1').get()?.binding===binding);
        }catch(e){this.#db.close();throw e;}
    }
    get binding(){return {...this.#binding};}
    #write(callback){
        this.#db.exec('BEGIN IMMEDIATE');
        try{const result=callback();this.#db.exec('COMMIT');return result;}
        catch(e){if(this.#db.isTransaction)this.#db.exec('ROLLBACK');throw e;}
    }
    #auth(token,resource,version){
        need(typeof token==='string' && token.length<=128 &&
            timingSafeEqual(Buffer.from(checksum(token),'hex'),this.#credential) &&
            this.#writerActive()===true && resource===this.#binding.resource && version===this.#binding.version,
            'R3_SOURCE_WRITER_FORBIDDEN');
    }
    draft(token,{resource,version,text}){
        this.#auth(token,resource,version);
        need(validDocument(text));
        const hash=checksum(text);
        return this.#write(()=>{
            this.#auth(token,resource,version);
            need(this.#db.prepare("UPDATE source SET state='draft',text=?,content_hash=? WHERE id=1 AND state IN ('empty','draft')").run(text,hash).changes===1);
            return {state:'draft',hash};
        });
    }
    finalize(token,{resource,version,hash}){
        this.#auth(token,resource,version);need(typeof hash==='string' && sha.test(hash));
        this.#write(()=>{
            this.#auth(token,resource,version);
            const row=this.#db.prepare('SELECT * FROM source WHERE id=1').get();
            need(['draft','final'].includes(row.state) && row.content_hash===hash &&
                validDocument(row.text) && checksum(row.text)===hash);
            if(row.state==='draft'){
                const now=this.#now();
                need(Number.isSafeInteger(now) && now>=0);
                this.#db.prepare("UPDATE source SET state='final',finalized_at=? WHERE id=1").run(now);
            }
        });
        // The source reply intentionally has no receiving Core identifiers.
        return {state:'final',hash};
    }
    envelope(){
        if(this.#writerActive()!==true)return null;
        const row=this.#db.prepare("SELECT * FROM source WHERE id=1 AND state='final'").get();
        if(!row)return null;
        need(validDocument(row.text) && checksum(row.text)===row.content_hash &&
            Number.isSafeInteger(row.finalized_at));
        const record={...this.#binding,hash:row.content_hash,finalizedAt:row.finalized_at};
        return {key:this.#public.toString('base64url'),proof:sign(null,message(record),this.#key).toString('base64url'),
            record,text:row.text};
    }
    close(){this.#db.close();}
}
// Composition is private to the isolated host. The writer receives only
// these two source operations, never the receiving authority or reconciliation
// result. Finalize still succeeds locally if the receiver is unavailable.
function connectFinalSource(source,receiver,onTransferError){
    const transfer=()=>receiver.receiveFinalSource(source);
    const writer=Object.freeze({
        draft:(token,input)=>source.draft(token,input),
        finalize:(token,input)=>{
            const final=source.finalize(token,input);
            try{transfer();}catch(e){onTransferError?.(e.code||'R3_SOURCE_TRANSFER_UNAVAILABLE');}
            return final;
        }
    });
    return {writer,reconcile:transfer};
}
module.exports={FinalSource,connectFinalSource,bindingValid,readEnvelope};
