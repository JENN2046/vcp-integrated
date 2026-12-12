'use strict';

// Read the last published channel state. Opening the tray must not request a
// ticket, reconnect, or show a server address or an authentication error.
const labels = {
    connecting: '连接中', reconnecting: '重连中', disabled: '已关闭',
    stopped: '已断开', draining: '正在停止', pending_apply: '等待应用设置',
    unconfigured: '未配置', error: '连接异常'
};

function connectionMenuItems(status) {
    function row(label, channel) {
        const state = channel?.connected ? '已连接' : labels[channel?.state] || '尚未连接';
        return { label: label + ' · ' + state, enabled: false };
    }
    return [
        row('通知', status?.notification),
        row('分布式服务', status?.distributed),
        { type: 'separator' }
    ];
}

module.exports = { connectionMenuItems };
