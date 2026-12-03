'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { executeTopicMemo } = require('../../TopicMemo/TopicMemo.js');

const DEFAULT_VCP_URL = 'http://127.0.0.1:6005';
const MAX_RIVER_ITEM_CHARS = 8000;
const MAX_RIVER_TOTAL_CHARS = 32000;

const BLOCK_START = '<<<[' + 'TOOL_REQUEST]>>>';
const BLOCK_END = '<<<[' + 'END_TOOL_REQUEST]>>>';
const ESCAPE_START = '「始' + 'ESCAPE」';
const ESCAPE_END = '「末' + 'ESCAPE」';
const RIVER_V2_HEADER = '[VCP_TOPIC_RIVER_V2]';
const RIVER_V2_FOOTER = '[/VCP_TOPIC_RIVER_V2]';
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const RESERVED_ESCAPE = /[「{](?:始|末)ESCAPE[」}]|<<<\[(?:END_)?TOOL_REQUEST_ESCAPE\]>>>/i;

const identifier = {
    type: 'string',
    minLength: 1,
    maxLength: 256,
    pattern: '^[^\\r\\n\\x00-\\x1f\\x7f]*\\S[^\\r\\n\\x00-\\x1f\\x7f]*$',
};
const contentText = {
    type: 'string',
    minLength: 1,
    pattern: '[\\s\\S]*\\S[\\s\\S]*',
};
const boolean = { type: 'boolean' };
const positive = { type: 'integer', minimum: 1 };
const natural = { type: 'integer', minimum: 0 };

const contextItemSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['content'],
    properties: {
        kind: { type: 'string', enum: ['user', 'assistant', 'tool'] },
        name: identifier,
        content: contentText,
    },
};

const schema = (properties = {}, required = [], constraints = {}) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
    ...constraints,
});

function defineTopicTool(name, plugin, command, description, inputSchema, readOnly, toArgs = args => args) {
    return {
        name,
        plugin,
        command,
        description,
        inputSchema,
        toArgs,
        annotations: {
            readOnlyHint: readOnly,
            destructiveHint: false,
            idempotentHint: readOnly,
            openWorldHint: false,
        },
    };
}

const topicTools = [
    defineTopicTool(
        'tm_list_topics',
        'TopicMemo',
        'ListTopics',
        '获取指定 Agent 或群组的话题列表（标题、topic_id、创建时间与未读标记）。支持关键词 query 过滤、unreadOnly 筛选及 limit/offset 分页。',
        schema(
            {
                maid: identifier,
                query: identifier,
                unreadOnly: boolean,
                limit: { type: 'integer', minimum: 1, maximum: 200 },
                offset: natural,
            },
            ['maid'],
        ),
        true,
        args => ({
            maid: args.maid,
            query: args.query,
            unreadOnly: args.unreadOnly,
            limit: args.limit,
            offset: args.offset,
        }),
    ),
    defineTopicTool(
        'tm_outline_topic',
        'TopicMemo',
        'OutlineTopic',
        '渐进阅读 L1：获取指定话题的轻量楼层大纲（#seq 序号、发言者、时间、字数、工具/附件计数与首行摘要），避免直接拉取长正文；支持 startSeq/endSeq/limit。',
        schema(
            {
                topicId: identifier,
                maid: identifier,
                startSeq: positive,
                endSeq: positive,
                limit: { type: 'integer', minimum: 1, maximum: 200 },
            },
            ['topicId'],
        ),
        true,
        args => ({
            topic_id: args.topicId,
            maid: args.maid,
            startSeq: args.startSeq,
            endSeq: args.endSeq,
            limit: args.limit,
        }),
    ),
    defineTopicTool(
        'tm_search_topic',
        'TopicMemo',
        'SearchTopic',
        '渐进阅读 L2：在单话题内部按字面量或正则检索匹配楼层，返回命中 #seq 序号与上下文片段，用于精准定位后再点读正文。',
        schema(
            {
                topicId: identifier,
                query: identifier,
                maid: identifier,
                isRegex: boolean,
                caseSensitive: boolean,
                includeTools: boolean,
                maxResults: { type: 'integer', minimum: 1, maximum: 100 },
            },
            ['topicId', 'query'],
        ),
        true,
        args => ({
            topic_id: args.topicId,
            query: args.query,
            maid: args.maid,
            isRegex: args.isRegex,
            caseSensitive: args.caseSensitive,
            includeTools: args.includeTools,
            maxResults: args.maxResults,
        }),
    ),
    defineTopicTool(
        'tm_get_topic_content',
        'TopicMemo',
        'GetTopicContent',
        '渐进阅读 L3：按 topicId 读取单聊或群聊对话历史。超长话题默认自动截取尾部窗口；支持 tail、startSeq/endSeq 精确翻页、maxCharsPerTurn 单楼上限与 includeTools 展开可见工具结果；代码缩进与泛型尖括号完整保留。',
        schema(
            {
                topicId: identifier,
                maid: identifier,
                tail: positive,
                startSeq: positive,
                endSeq: positive,
                maxCharsPerTurn: { type: 'integer', minimum: 200, maximum: 200000 },
                includeTools: boolean,
            },
            ['topicId'],
        ),
        true,
        args => ({
            topic_id: args.topicId,
            maid: args.maid,
            tail: args.tail,
            startSeq: args.startSeq,
            endSeq: args.endSeq,
            maxCharsPerTurn: args.maxCharsPerTurn,
            includeTools: args.includeTools,
        }),
    ),
];

function normalizeVcpUrl(rawUrl = DEFAULT_VCP_URL) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error('vcpUrl must be a non-empty string');
    let parsed;
    try { parsed = new URL(rawUrl.trim()); }
    catch { throw new Error('vcpUrl must be a valid HTTP(S) URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('vcpUrl must use http or https');
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error('vcpUrl must not include credentials, query or hash');
    }
    return parsed.toString().replace(/\/+$/, '');
}

function assertSafeValue(key, value) {
    const text = String(value);
    if (CONTROL_CHARS.test(text)) throw new Error(`Invalid control character in ${key}`);
    if (RESERVED_ESCAPE.test(text)) throw new Error(`Reserved VCP escape marker is not allowed in ${key}`);
    return text;
}

// 与前端 modules/services/topicRiverQuote.js 对齐的纯 CJS V2 引用编码器（保持双层折叠卡片完全惰性且零 DOM 副作用）
const escapeQuoteText = text => String(text).replace(/[&<>[\]{}\\`*_~!#@|\u2028\u2029]/g,
    char => `&#${char.charCodeAt(0)};`);

function clipQuoteContent(text, maxChars = MAX_RIVER_ITEM_CHARS) {
    const normalized = String(text || '').trim();
    if (normalized.length <= maxChars) return normalized;
    const headLen = Math.floor(maxChars * 0.75);
    const tailLen = Math.max(50, Math.floor(maxChars * 0.25));
    return `${safeSlice(normalized, 0, headLen)}\n\n［随附内容过长，中段已截断］\n\n${safeSlice(normalized, normalized.length - tailLen, normalized.length)}`;
}

function encodeV2RiverRows(items = []) {
    if (!Array.isArray(items) || !items.length) return '';
    const rows = [];
    let totalChars = 0;
    for (const item of items) {
        if (!item || typeof item.content !== 'string' || !item.content.trim()) continue;
        const kind = item.kind === 'tool' ? '工具结果' : item.kind === 'user' ? '用户' : '助手';
        const cleanName = typeof item.name === 'string' ? item.name.replace(/\s+/gu, ' ').trim() : '';
        const label = cleanName ? `${escapeQuoteText(cleanName)}（${kind}）` : kind;
        const remaining = MAX_RIVER_TOTAL_CHARS - totalChars;
        if (remaining < 200) break;
        const clipped = clipQuoteContent(item.content, Math.min(MAX_RIVER_ITEM_CHARS, remaining));
        totalChars += clipped.length;
        const body = clipped.split(/\r\n?|\n/).map(line => (line ? `> ${escapeQuoteText(line)}` : '>'));
        rows.push([`#### ${rows.length + 1} · ${label}`, ...body].join('\n'));
    }
    return rows.length ? `${RIVER_V2_HEADER}\n${rows.join('\n\n')}\n${RIVER_V2_FOOTER}` : '';
}

function resolveDefaultLocalAppDataDir(config) {
    if (typeof config.vcpAppDataPath === 'string' && config.vcpAppDataPath.trim()) {
        return path.resolve(config.vcpAppDataPath);
    }
    if (config.topicReadMode === 'http') return null;
    const baseUrl = normalizeVcpUrl(config.vcpUrl || DEFAULT_VCP_URL);
    // 仅当保持默认本机主服务地址或显式要求 local 模式时启用同仓直读，避免干扰自定义远端或 Mock 测试端口。
    if (config.topicReadMode !== 'local' && baseUrl !== DEFAULT_VCP_URL) return null;
    const candidate = path.resolve(__dirname, '../../../../AppData');
    return fs.existsSync(path.join(candidate, 'Agents')) ? candidate : null;
}

function createTopicClient(config = {}) {
    const localAppDataDir = config.topicReadMode === 'http' ? null : resolveDefaultLocalAppDataDir(config);
    return {
        available: Boolean(localAppDataDir),
        async call(tool, args = {}) {
            if (!localAppDataDir || tool.plugin !== 'TopicMemo') {
                return { isError: true, content: [{ type: 'text', text: 'No authorized local topic reader' }] };
            }
            try {
                const text = await executeTopicMemo({ ...tool.toArgs(args), command: tool.command }, { vchatDataDir: localAppDataDir });
                return {
                    content: [{ type: 'text', text }],
                    structuredContent: { mode: 'local_direct', command: tool.command, textLength: text.length }
                };
            } catch (error) {
                return { isError: true, content: [{ type: 'text', text: `[TopicMemo] ${error.message}` }] };
            }
        },
        async close() {}
    };
}

module.exports = {
    DEFAULT_VCP_URL,
    topicTools,
    normalizeVcpUrl,
    encodeV2RiverRows,
    createTopicClient,
};