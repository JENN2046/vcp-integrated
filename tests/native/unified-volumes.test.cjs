'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { assertData, assertVolumes } = require('../../scripts/unified/host/volumes.cjs');

// Synthetic kernel/udev facts only. Real mount verification belongs to the guest.
test('isolated trust checks the configured whole disks before opening either store', t => {
    const root = '/srv/r3data/private/product/state';
    const files = new Map(), stats = new Map(), links = new Map();
    const data = randomUUID(), anchor = randomUUID();
    const mounts = '30 20 252:16 / /srv/r3data rw - ext4 /dev/vdb rw\n' +
        '31 20 252:32 / /srv/r3anchor rw - ext4 /dev/vdc rw';
    files.set('/proc/self/mountinfo',mounts);
    files.set('/etc/fstab',`UUID=${data} /srv/r3data ext4 defaults 0 2\nUUID=${anchor} /srv/r3anchor ext4 defaults 0 2`);
    stats.set('/etc/fstab',{uid:0,mode:0o644,isFile:()=>true});
    for (const [uuid,label,dev,disk] of [[data,'R3DATA',16,'vdb'],[anchor,'R3ANCHOR',32,'vdc']]) {
        const mount='/srv/'+label.toLowerCase();
        stats.set(mount,{uid:0,mode:0o755,dev,isDirectory:()=>true});
        stats.set(mount+'/private',{uid:process.getuid(),mode:0o700,dev,isDirectory:()=>true});
        stats.set('/dev/'+disk,{rdev:dev,isBlockDevice:()=>true});
        links.set('/dev/disk/by-uuid/'+uuid,'/dev/'+disk);
        links.set('/dev/disk/by-label/'+label,'/dev/'+disk);
        links.set('/sys/dev/block/252:'+dev,'/sys/devices/block/'+disk);
        files.set('/sys/dev/block/252:'+dev+'/serial',label);
    }
    t.mock.method(fs,'statSync',name=>stats.get(name));
    t.mock.method(fs,'lstatSync',name=>stats.get(name));
    t.mock.method(fs,'readFileSync',name=>files.get(name));
    t.mock.method(fs,'realpathSync',name=>links.get(name)||name);
    assert.equal(assertVolumes(root).anchor.uuid,anchor);
    const reject = code => assert.throws(()=>assertVolumes(root),{code});
    files.set('/proc/self/mountinfo',mounts+'\n32 30 0:58 / '+root+'/runtime/doc rw - fuse.portal portal rw');
    assert.equal(assertVolumes(root).anchor.uuid,anchor);
    files.set('/proc/self/mountinfo',mounts.split('\n')[0]);
    assert.equal(assertData(root).uuid,data);
    reject('volume-unavailable');
    for(const invalid of [
        mounts.replace(' / /srv/r3anchor',' /bind /srv/r3anchor'),
        mounts.replace('ext4 /dev/vdc','tmpfs tmpfs'),
        mounts.replace('/dev/vdc','/dev/vdb'),
        mounts+'\n32 31 252:32 / /srv/r3anchor/private rw - ext4 /dev/vdc rw'
    ]){
        files.set('/proc/self/mountinfo',invalid);
        reject('volume-mismatch');
    }
    files.set('/proc/self/mountinfo',mounts);
    files.set('/sys/dev/block/252:32/serial','other');
    reject('volume-mismatch');
    files.set('/sys/dev/block/252:32/serial','R3ANCHOR');
    links.set('/dev/disk/by-uuid/'+anchor,'/dev/vdd');
    reject('volume-mismatch');
    links.set('/dev/disk/by-uuid/'+anchor,'/dev/vdc');
    stats.get('/srv/r3anchor/private').mode=0o755;
    reject('volume-permissions');
    stats.get('/srv/r3anchor/private').mode=0o700;
    assert.equal(assertVolumes(root).data.uuid,data);
});

test('launch never remaps a legacy binding, lost reservation or missing original anchor', t => {
    const root=fs.mkdtempSync(require('node:os').tmpdir()+'/r3-layout-');
    const parent=root+'/anchors', host=root+'/host', profile=root+'/profile';
    const binding=host+'/isolated-binding.json';
    for (const path of [parent,host,profile]) fs.mkdirSync(path,{mode:0o700});
    const volumes=require('../../scripts/unified/host/volumes.cjs');
    const previousRoot=process.env.R11_ROOT, previousParent=volumes.anchorParent;
    const data={dev:fs.statSync(root).dev,uuid:randomUUID()};
    const anchor={dev:fs.statSync(parent).dev,uuid:randomUUID()};
    // Exercise namespace reservation in isolation. No real launcher or Core
    // is started and this fixture never provisions an authority pair.
    process.env.R11_ROOT=root;
    volumes.anchorParent=parent;
    t.mock.method(volumes,'assertData',()=>data);
    const mounted=t.mock.method(volumes,'assertVolumes',()=>({data,anchor}));
    t.after(()=>{
        if(previousRoot===undefined)delete process.env.R11_ROOT;
        else process.env.R11_ROOT=previousRoot;
        volumes.anchorParent=previousParent;
        fs.rmSync(root,{force:true,recursive:true});
    });
    const {layout}=require('../../scripts/unified/host/signing.cjs');
    const legacy=JSON.stringify({id:randomUUID()});
    fs.writeFileSync(binding,legacy,{mode:0o600});
    assert.equal(layout().authority,'identity-mismatch');
    assert.equal(fs.readFileSync(binding,'utf8'),legacy);
    assert.deepEqual(fs.readdirSync(parent),[]);
    fs.unlinkSync(binding);
    mounted.mock.mockImplementationOnce(()=>{throw Object.assign(Error(),{code:'volume-unavailable'});});
    assert.equal(layout().authority,'volume-unavailable');
    assert.equal(fs.existsSync(binding),false);
    assert.deepEqual(fs.readdirSync(parent),[]);
    const fresh=layout();
    const reserved=fresh.mount[1];
    assert.equal(fresh.env.VCP_CORE_R3_FINGERPRINT,undefined);
    assert.equal(layout().mount[1],reserved);
    const original=fs.readFileSync(binding,'utf8');
    fs.renameSync(reserved,reserved+'.offline');
    assert.equal(layout().authority,'anchor-lost');
    assert.equal(fs.existsSync(reserved),false);
    fs.renameSync(reserved+'.offline',reserved);
    const home=host+'/responsibility';
    for (const path of [home,home+'/signers',reserved+'/anchor'])fs.mkdirSync(path,{mode:0o700});
    fs.writeFileSync(home+'/signers/authority.json','{}',{mode:0o600});
    fs.writeFileSync(profile+'/enrollment.fingerprint','a'.repeat(64),{mode:0o600});
    assert.equal(layout().authority,'anchor-lost');
    assert.deepEqual(fs.readdirSync(reserved+'/anchor'),[]);
    assert.equal(fs.readFileSync(binding,'utf8'),original);
});
