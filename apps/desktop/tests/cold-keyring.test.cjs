'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const {test} = require('node:test');

test('isolated Secret Service accepts only the original unlock material and ring', {
    skip: process.platform !== 'linux' ||
        !['dbus-run-session','gnome-keyring-daemon','gdbus'].every(cmd => fs.existsSync('/usr/bin/'+cmd))
}, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'cold3-'));
    t.after(() => fs.rmSync(root,{recursive:true,force:true}));
    for (const dir of ['profile','home','runtime']) fs.mkdirSync(root+'/'+dir,{mode:0o700});
    // Only test the private D-Bus unlock stage. Electron has separate identity tests.
    fs.symlinkSync('/usr/bin/true',root+'/vcp-cold-r3');
    const probe = expected => {
        const result = spawnSync('/usr/bin/dbus-run-session',['--',process.execPath,
            path.resolve(__dirname,'../../../scripts/unified/desktop.cjs'),'--check-identity'],{
            env:{HOME:root+'/home',XDG_RUNTIME_DIR:root+'/runtime',R11_ROOT:root,
                R11_DESKTOP:root,R11_TLS_PORT:'23986',PATH:'/usr/bin:/bin',TMPDIR:root},
            encoding:'utf8',timeout:20000
        });
        assert.equal(result.status,expected,result.stderr);
    };
    const seed = root+'/home/keyring-unlock';
    const folder = root+'/home/.local/share/keyrings';
    const ring = folder+'/login.keyring';
    probe(0);
    probe(0);
    fs.renameSync(seed,seed+'.held');
    probe(21);
    assert.equal(fs.existsSync(seed),false);
    fs.writeFileSync(seed,'a'.repeat(64),{mode:0o600});
    probe(21);
    fs.renameSync(seed+'.held',seed);
    fs.renameSync(ring,ring+'.held');
    probe(21);
    assert.equal(fs.existsSync(ring),false);
    fs.writeFileSync(ring,'invalid',{mode:0o600});
    const before = fs.readdirSync(folder);
    probe(21);
    assert.deepEqual(fs.readdirSync(folder),before);
    assert.equal(fs.readFileSync(ring,'utf8'),'invalid');
    fs.renameSync(ring+'.held',ring);
    probe(0);
});
