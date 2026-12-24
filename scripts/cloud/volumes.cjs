'use strict';
// Host namespace only. Do not run inside the service's private mount namespace.
const fs = require('node:fs');
const os = require('node:os');
const { createHash } = require('node:crypto');

const dataMount = '/mnt/datadisk0';
const allocation = dataMount + '/r3-cloud-1216';
const base = allocation + '/next-1217';
const root = base + '/state';
const anchor = '/home/ubuntu/.r3-next-1217';
const systemUUID = '9842d3d6-a839-4127-bda7-f19137effe71';
const dataUUID = 'b149390f-eda4-4489-8931-3c418725d99d';
const serialDigest = 'd3537a8ae61e0d522c7a206279f47cd30873d54a05f461970cd692288159b223';
const mismatch = 'volume-mismatch', unavailable = 'volume-unavailable', permissions = 'volume-permissions';

function fail(code) { throw Object.assign(Error(code), { code }); }

function directory(path, dev, uid, mode, optional = false) {
    const st = fs.lstatSync(path, { throwIfNoEntry: false });
    if (!st && optional) return;
    if (!st) fail(unavailable);
    if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o7777) !== mode || fs.realpathSync(path) !== path)
        fail(permissions);
    if (st.dev !== dev) fail(mismatch);
}

// fstab names the whole data disk by device, the system partition by UUID.
// Verify the actual device and UUID on both. Only vdb has a usable serial.
function inspect(rows, entries, mount, source, device, uuid, sysSuffix) {
    const matches = rows.filter(row => row[4] === mount);
    if (!matches.length) fail(unavailable);
    const row = matches[0], split = row.indexOf('-');
    if (matches.length !== 1 || split < 6 || row[3] !== '/' || row[split+1] !== 'ext4' ||
        row[split+2] !== device || !/^\d+:\d+$/.test(row[2])) fail(mismatch);
    if (![row[5], row[split+3]].every(value => value?.split(',').includes('rw'))) fail(unavailable);
    const mounts = entries.filter(entry => entry[1] === mount);
    if (mounts.length !== 1 || mounts[0][0] !== source || mounts[0][2] !== 'ext4') fail(mismatch);
    const dev = fs.statSync(mount).dev;
    const block = fs.statSync(device);
    const sys = '/sys/dev/block/' + row[2];
    if (!block.isBlockDevice() || block.rdev !== dev || !fs.realpathSync(sys).endsWith(sysSuffix) ||
        fs.realpathSync('/dev/disk/by-uuid/' + uuid) !== device) fail(mismatch);
    if (mount === dataMount &&
        createHash('sha256').update(fs.readFileSync(sys + '/serial')).digest('hex') !== serialDigest)
        fail(mismatch);
    directory(mount, dev, 0, 0o755);
    return { dev, uuid };
}

function verify(candidate, both) {
    if (candidate !== root || os.hostname() !== 'VM-0-12-ubuntu') fail(mismatch);
    if (process.getuid() !== 1000) fail(permissions);
    try {
        const fstab = fs.lstatSync('/etc/fstab');
        if (!fstab.isFile() || fstab.uid !== 0 || fstab.mode & 0o022) fail(permissions);
        const entries = fs.readFileSync('/etc/fstab', 'utf8').split('\n').map(line => line.split('#')[0].trim().split(/\s+/));
        const rows = fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map(line => line.split(' '));
        // Reject shadows of either trusted path, including same-device binds.
        // Unrelated data-disk users and other home directories are out of scope.
        for (const row of rows) {
            const mount = row[4];
            if (mount === '/mnt' || mount === allocation || mount === base || mount?.startsWith(base + '/') ||
                (both && (mount === '/home' || mount === '/home/ubuntu' ||
                    mount === anchor || mount?.startsWith(anchor + '/')))) fail(mismatch);
        }
        const data = inspect(rows, entries, dataMount, '/dev/vdb', '/dev/vdb', dataUUID, '/block/vdb');
        directory('/mnt', fs.statSync('/').dev, 0, 0o755);
        directory(allocation, data.dev, 1000, 0o700);
        directory(base, data.dev, 1000, 0o700);
        directory(root, data.dev, 1000, 0o700, true);
        if (!both) return data;

        const system = inspect(rows, entries, '/', '/dev/disk/by-uuid/' + systemUUID, '/dev/vda2',
            systemUUID, '/block/vda/vda2');
        if (system.dev === data.dev) fail(mismatch);
        directory('/home', system.dev, 0, 0o755);
        directory('/home/ubuntu', system.dev, 1000, 0o750);
        directory(anchor, system.dev, 1000, 0o700, true);
        return { data, anchor: system };
    } catch (error) {
        if ([mismatch, unavailable, permissions].includes(error.code)) throw error;
        if (['EACCES', 'EPERM', 'ELOOP', 'ENOTDIR'].includes(error.code)) fail(permissions);
        fail(unavailable);
    }
}

module.exports = { base, root, anchor, modelFile: allocation + '/model.token', assertData: candidate => verify(candidate, false),
    assertVolumes: candidate => verify(candidate, true) };
