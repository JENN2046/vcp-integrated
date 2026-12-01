'use strict';

// Staging only. This is not a runtime configuration loader. It uses the native
// dotenv parser supplied by the caller, and emits a narrow EnvironmentFile
// fragment rather than copying or rewriting either complete configuration.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const profileKeys = new Set([
    'VarToolList', 'VarToolLite', 'VarJEVTool', 'JEV_PROVIDER', 'JEV_TIMEOUT_MS',
    'JEV_MAX_RETRIES', 'JEV_RETRY_BASE_DELAY_MS', 'JEV_APP_TITLE',
    'JEV_THIRD_PARTY_EXP', 'VCP_FC_DEBUG', 'VCP_CORE_JEV_TOOL_ALLOWLIST',
    'JEV_THIRD_PARTY_ALLOWLIST', 'VCP_CORE_JEV_PROVIDER', 'TarSysPrompt',
    'TarEmojiPrompt', 'VarDailyNoteGuide', 'VarForum', 'VarHome', 'VarUser',
    'VarSystemInfo', 'VarRendering', 'VarRyanThink'
]);
const privateKeys = ['VarHome', 'VarUser'];
const deny = code => { throw Object.assign(new Error(code), { code }); };
const own = (object, key) => Object.hasOwn(object, key);
const plainDescription = value => typeof value === 'string' &&
    value === value.trim() && Buffer.byteLength(value) <= 160 &&
    /^[\p{L}\p{N}\p{M}\p{Zs}.,，。:：()（）·_+=~-]{1,100}$/u.test(value) &&
    !/(?:sk-|api[_ -]?key|password|secret|token|bearer|密钥|密码|口令|验证码)/i.test(value);
const safeZone = value => {
    if (typeof value !== 'string' || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/.test(value)) return false;
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
    catch { return false; }
};
const safeEnvValue = value => typeof value === 'string' && !/['"\\\r\n\0\u0001-\u001f\u007f]/u.test(value);

function buildFragment({ native, current, defaults, parse }) {
    if (Object.keys(defaults).length !== profileKeys.size ||
        Object.keys(defaults).some(key => !profileKeys.has(key))) deny('RESTORE_PUBLIC_PROFILE_KEY_DRIFT');
    // A previously admitted provider or experiment changes the operation's scope.
    // Do not print, move or infer credentials; do not turn a live service off.
    if (current.JEV_API_KEY || current.VCP_CORE_JEV_API_KEY) deny('RESTORE_JEV_CREDENTIAL_STATE_CHANGED');
    const values = { ...defaults };
    const restored = [];
    for (const key of privateKeys) {
        if (!plainDescription(native[key])) deny('RESTORE_PRIVATE_DESCRIPTION_REVIEW_REQUIRED_' + key);
        values[key] = native[key];
        restored.push(key);
    }
    const zone = native.DEFAULT_TIMEZONE;
    const report = native.REPORT_TIMEZONE || zone;
    if (!safeZone(zone) || !safeZone(report)) deny('RESTORE_NATIVE_TIMEZONE_REVIEW_REQUIRED');
    values.DEFAULT_TIMEZONE = zone;
    values.REPORT_TIMEZONE = report;
    values.VarSystemInfo = '当前正式会话由 Linux 上的 Core 统一执行；桌面端和手机端通过各自已授权的连接使用资源，以真实工具回执与已核实的运行环境为准。';
    values.VarRendering = '优先使用清晰的纯文本或普通 Markdown 表达结构。只有确定当前客户端支持时才使用专用富渲染，不假定手机支持 HTML、脚本或交互组件。';
    values.VarVCPGuide = '根据实际注册的工具说明与当前授权使用原生 VCP 工具。不要将未准入的能力、模型自述或虚构结果当成实际执行回执。';
    const disabled = ['JEV_THIRD_PARTY_EXP','VCP_FC_DEBUG'];
    const empty = ['VCP_CORE_JEV_TOOL_ALLOWLIST','JEV_THIRD_PARTY_ALLOWLIST'];
    if (disabled.some(key => values[key] !== 'false') || empty.some(key => values[key] !== '') ||
        values.VarToolList !== 'CoreAvailableTools.txt' || values.VarToolLite !== 'CoreAvailableTools.txt' ||
        values.VarJEVTool !== 'CoreJevStatus.txt') deny('RESTORE_PUBLIC_ADMISSION_DRIFT');
    const additions = {}, retained = [];
    for (const [key,value] of Object.entries(values)) {
        if (!safeEnvValue(value)) deny('RESTORE_UNREPRESENTABLE_VALUE_' + key);
        if (own(current,key)) {
            if (current[key] !== value) deny('RESTORE_CURRENT_CONFIG_CONFLICT_' + key);
            retained.push(key);
        } else additions[key] = value;
    }
    // This restricted single-line, single-quoted subset has identical semantics
    // in native dotenv and systemd EnvironmentFile. No shell expansion or eval.
    const fragment = '# NCC native guidance; staged only. No credentials.\n' +
        Object.entries(additions).map(([key,value]) => key + "='" + value + "'").join('\n') + '\n';
    if (!isDeepStrictEqual(parse(Buffer.from(fragment)),additions)) deny('RESTORE_NATIVE_ENV_ROUNDTRIP_FAILED');
    return {
        fragment, additions, values,
        report: { restoredPrivateKeys:restored, addedKeys:Object.keys(additions).sort(), retainedKeys:retained.sort(),
            timezone:zone, reportTimezone:report, reboundKeys:['VarSystemInfo','VarRendering','VarVCPGuide'],
            pending:['original-desktop-rendering','diary-data-and-grants','forum-authorization','sticker-resource-authority','external-jev'],
            credentialValuesCopied:false }
    };
}

function stage({ nativeFile, currentFile, publicRoot, tvsRoot, toolConfigRoot, output, parse }) {
    const original = fs.readFileSync(nativeFile), current = fs.readFileSync(currentFile);
    const plan = buildFragment({
        native:parse(original), current:parse(current),
        defaults:parse(fs.readFileSync(path.join(publicRoot,'core/configDefaults/native-guidance.env.example'))),parse
    });
    const assets = [];
    for (const name of ['CoreAvailableTools.txt','CoreJevStatus.txt']) {
        const bytes = fs.readFileSync(path.join(publicRoot,'TVStxt',name));
        const target = path.join(tvsRoot,name);
        if (fs.existsSync(target) || fs.lstatSync(target,{throwIfNoEntry:false})) {
            const info = fs.lstatSync(target);
            if (!info.isFile() || info.isSymbolicLink() || !fs.readFileSync(target).equals(bytes)) deny('RESTORE_TVS_CONFLICT_' + name);
            assets.push({name,bytes,install:false});
        } else assets.push({name,bytes,install:true});
    }
    const policyName='jev_third_party_policy.json';
    const policyBytes=fs.readFileSync(path.join(publicRoot,'core/configDefaults',policyName+'.example'));
    const selected={mode:'selected',allowlist:[]};
    if (!isDeepStrictEqual(JSON.parse(policyBytes),selected)) deny('RESTORE_POLICY_TEMPLATE_DRIFT');
    const targetPolicy=path.join(toolConfigRoot,policyName);
    const presentPolicy=fs.lstatSync(targetPolicy,{throwIfNoEntry:false});
    if (presentPolicy && (!presentPolicy.isFile() || presentPolicy.isSymbolicLink() ||
        !isDeepStrictEqual(JSON.parse(fs.readFileSync(targetPolicy)),selected))) deny('RESTORE_POLICY_CONFLICT');

    // Validate everything before creating any output, and never overwrite a
    // preexisting staging or live path. The caller controls the private parent.
    fs.mkdirSync(output,{mode:0o700});
    fs.chmodSync(output,0o700);
    const write=(rel,bytes)=>fs.writeFileSync(path.join(output,rel),bytes,{mode:0o600,flag:'wx'});
    write('core-guidance.env',plan.fragment);
    fs.mkdirSync(path.join(output,'TVStxt'),{mode:0o700});
    for(const asset of assets) if(asset.install) write('TVStxt/'+asset.name,asset.bytes);
    fs.mkdirSync(path.join(output,'ToolConfigs'),{mode:0o700});
    if(!presentPolicy)write('ToolConfigs/'+policyName,policyBytes);
    const readback=parse(fs.readFileSync(path.join(output,'core-guidance.env')));
    if(!isDeepStrictEqual(readback,plan.additions) || !privateKeys.every(key=>
        (own(readback,key)?readback[key]:parse(current)[key])===parse(original)[key])) deny('RESTORE_PRIVATE_READBACK_FAILED');
    if(!fs.readFileSync(nativeFile).equals(original)||!fs.readFileSync(currentFile).equals(current)) deny('RESTORE_SOURCE_CHANGED');
    const report={status:'PASS_PRIVATE_GUIDANCE_STAGED_NOT_LIVE',...plan.report,
        nativeParserRoundtrip:true,privateValuesReadbackEqual:true,
        addedTvsFiles:assets.filter(x=>x.install).map(x=>x.name),
        selectedEmptyPolicyStaged:!presentPolicy,existingEnvBytesUnchanged:true,
        sourceEnvBytesUnchanged:true,productionApplied:false};
    write('RESULT.json',JSON.stringify(report,null,2)+'\n');
    return report;
}
module.exports={buildFragment,stage};
