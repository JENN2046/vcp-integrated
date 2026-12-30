// schema/server-connection — "服务器连接" 分区（M1）。
// Core 与原生连接在卡片内显式应用；其他设置继续使用现有自动保存。
// 网络笔记路径由分区 collect 钩子收集（M5-a）。
import { section, card, text, button, custom } from './kernel.js';
import { buildCoreConnectionPanel, buildNativeConnectionPanel } from '../connection-settings.js';

// 网络笔记路径容器：子行由 typed-field-owners 动态追加，渲染器只出壳。
function buildNetworkNotesContainer(doc) {
    const row = doc.createElement('div');
    row.className = 'vcp-settings-row vcp-settings-row-stacked';
    const container = doc.createElement('div');
    container.id = 'networkNotesPathsContainer';
    container.setAttribute('data-vcp-style', '5');
    row.append(container);
    return row;
}

export const serverConnectionSection = section('server-connection', '服务器连接', [
    card('coreConnection', {
        cardKey: 'core-connection',
        title: 'VCP Core',
        description: '主聊和正式分叉的消息由 Core 保存，可同步到已授权的设备。使用远程 Core 时，消息会发送到服务器。即使使用本机 Core，调用云端模型时也会将请求发送到设备外，可能包含消息、相关记忆和工具结果。',
        fields: [custom('coreConnectionControls', buildCoreConnectionPanel)],
    }),
    card('vcpConnection', {
        cardKey: 'vcp-connection',
        title: '通知与本机工具',
        description: '使用原生 WebSocket 连接；首次配置 Key 后，日常无需重复填写。',
        fields: [custom('nativeConnectionControls', buildNativeConnectionPanel)],
    }),
    card('suveiHumanAuthorization', {
        cardKey: 'suvei-human-authorization',
        title: 'SUVEI 人类授权',
        description: '绑定 VCPChat 当前 Human Owner 到 SUVEI Core。密码不保存，仅在本次应用会话登录时进入内存。',
        fields: [
            text('suveiHumanAuthorizationBaseUrl', {
                inputType: 'url',
                label: 'SUVEI Core URL',
                placeholder: '例如 https://suvei.example.com',
                stacked: true,
                save: { trim: true },
            }),
            text('suveiHumanAuthorizationOwnerEmail', {
                inputType: 'email',
                label: 'Human Owner 邮箱',
                stacked: true,
                save: { trim: true },
            }),
            text('suveiHumanAuthorizationExpectedOwnerUserId', {
                label: 'Expected Owner User ID',
                placeholder: 'Core User UUID',
                stacked: true,
                save: { trim: true },
            }),
            text('suveiHumanAuthorizationExpectedOrganizationId', {
                label: 'Expected Organization ID',
                placeholder: 'Core Organization UUID',
                stacked: true,
                hint: '批准只对 exact pending target 生效；Owner / Organization 任一不匹配都会 fail closed。',
                save: { trim: true },
            }),
        ],
    }),
    card('networkNotes', {
        cardKey: 'network-notes',
        title: '网络笔记',
        description: '网络笔记的存储路径列表，可添加多个位置。',
        fields: [
            custom('networkNotesPathsContainer', buildNetworkNotesContainer),
            button('addNetworkPathBtn', {
                label: '添加路径',
                className: 'sidebar-button small-button vcp-settings-card-add-row',
                rowStyle: 6,
            }),
        ],
    }),
], {
    // 网络笔记路径是动态子行的复合键：逐行 trim、过滤空行。
    collect(scope) {
        const container = scope.doc?.getElementById('networkNotesPathsContainer');
        const paths = container
            ? Array.from(container.querySelectorAll('input[name="networkNotesPath"]'))
                .map(input => input.value.trim())
                .filter(path => path)
            : [];
        return { networkNotesPaths: paths };
    },
});
