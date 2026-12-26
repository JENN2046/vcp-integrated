'use strict';
const jev = require('../../modules/jevToolCallExp');
// A presentation threshold, not a truncation limit. Short and single-command
// answers should not force another round trip to get the same information.
const AUTO_INDEX_CHARS = 4096;
let manager;

exports.initialize = (_, { pluginManager }) => { manager = pluginManager; };

// A document lookup only reads the request's existing device-scoped catalog.
// Do not register this as a delegated resource or authorize target commands.
exports.personalResource = 'catalog';
exports.describeScope = scope => scope?.personal ? '传 targetTool 查询本次可用工具，detail=index 看目录，targetCommand 查单项，detail=full 看完整说明。' : null;
exports.assertCoreAuthority = args => {
    const execution = require('../../modules/requestExecutionContext');
    const session=execution.currentResearch();
    if(session?.ownerAuthority && session.ownerAuthority===execution.currentCoreNativeAuthority() && session.catalog)
        return {access:'read',catalog:session.catalog};
    if (!execution.readOnlyNow()) return;
    const allowed = ['targetTool', 'toolName', 'toolname', 'targetCommand', 'detail', 'maid', 'valet'];
    const target = args?.targetTool ?? args?.toolName ?? args?.toolname;
    if (execution.currentDelegation() || execution.currentResearch() ||
        typeof target !== 'string' || !target.trim() ||
        Object.keys(args).some(k => !allowed.includes(k) || typeof args[k] !== 'string')) {
        require('../../modules/toolQueryDiagnostics').count('scope_denied');
        throw require('../../core/nativeCapabilityGrants').denied();
    }
    return { access: 'read' };
};

function block(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    const fence = '`'.repeat(Math.max(2, ...(text.match(/`+/g) || []).map(s => s.length)) + 1);
    return `${fence}text\n${text}\n${fence}`;
}

exports.processToolCall = ({ targetTool, toolName, toolname, targetCommand, detail }) => {
    require('../../modules/toolQueryDiagnostics').count('plugin_enter');
    const input = targetTool ?? toolName ?? toolname;
    if (typeof input !== 'string' || !input.trim()) throw new Error('请指定 targetTool（插件名或 JEV 别名）');
    const session=require('../../modules/requestExecutionContext').currentResearch();
    const plugins=session ? session.catalog : (manager.requestToolScope?.() || manager).plugins;
    if(!plugins)return '本轮未提供工具目录。';
    const names = jev.queryToolNames(input.trim(), plugins);
    if (!names.length) return '未找到已注册的插件。';
    if (names.length > 1) return `别名有歧义，请指定正式插件名：${names.join('、')}`;
    const plugin = plugins.get(names[0]);
    const lines = [`# ${plugin.name}${plugin.displayName ? ` · ${plugin.displayName}` : ''}`];
    const commands = plugin.capabilities?.invocationCommands;
    if (!Array.isArray(commands) || !commands.length) return `${lines[0]}\n\n该插件配置文件未暴露调用指令。`;
    if (plugin.agentCallable === false) return `${lines[0]}\n\n该插件未开放模型调用。`;
    const label = cmd => cmd?.commandIdentifier || cmd?.command || cmd?.name || cmd?.invocation?.command;
    const wanted = typeof targetCommand === 'string' ? targetCommand.trim().toLowerCase() : '';
    const mode = String(detail ?? '').trim().toLowerCase();
    if (mode && mode !== 'index' && mode !== 'full') return 'detail 只接受 index（目录）或 full（完整说明），也可省略。';
    const labels = [...new Set(commands.map(label).filter(v => typeof v === 'string' && v.trim()))];
    const directory = () => lines[0] + '\n指令目录：' + labels.join('、') +
        '\n只列名称。用 ToolQuery 传相同 targetTool 并加 targetCommand 查参数与示例，按指定设备和范围调用。需要全部说明时省略 targetCommand，传 detail="full"。';
    const matches = cmd => [label(cmd), cmd?.command, cmd?.invocation?.command]
        .some(value => typeof value === 'string' && value.toLowerCase() === wanted);
    if (wanted && !commands.some(matches)) {
        return '未找到该指令。\n' + directory();
    }
    if (!wanted && mode === 'index' && labels.length) return directory();
    if (plugin.description) lines.push(plugin.description);
    commands.forEach((cmd, i) => {
        if (!cmd || (wanted && !matches(cmd))) return;
        lines.push(`## ${i + 1}. ${label(cmd) || '未命名指令'}`);
        if (cmd.description) lines.push(cmd.description);
        const example = cmd.example || cmd.examples;
        if (example) lines.push('**调用示例**', block(example));
        if (cmd.shortDescription && cmd.shortDescription !== cmd.description) lines.push(cmd.shortDescription);
        if (cmd.invocation?.injectCommand === false) {
            lines.push('**结构化调用**：桥接端仅发送业务参数，省略 command。');
        } else if (cmd.invocation?.command) {
            lines.push(`**结构化调用**：桥接端自动填写 command=${cmd.invocation.command}，只需提供业务参数。`);
        }
        if (cmd.parameters) lines.push('**参数**', block(cmd.parameters));
    });
    const text = lines.join('\n\n');
    if (!wanted && !mode && labels.length > 1 && text.length > AUTO_INDEX_CHARS) {
        const index = directory();
        if (index.length < text.length) return index;
    }
    return text;
};
