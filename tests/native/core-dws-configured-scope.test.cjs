'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const dws = require('../../apps/server/Plugin/DWS/DWS');
const native = require('../../apps/server/modules/requestExecutionContext');
const request = { command: 'Execute', cliPath: 'aitable base list', parameters: { limit: 1 } };
test('configured DWS denies legacy dispatch before loading or reaching the CLI', async () => {
    assert.throws(() => dws.assertCoreAuthority(request), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    await assert.rejects(dws.processToolCall(request), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
});
test('registered DWS requires the current Core Work to carry a profile authority', async () => {
    process.env.VCP_DWS_TOOL_BINARY = '/never-used';
    process.env.VCP_DWS_TOOL_CONFIG_DIR = '/never-used';
    process.env.VCP_DWS_TOOL_PROFILE = 'synthetic:profile';
    const scope = { workId: 'fixture', fence() {}, signal: new AbortController().signal };
    await assert.rejects(native.runCoreTurn(scope, () => dws.processToolCall(request)),
        /DWS_PROFILE_FORBIDDEN/);
});
test('only Core grants for the configured profile authorize dispatch', async () => {
    const {createHash}=require('node:crypto');
    const {createWorkAuthority}=require('../../apps/server/core/nativeCapabilityGrants');
    const hash=createHash('sha256').update('synthetic:profile').digest('hex');
    const fence=()=>{};
    const run=(grants,call)=>native.runCoreTurn({
        workId:'fixture', fence, signal:new AbortController().signal,
        coreNativeAuthority:createWorkAuthority(()=>grants,'personal','fixture',fence)
    },call);
    await assert.rejects(run({},()=>dws.assertCoreAuthority(request)),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    // Check the grant before execution; this passes the authority check
    // with no executable or provider request.
    await run({dwsProfiles:[hash]},()=>dws.assertCoreAuthority({command:'OpenApiPreview'}));
});
