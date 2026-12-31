'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');

const direct = `
    const plugin = require(process.argv[1]);
    (async () => {
        for (const request of JSON.parse(process.argv[2])) {
            const result = await plugin.processToolCall(request);
            console.log(JSON.stringify({status:'success', result}));
        }
    })().catch(() => { process.exitCode = 1; });
`;

for (const [app, tz] of [['desktop','Asia/Shanghai'], ['server','America/Los_Angeles']]) {
    test(app + ' FileInfo and directory views preserve UTC and display only permission bits', t => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-display-'));
        t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
        const file = path.join(dir,'sample.txt');
        fs.writeFileSync(file,Buffer.alloc(1234),{mode:0o600});
        const date = new Date('2026-01-02T00:03:04.000Z');
        fs.utimesSync(file,date,date);
        const stats = fs.statSync(file);
        const entry = path.resolve(__dirname,'../../apps',app,
            app === 'desktop' ? 'VCPDistributedServer' : '.', 'Plugin/FileOperator/FileOperator.js');
        const requests = [{command:'FileInfo',path:file},{command:'FileInfo',path:dir},
            {command:'ListDirectory',path:dir},{command:'SearchFiles',path:dir,pattern:'sample.txt'}];
        const args = app === 'desktop' ? ['-e',direct,entry,JSON.stringify(requests)] : [entry];
        const output = execFileSync(process.execPath,args,{
            cwd:dir, timeout:20000, encoding:'utf8',
            env:{PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, HOME:dir,
                ALLOWED_DIRECTORIES:dir, TZ:tz, DOTENV_CONFIG_QUIET:'true'},
            input: requests.map(r=>JSON.stringify(r)).join('\n')+'\n'
        });
        const rows = output.trim().split(/\r?\n/).map(line=>JSON.parse(line));
        assert.equal(rows.length,4);
        const texts = rows.map(row=>{
            assert.equal(row.status,'success');
            return row.result.content.map(part=>part.text).join('\n');
        });
        const details = rows[0].result.details;
        assert.equal(details.size,1234);
        assert.equal(details.permissions,stats.mode);
        assert.equal(details.lastModified,stats.mtime.toISOString());
        assert.ok(texts[0].includes('(1234 字节)'));
        for (const field of ['created','lastModified','lastAccessed']) assert.ok(texts[0].includes(details[field]));
        for (const i of [0,2,3]) assert.ok(texts[i].includes(details.lastModified));
        for (const i of [0,1]) {
            const mode = fs.statSync(i ? dir : file).mode;
            assert.ok(texts[i].includes('权限位（八进制）**: '+(mode & 0o7777).toString(8).padStart(4,'0')));
        }
    });
}
