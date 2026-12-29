'use strict';

// Local signed delta only. The installed worker owns exit observation, the
// atomic exchange, LaunchServices startup, health checks and rollback.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {signingPlan, verifyCandidateSigner} = require('./signing.cjs');

async function main() {
    const home = require('node:os').homedir();
    const installed = path.join(home, 'Applications/VCPChat.app');
    const candidate = path.join(__dirname, 'VCPChat.app');
    const expectedId = 'com.vcp.chatdesktop';
    const mode = process.argv[2];
    if (!['--check','--apply'].includes(mode) || process.platform !== 'darwin' ||
        process.execPath !== path.join(installed, 'Contents/MacOS/VCP聊天客户端') ||
        fs.statSync('/dev/console').uid !== process.getuid()) throw Error('MAC_DAILY_SESSION_REQUIRED');
    const {base:current, buildId:next} = require('./patch.json');
    const root = path.join(installed,'Contents/Resources/app.asar/modules/bootstrap');
    const {verifyApp} = require(root + '/mac-update.cjs');
    const {runWorker} = require(root + '/mac-update-worker.cjs');
    const {profileProof} = require(root + '/mac-profile.cjs');
    const {resolveStateRoot} = require(root + '/launch-protocol.js');
    const {acquireUpdateLock} = require(root + '/update-manager.js');
    const stateRoot = resolveStateRoot({env:{}});
    const profile = path.join(path.dirname(stateRoot),'profile');
    const proof = profileProof(profile);
    if (fs.existsSync(path.join(__dirname,'result.json')) || current === next ||
        fs.statSync(installed).dev !== fs.statSync(candidate).dev ||
        await verifyApp(installed, expectedId, process.arch) !== current ||
        await verifyApp(candidate, expectedId, process.arch) !== next) throw Error('MAC_DAILY_BUILD_CHANGED');
    verifyCandidateSigner(installed, candidate, signingPlan(installed));
    if (mode === '--check') return console.log('Verified signed delta', current, next);
    fs.mkdirSync(stateRoot,{recursive:true});
    const lock = acquireUpdateLock(stateRoot);
    let parent;
    try {
        if (profileProof(profile) !== proof) throw Error('MAC_PROFILE_CHANGED');
        // Ask just this running daily app to quit normally. Its busy guard can refuse.
        parent = Number(execFileSync('/usr/bin/swift', ['-', expectedId, process.execPath], {
            encoding:'utf8', input:`
import AppKit
let args = CommandLine.arguments
let matches = NSRunningApplication.runningApplications(withBundleIdentifier: args[1])
    .filter { $0.executableURL?.path == args[2] }
guard matches.count == 1, let app = matches.first, app.terminate() else { exit(75) }
print(app.processIdentifier)
`}));
        if (!Number.isSafeInteger(parent) || parent <= 1) throw Error('MAC_DAILY_PID_REQUIRED');
    } finally { lock.release(); }
    await runWorker({installed,candidate,expectedId,current,next,stateRoot,profile,proof,parent,temp:__dirname});
}
main().catch(error => { console.error(error.code || error.message); process.exitCode=1; });
