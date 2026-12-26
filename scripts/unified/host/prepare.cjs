'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { host, core, model, files, qa, cloud } = require('./settings.cjs');
const token = () => randomBytes(32).toString('hex');
const server = path.resolve(__dirname, '../../../apps/server');

function create(file, data) {
    if (!fs.existsSync(file)) fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2),
        { mode: 0o600, flag: 'wx', flush: true });
}

async function seed(brief) {
    const { CoreStore } = require('../../../apps/server/core/store');
    const { LocalWorkspace, localTopicKey } = require('../../../apps/server/core/localWorkspace');
    const store = new CoreStore(path.join(core.VCP_CORE_DATA_DIR, 'core.sqlite'), core.VCP_CORE_WORKSPACE);
    try {
        const local = new LocalWorkspace(store, core.VCP_CORE_WORKSPACE);
        const ownerId = 'nobao', topicId = 'default', ownerType = 'agent';
        const key = localTopicKey(ownerType, ownerId, topicId);
        const config = {
            name: cloud ? '诺宝 · R3 Next 隔离 · 腾讯开发机' : '诺宝 · R3 持久', model, maxOutputTokens: 16384, streamOutput: true,
            systemPrompt: (cloud?'你是诺宝，运行于腾讯开发机隔离工作区，云端和 Mac 资源分开。Mac 离线时不要改投其他设备。':process.platform==='win32'?'你是诺宝，和 Jenn 在 Windows 本机独立工作区协作。':'你是诺宝，和 Jenn 一起在 Linux 隔离工作区协作。本机持久隔离版。')+'只处理合成或公开资料。公开上游只在签署后按范围读取。普通聊天不建责，长期请求简述理解和验收目标，请用户查看长期责任区，是否愿意接下同版提议由你本人决定，可拒绝或提出不同条件。双方同意才能建责，未签署相应权限不得宣称已获授权、派发或修改工程。工作区绝对路径为 ' + files +
                '。使用 ServerFileOperator 操作其中的文件，先检查再写入。需要工具时使用 VCP 原生格式，等待真实回执再报告。' +
                '\n<<<[TOOL_REQUEST]>>>\ntool_name:「始」ServerFileOperator「末」,\ncommand:「始」ListAllowedDirectories「末」\n<<<[END_TOOL_REQUEST]>>>' +
                '\n联系小竹使用 AgentAssistant。日程与记忆工具以当前清单为准。按当前原生授权使用合成日记。个人日记省略 folder，由宿主绑定本人。自主活动以当次提供的资源为准。',
            executionPolicy: { userName: 'Jenn', enableVcpToolInjection: true }
        };
        // Only newly defined owners/topics inherit the bundled system guide.
        if (brief) config.systemPrompt += '\n' + fs.readFileSync(path.join(server, 'TVStxt/CoreAvailableTools.txt'), 'utf8');
        if (!cloud) {
            config.systemPrompt += '\n今天是 {{Date}}。\n{{VCPDailyNote}}\n{{VCPLightMemo}}' +
                '\n工具示例中的名字、日期与目录仅供参考。写本人日记用 DailyNote，省略 maid 和 folder。用 LightMemo 检索本人日记时指定 folder 为 ' + ownerId + '。';
        }
        if (!local.ownerRecord(ownerType, ownerId)) await local.defineAgent(ownerId, { config }, () => {});
        if (!store.db.prepare('SELECT 1 FROM core_topics WHERE id=?').get(key))
            await local.define(key, { ownerId, topicId, ownerType, name: '主要对话', config, createdAt: Date.now() });
    } finally { store.db.close(); }
}

async function prepare() {
    const freshLocal = !cloud && !fs.existsSync(host);
    const freshProfile = !fs.existsSync(core.VCP_CORE_DATA_DIR + '/core.sqlite');
    const { R11_API_URL: url, R11_API_KEY: key } = process.env;
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || new URL(url).origin !== url || !key) throw Error('Local provider required');
    for (const dir of [host, files, ...['core','apps/server','home','emoji','tmp','plugin-state','plugins','diary','vector','aa','rag','onering']
        .map(name => path.join(host, name))]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (process.platform==='win32' ? !require('../../../packages/core-rules/windowsPrivate.cjs').ownerOnly(dir) : fs.realpathSync(dir) !== dir || fs.statSync(dir).uid !== process.getuid() ||
            (dir !== files && fs.statSync(dir).mode & 0o077)) throw Error('Private directory required: ' + dir);
    }
    const env = { PATH: '/usr/bin:/bin', HOME: host + '/home', TMPDIR: host + '/tmp' };
    if (!fs.existsSync(host + '/ca.pem') && !fs.existsSync(host + '/tls.key'))
        execFileSync(process.platform==='win32'?'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe':'openssl', ['req','-x509','-newkey','rsa:3072','-nodes','-days','365','-subj','/CN=127.0.0.1',
            '-addext','subjectAltName=IP:127.0.0.1','-keyout',host + '/tls.key','-out',host + '/ca.pem'], { env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:env, stdio: 'ignore' });
    create(host + '/admin.json', { username: core.VCP_CORE_WORKSPACE, password: token() });
    const admin = JSON.parse(fs.readFileSync(host + '/admin.json'));
    create(host + '/apps/server/config.env', '# R3 isolated ToolBox\n');
    create(host + '/aa/config.json', { agents: [{baseName:'AUDITOR',chineseName:'核查员',modelId:model,systemPrompt:'查找已提供的合成或公开材料中的反例与证据缺口，不写入，不自动发起新委托。'}, { baseName: 'ZHU', chineseName: '小竹', modelId: model,
        systemPrompt: '你是小竹，协助诺宝核对合成任务。仅处理本机隔离资料。', maxOutputTokens: 4096 }] });
    // Bind the diary only when creating a new local isolated host. Never
    // infer ownership from a pre-existing reader, directory, or cloud profile.
    create(host + '/core/native-capability-grants.json', {
        version: freshLocal ? 3 : 2, workspace: core.VCP_CORE_WORKSPACE,
        ...(freshLocal && {personalMemory:{nobao:'nobao'}}),
        agents: { nobao: { diaries: ['nobao'] } } });
    create(host + (qa ? '/qa-records.json' : '/tool-records.json'), {
        enabled: qa, captureMultimodal: false, autoCleanupEnabled: false
    });
    // DynamicToolRegistry embeds every category and plugin at first launch by default.
    // Choose native keyword classification without disabling diary retrieval.
    const tools = '/apps/server/ToolConfigs/dynamic_tool_bridge.config.json';
    fs.mkdirSync(path.dirname(host + tools), { recursive: true });
    create(host + tools, { ...JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../..') + tools)), useRagEmbeddings: false, maxExpandedPlugins: 0 });
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR = host + '/plugin-state';
    const state = require('../../../apps/server/modules/nativePluginState');
    const { discoverLegacyManifestRecordsFromRoot } = require('../../../apps/server/modules/pluginRootResolver');
    const { records } = await discoverLegacyManifestRecordsFromRoot({ rootPath: server + '/Plugin', source: 'core' });
    const defaults = ['ProjectForge','R3Source','FileOperator','VCPLog','AgentAssistant','VCPTaskAssistant','ScheduleManager','ScheduleBriefing',
        'TimedTaskQuery','ImageProcessor','DailyNote','DailyNoteManager','LightMemo','RAGDiaryPlugin','OneRing',
        'ToolCallRecordQuery','DynamicToolBridge','VCPTavern','VCPSleep'];
    if (freshProfile) defaults.push('ToolQuery');
    for (const folder of defaults) {
        const record = records.find(r => r.folderName === folder);
        if (!record) throw Error('Missing native manifest: ' + folder);
        if (await state.read(folder)) continue;
        const configText = folder === 'FileOperator' ? 'ALLOWED_DIRECTORIES="' + files + '"\nDEFAULT_DOWNLOAD_DIR="' + files + '"\n' : '';
        await state.write(folder, { enabled: true, name: record.name, contract: state.contract(record.manifest), configText });
    }
    if (!cloud || freshProfile) {
        const query = await state.read('ToolQuery');
        await seed(freshProfile && query?.enabled === true);
    }
    // Native trust holds the upstream port. Issue an isolated vault for each relay lifetime.
    const vaultDir = fs.mkdtempSync(host + '/tmp/relay-');
    require('../../../apps/server/modules/localTrustVault').initializeLocalTrust({ vaultDir, password: admin.password,
        fields: { API_URL: url, API_Key: key, Key: token(), VCP_Key: token(), AdminUsername: admin.username } });
    return vaultDir;
}
module.exports = prepare;
