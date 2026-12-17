'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(__dirname + '/volumes.cjs', 'utf8');
const base = '/mnt/datadisk0/r3-cloud-1216/next-1217', root = base + '/state', anchor = '/home/ubuntu/.r3-next-1217';
const dataUUID = 'b149390f-eda4-4489-8931-3c418725d99d', systemUUID = '9842d3d6-a839-4127-bda7-f19137effe71';
const disk = '/mnt/datadisk0';
const dir = (dev, uid = 0, mode = 0o755) => ({ dev, uid, mode, isDirectory: () => true });

function fixture() {
    const stats = {
        '/etc/fstab': { uid:0, mode:0o644, isFile: () => true },
        '/':dir(1), '/mnt':dir(1), '/home':dir(1), '/home/ubuntu':dir(1,1000,0o750),
        [disk]:dir(2), '/mnt/datadisk0/r3-cloud-1216':dir(2,1000,0o700), [base]:dir(2,1000,0o700),
        '/dev/vdb':{ rdev:2, isBlockDevice: () => true }, '/dev/vda2':{ rdev:1, isBlockDevice: () => true }
    };
    const paths = {
        ['/dev/disk/by-uuid/' + dataUUID]:'/dev/vdb', ['/dev/disk/by-uuid/' + systemUUID]:'/dev/vda2',
        '/sys/dev/block/252:16':'/devices/virtio1/block/vdb', '/sys/dev/block/252:2':'/devices/virtio0/block/vda/vda2'
    };
    const files = {
        '/etc/fstab':'/dev/disk/by-uuid/' + systemUUID + ' / ext4 defaults 0 1\n/dev/vdb /mnt/datadisk0 ext4 defaults 0 2',
        '/proc/self/mountinfo':'19 1 252:2 / / rw shared:1 - ext4 /dev/vda2 rw\n20 19 252:16 / /mnt/datadisk0 rw - ext4 /dev/vdb rw',
        '/sys/dev/block/252:16/serial':Buffer.from('synthetic\n')
    };
    const host = { uid:1000, name:'VM-0-12-ubuntu' };
    // No host FS fallback, environment configuration or test switch in the shipped module.
    const modules = {
        'node:fs':{ lstatSync:p => stats[p], statSync:p => stats[p], realpathSync:p => paths[p] ?? p,
            readFileSync:p => files[p] },
        'node:os':{ hostname:() => host.name },
        'node:crypto':{ createHash: algorithm => ({ update: bytes => ({ digest: encoding =>
            algorithm === 'sha256' && encoding === 'hex' && bytes.equals(Buffer.from('synthetic\n'))
                ? 'd3537a8ae61e0d522c7a206279f47cd30873d54a05f461970cd692288159b223' : 'different' }) }) }
    };
    const module = {};
    vm.runInNewContext(source, { module, require:name => modules[name], process:{ getuid:() => host.uid } });
    return { ...module.exports, stats, files, paths, host };
}

test('protocol accepts two independent volumes without creating state or anchor', () => {
    const f = fixture();
    assert.equal(f.modelFile,'/mnt/datadisk0/r3-cloud-1216/model.token');
    assert.equal(f.base,base); assert.equal(f.root,root); assert.equal(f.anchor,anchor);
    assert.equal(f.assertData(root).uuid,dataUUID);
    assert.equal(f.assertVolumes(root).anchor.uuid,systemUUID);
    assert.equal(f.stats[root],undefined); assert.equal(f.stats[anchor],undefined);
    f.stats[root] = dir(2,1000,0o700);
    f.stats[anchor] = dir(1,1000,0o700);
    f.files['/proc/self/mountinfo'] += '\n30 1 9:1 / /mnt/datadisk0/other rw - ext4 /dev/md1 rw';
    assert.equal(f.assertVolumes(root).data.dev,2);
    f.stats[anchor].mode = 0o755;
    assert.equal(f.assertData(root).dev,2);
    assert.throws(() => f.assertVolumes(root),{code:'volume-permissions'});
    assert.throws(() => f.assertData(root + '/copy'),{code:'volume-mismatch'});
});
for (const [name, edit, code = 'volume-mismatch'] of [
    ['wrong host', f => f.host.name = 'other'],
    ['wrong account', f => f.host.uid = 1001, 'volume-permissions'],
    ['wrong serial', f => f.files['/sys/dev/block/252:16/serial'] = Buffer.from('other')],
    ['wrong partition', f => f.paths['/sys/dev/block/252:2'] = '/devices/block/vdc/vda2'],
    ['wrong UUID', f => f.paths['/dev/disk/by-uuid/' + systemUUID] = '/dev/vda1'],
    ['wrong block device', f => f.stats['/dev/vdb'].rdev = 3],
    ['missing mount', f => f.files['/proc/self/mountinfo'] = f.files['/proc/self/mountinfo'].split('\n')[0], 'volume-unavailable'],
    ['read-only data', f => f.files['/proc/self/mountinfo'] = f.files['/proc/self/mountinfo'].replace('vdb rw','vdb ro'), 'volume-unavailable'],
    ['ambiguous mount', f => f.files['/proc/self/mountinfo'] += '\n' + f.files['/proc/self/mountinfo']],
    ['nested bind', f => f.files['/proc/self/mountinfo'] += '\n31 20 252:16 /old ' + root + '/host rw - ext4 /dev/vdb rw'],
    ['shadowed home', f => f.files['/proc/self/mountinfo'] += '\n30 19 252:2 /old /home/ubuntu rw - ext4 /dev/vda2 rw'],
    ['rewritten fstab', f => f.files['/etc/fstab'] = f.files['/etc/fstab'].replace('vdb','vdc')],
    ['writable fstab', f => f.stats['/etc/fstab'].mode = 0o666, 'volume-permissions'],
    ['state on different device', f => f.stats[root] = dir(1,1000,0o700)],
    ['wrong parent mode', f => f.stats['/mnt/datadisk0/r3-cloud-1216'].mode = 0o755, 'volume-permissions'],
    ['shadowed parent', f => f.files['/proc/self/mountinfo'] += '\n31 20 252:16 /old /mnt/datadisk0/r3-cloud-1216 rw - ext4 /dev/vdb rw'],
    ['wrong base owner', f => f.stats[base].uid = 0, 'volume-permissions'],
    ['anchor link', f => { f.stats[anchor] = dir(1,1000,0o700); f.paths[anchor] = '/elsewhere'; }, 'volume-permissions']
]) test(name, () => {
    const f = fixture();
    edit(f);
    assert.throws(() => f.assertVolumes(root),{code});
});
