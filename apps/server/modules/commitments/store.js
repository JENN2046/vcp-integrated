'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {digest} = require('../approvalReceiptAuthority');
const fail = (code, status=409) => Object.assign(new Error(code),{code,status});

// Single local owner. Nothing in this file determines a Core Work's status.
class CommitmentStore {
    constructor({file, create=false, restoring=false}, binding) {
        if (restoring) throw fail('COMMITMENT_RESTORE_REVIEW_REQUIRED');
        if (!path.isAbsolute(file)) throw fail('COMMITMENT_PATH_REQUIRED');
        const stat=fs.lstatSync(file,{throwIfNoEntry:false});
        if (stat && (!stat.isFile() || stat.nlink!==1)) throw fail('COMMITMENT_PATH_INVALID');
        if (create) fs.closeSync(fs.openSync(file,'wx',0o600));
        if (!create && !stat) throw fail('COMMITMENT_STORE_MISSING');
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
                db.prepare('INSERT INTO binding VALUES(?,2,?)').run(randomUUID(),digest(binding));
            });
            const meta=db.prepare('SELECT * FROM binding').all();
            if (meta.length!==1 || meta[0].version!==2 || meta[0].source!==digest(binding))
                throw fail('COMMITMENT_BINDING_CHANGED');
            db.prepare('SELECT message,responsibility,version FROM sources LIMIT 0');
            db.prepare('SELECT id,owner,topic,source,due,body FROM responsibilities LIMIT 0');
            db.prepare('SELECT id,hash,result,decision FROM commands LIMIT 0');
            this.id=meta[0].id;
            db.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
        } catch(e) {db.close();throw e;}
    }
    write(fn) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result=fn();
            this.db.exec('COMMIT');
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
    list(owner) {
        return this.db.prepare('SELECT body FROM responsibilities WHERE owner=? ORDER BY rowid DESC')
            .all(owner).map(row=>JSON.parse(row.body));
    }
    save(item) {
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
    command(decision,apply) {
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
            return result;
        });
    }
    close(){this.db.close();}
}
module.exports={CommitmentStore,fail};
