'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {digest} = require('../approvalReceiptAuthority');
const pendingDelivery=`json_extract(body,'$.progress.pending.phase')='review'
    OR json_extract(body,'$.priorDeliveryPending')=1`;
const fail = (code, status=409) => Object.assign(new Error(code),{code,status});

// Single local owner. Nothing in this file determines a Core Work's status.
class CommitmentStore {
    #authorityStore;
    #currentHead;

    #boundSource;
    static emptyHead(binding) {
        return digest({...((binding?.device || binding?.profile) && {source:digest(binding)}),commands:[],sources:[],responsibilities:[]});
    }

    // No duplicate ledger. Bind receipts and business changes (including
    // pending operations, unknown outcomes and deliveries) to the same
    // authority epoch. Polling timestamps do not advance the trust cursor.
    // Device binding and a durable activity head are independent. With no
    // signed activity the digest is byte-for-byte the existing cloud head.
    get anchored(){return !!this.#authorityStore;}
    #head() {
        const activity=this.anchored?this.db.prepare('SELECT owner,body FROM activity ORDER BY owner').all():[];
        return digest({
            ...(activity.length && {activity}),
            ...(this.#boundSource && {source:this.#boundSource}),
            commands:this.db.prepare('SELECT id,hash,result,decision FROM commands ORDER BY id').all(),
            sources:this.db.prepare('SELECT message,responsibility,version FROM sources ORDER BY message').all(),
            responsibilities:this.db.prepare(`SELECT id,owner,topic,source,
                json_remove(body,'$.progress.due','$.progress.checked','$.progress.errors','$.progress.error','$.progress.count') AS body
                FROM responsibilities ORDER BY id`).all()
        });
    }

    constructor({file, create=false, restoring=false, authorityStore}, binding) {
        if (restoring) throw fail('COMMITMENT_RESTORE_REVIEW_REQUIRED');
        if (!path.isAbsolute(file)) throw fail('COMMITMENT_PATH_REQUIRED');
        const stat=fs.lstatSync(file,{throwIfNoEntry:false});
        if (stat && (!stat.isFile() || stat.nlink!==1)) throw fail('COMMITMENT_PATH_INVALID');
        if (create) fs.closeSync(fs.openSync(file,'wx',0o600));
        if (!create && !stat) throw fail('COMMITMENT_STORE_MISSING');
        // Bind the cloud enrollment to the same independent anchor as its
        // receipts, including before the first signed command. The registry
        // itself supplies the authority ID. Existing KVM heads stay unchanged.
        if(binding.device || binding.profile){
            const {authority,...source}=binding;
            this.#boundSource=digest(source);
        }
        const version=binding.profile ? 4 : authorityStore?3:2;
        const db=this.db=new DatabaseSync(file);
        try {
            if (create) this.write(()=>{
                db.exec(`
                    CREATE TABLE binding(id TEXT PRIMARY KEY, version INTEGER, source TEXT);
                    CREATE TABLE responsibilities(id TEXT PRIMARY KEY, owner TEXT NOT NULL, topic TEXT NOT NULL,
                        source TEXT UNIQUE NOT NULL, due INTEGER, body TEXT NOT NULL);
                    CREATE TABLE sources(message TEXT PRIMARY KEY, responsibility TEXT NOT NULL, version INTEGER NOT NULL);
                    CREATE INDEX by_agent ON responsibilities(owner);
                    CREATE TABLE commands(id TEXT PRIMARY KEY, hash TEXT NOT NULL, result TEXT NOT NULL, decision TEXT NOT NULL);
                `);
                db.prepare('INSERT INTO binding VALUES(?,?,?)').run(randomUUID(),version,digest(binding));
            });
            const meta=db.prepare('SELECT * FROM binding').all();
            if (meta.length!==1 || meta[0].version!==version || meta[0].source!==digest(binding))
                throw fail('COMMITMENT_BINDING_CHANGED');
            db.prepare('SELECT message,responsibility,version FROM sources LIMIT 0');
            db.prepare('SELECT id,owner,topic,source,due,body FROM responsibilities LIMIT 0');
            db.prepare('SELECT id,hash,result,decision FROM commands LIMIT 0');
            this.id=meta[0].id;
            if (authorityStore) {
                this.#authorityStore=authorityStore;
                if(this.anchored)db.exec('CREATE TABLE IF NOT EXISTS activity(owner TEXT PRIMARY KEY,body TEXT NOT NULL)');
                this.#currentHead=this.#head();
                if (authorityStore.snapshot().responsibilityHead!==this.#currentHead)
                    throw fail('COMMITMENT_BINDING_CHANGED');
            }
            db.exec(`CREATE INDEX IF NOT EXISTS unsettled_deliveries ON responsibilities(id) WHERE ${pendingDelivery}`);
            db.exec(`CREATE INDEX IF NOT EXISTS evidence_revisit_at
                ON responsibilities(json_extract(body,'$.evidence.choice.nextAt'))
                WHERE json_extract(body,'$.state')='accepted'
                AND json_type(body,'$.evidence.choice.clockOffered') IS NULL
                AND json_type(body,'$.evidence.choice.nextAt')='integer'`);
            db.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
        } catch(e) {db.close();throw e;}
    }
    write(fn) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result=fn();
            const next=this.#authorityStore && this.#head();
            if (next && next!==this.#currentHead) {
                this.#authorityStore.commitResponsibilities(this.#currentHead,next,()=>this.db.exec('COMMIT'));
                this.#currentHead=next;
            } else this.db.exec('COMMIT');
            return result;
        } catch(e) {
            if (this.db.isTransaction) this.db.exec('ROLLBACK');
            throw e;
        }
    }
    get(owner,id) {
        const row=this.db.prepare('SELECT body FROM responsibilities WHERE owner=? AND id=?').get(owner,id);
        return row && JSON.parse(row.body);
    }
    sourceBindingUsed(binding){
        return !!this.db.prepare(`SELECT 1 FROM commands WHERE json_extract(decision,'$.kind')='accept'
            AND json_extract(decision,'$.sourceIssuer.issuer')=? AND json_extract(decision,'$.sourceIssuer.resource')=?
            AND json_extract(decision,'$.sourceIssuer.version')=? LIMIT 1`).get(binding.issuer,binding.resource,binding.version);
    }
    sourceDuty(binding) {
        const row=this.db.prepare(`SELECT body FROM responsibilities WHERE json_extract(body,'$.sourceIssuer.issuer')=?
            AND json_extract(body,'$.sourceIssuer.resource')=? AND json_extract(body,'$.sourceIssuer.version')=?`)
            .get(binding.issuer,binding.resource,binding.version);
        return row && JSON.parse(row.body);
    }
    unsettledDeliveries() {
        return this.db.prepare(`SELECT body FROM responsibilities INDEXED BY unsettled_deliveries
            WHERE ${pendingDelivery}`).all().map(row=>JSON.parse(row.body));
    }
    list(owner) {
        return this.db.prepare('SELECT body FROM responsibilities WHERE owner=? ORDER BY rowid DESC')
            .all(owner).map(row=>JSON.parse(row.body));
    }
    save(item) {
        if(this.#authorityStore && !this.db.isTransaction) return this.write(()=>this.save(item));
        if(item.priorDeliveries?.some(entry=>!entry.reply))item.priorDeliveryPending=true;
        else delete item.priorDeliveryPending;
        // A deposit can commit while a reviewer holds an older in-memory
        // snapshot. Keep it only within the same immutable intent/grant.
        const previous=this.get(item.owner,item.id);
        if(!item.evidence && previous?.evidence && item.state==='accepted' &&
            previous.version===item.version && previous.evidence.grant===item.progress?.grant)
            item.evidence=previous.evidence;
        const src=item.original;
        const saved=this.db.prepare(`INSERT INTO responsibilities VALUES (?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET body=excluded.body,due=excluded.due WHERE owner=excluded.owner AND source=excluded.source`)
            .run(item.id,item.owner,src.topic,src.id,item.state==='accepted'?item.progress?.due??null:null,JSON.stringify(item));
        if (saved.changes!==1) throw fail('RESPONSIBILITY_CHANGED');
    }
    prior(operationId) {
        const row=this.db.prepare('SELECT decision FROM commands WHERE id=?').get(operationId);
        return row && JSON.parse(row.decision);
    }
    receipt(decision) {
        const row=this.db.prepare('SELECT hash,result FROM commands WHERE id=?').get(decision.operationId);
        if (!row || row.hash!==digest(decision)) throw fail('RESPONSIBILITY_RECEIPT_UNCONFIRMED');
        return JSON.parse(row.result);
    }
    command(decision,apply,verifyBeforeCommit) {
        const id=decision.operationId, hash=digest(decision);
        return this.write(()=>{
            const prior=this.db.prepare('SELECT * FROM commands WHERE id=?').get(id);
            if (prior) {
                if (prior.hash!==hash) throw fail('COMMITMENT_COMMAND_CONFLICT');
                return JSON.parse(prior.result);
            }
            const result=apply();
            this.db.prepare('INSERT INTO commands VALUES(?,?,?,?)')
                .run(id,hash,JSON.stringify(result),JSON.stringify(decision));
            // A new command can check its persisted shape and receipt before
            // advancing the anchor. Replays never rerun the check or effect.
            verifyBeforeCommit?.();
            return result;
        });
    }
    close(){this.db.close();}
}
module.exports={CommitmentStore,fail};
