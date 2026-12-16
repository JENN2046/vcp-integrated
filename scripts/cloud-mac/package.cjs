'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const desktop = createRequire(path.resolve('package.json'));
const {appId, productName, binding} = desktop('./modules/bootstrap/mac-cloud.cjs');
const r3Cloud4 = binding(process.argv[2], fs.readFileSync(process.argv[3], 'utf8'));
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('Mac ARM64 required');
const {build, Platform, Arch} = desktop('electron-builder');
build({
    targets: Platform.MAC.createTarget('dir', Arch.arm64), publish:'never',
    config: {
        appId, productName, extraMetadata:{productName,r3Cloud4},
        mac:{icon:'assets/icon.png',identity:null},
        npmRebuild:false, electronDist:'node_modules/electron/dist', directories:{output:'cloud-stage'}
    }
}).then(() => {
    // Pass an explicit ad-hoc identity directly to the same Electron signing tool.
    // Builder's identity search treats '-' as a substring of installed names.
    const entitlements = desktop.resolve('app-builder-lib/templates/entitlements.mac.plist');
    return desktop('@electron/osx-sign').signAsync({
        app:path.resolve('cloud-stage/mac-arm64',productName+'.app'), platform:'darwin',
        identity:'-', identityValidation:false, preEmbedProvisioningProfile:false, preAutoEntitlements:false,
        optionsForFile:()=>({entitlements,hardenedRuntime:true})
    });
}).catch(error => {console.error(error);process.exitCode=1;});
