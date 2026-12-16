'use strict';
const fs = require('node:fs');
const path = require('node:path');

const data = '/srv/r3data';
const anchor = '/srv/r3anchor';
const base = data + '/private/product';
const messages = {
    'volume-unavailable': '持久卷尚未就绪。请挂载原盘并确认可读写，再完整退出并重开。',
    'volume-mismatch': '持久卷与原配置不符。请核对独立磁盘、UUID 和挂载来源，恢复原盘后重开。',
    'volume-permissions': '持久卷归属、路径或权限异常。请恢复原有所有者和私有权限后重开。'
};

function fail(code) {
    throw Object.assign(Error(messages[code]), {code});
}

function directory(dir, dev, uid, mode, optional=false) {
    const st = fs.lstatSync(dir, {throwIfNoEntry:false});
    if (!st && optional) return;
    if (!st) fail('volume-unavailable');
    if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o7777) !== mode ||
        fs.realpathSync(dir) !== dir) fail('volume-permissions');
    if (st.dev !== dev) fail('volume-mismatch');
}

// Only for the dedicated Linux candidate. Pin the expected UUID via root's
// fstab even on first installation, before the application has any state.
function inspect(mount, label, rows, entries) {
    const matches = rows.filter(row => row[4] === mount);
    if (!matches.length) fail('volume-unavailable');
    if (matches.length !== 1) fail('volume-mismatch');
    for (const row of rows) {
        if (!row[4]?.startsWith(mount + '/')) continue;
        // The session bus can activate desktop portals outside the trust paths.
        const type = row[row.indexOf('-')+1];
        if (row[4] === base+'/state/runtime/doc' && type === 'fuse.portal') continue;
        if (row[4] === base+'/state/runtime/gvfs' && type === 'fuse.gvfsd-fuse') continue;
        fail('volume-mismatch');
    }
    const row = matches[0], split = row.indexOf('-');
    if (row[3] !== '/' || split < 6 || row[split+1] !== 'ext4') fail('volume-mismatch');
    if (![row[5],row[split+3]].every(options => options?.split(',').includes('rw')))
        fail('volume-unavailable');

    const entriesForMount = entries.filter(entry => entry[1] === mount);
    const [source,,type] = entriesForMount[0] || [];
    if (entriesForMount.length !== 1 || type !== 'ext4' ||
        !/^UUID=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(source))
        fail('volume-mismatch');
    const uuid = source.slice(5);
    const dev = fs.statSync(mount).dev;
    // Verify the actual whole virtio disk. A label alone is reusable, a
    // bind mount can hide a subdirectory, and device numbers can change.
    const device = row[split+2];
    if (!/^\/dev\/vd[a-z]+$/.test(device)) fail('volume-mismatch');
    const block = fs.statSync(device);
    const sys = '/sys/dev/block/' + row[2];
    if (!block.isBlockDevice() || block.rdev !== dev ||
        path.basename(fs.realpathSync(sys)) !== path.basename(device) ||
        fs.readFileSync(sys+'/serial','utf8').trim() !== label ||
        fs.realpathSync('/dev/disk/by-uuid/'+uuid) !== device ||
        fs.realpathSync('/dev/disk/by-label/'+label) !== device)
        fail('volume-mismatch');
    directory(mount, dev, 0, 0o755);
    directory(mount+'/private', dev, process.getuid(), 0o700);
    return {dev,uuid};
}

function verify(root, both) {
    if (root !== base+'/state') fail('volume-mismatch');
    try {
        const fstab = fs.lstatSync('/etc/fstab');
        if (!fstab.isFile() || fstab.uid !== 0 || fstab.mode & 0o022) fail('volume-permissions');
        const entries = fs.readFileSync('/etc/fstab','utf8').split('\n').map(line => line.split('#')[0].trim().split(/\s+/));
        const rows = fs.readFileSync('/proc/self/mountinfo','utf8').split('\n').map(line => line.split(' '));
        const first = inspect(data,'R3DATA',rows,entries);
        directory(base,first.dev,process.getuid(),0o700,true);
        directory(root,first.dev,process.getuid(),0o700,true);
        if (!both) return first;
        const second = inspect(anchor,'R3ANCHOR',rows,entries);
        if (first.dev === second.dev || first.uuid === second.uuid) fail('volume-mismatch');
        return {data:first, anchor:second};
    } catch (error) {
        if (Object.hasOwn(messages,error.code)) throw error;
        if (['EACCES','EPERM','ELOOP','ENOTDIR'].includes(error.code)) fail('volume-permissions');
        fail('volume-unavailable');
    }
}

module.exports = {
    assertData: root => verify(root,false),
    assertVolumes: root => verify(root,true),
    anchorParent: anchor+'/private'
};
