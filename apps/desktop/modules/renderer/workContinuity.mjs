// Keep the parent outcome, any browser transport receipt and independent
// delegate archives distinct. Both desktop and the PWA render plain text.
export function continuityLines(job, current = true) {
    const info = job.continuity;
    if (!info) return [];
    const lines = [];
    const receipts = info.observations || [];
    if (receipts.some(r => r.kind === 'page_read' && r.recovered))
        lines.push('已找回原页面读取结果，没有重新操作浏览器。');
    if (receipts.some(r => r.kind === 'page_read' && !r.recovered))
        lines.push('未找回原页面内容，请核对原页面和请求。');
    const actions = receipts.filter(r => r.kind === 'browser_action');
    if (actions.length) {
        const status = actions.some(r => r.receipt === 'error') ? '浏览器报告执行错误' :
            actions.every(r => r.receipt === 'returned') ? '已收到浏览器回执' : '浏览器回执不完整';
        lines.push(status + '。实际业务结果仍需核对，请勿重复提交。');
    }
    const d = info.delegation;
    if (d) {
        if (d.waiting) lines.push(d.parentInterrupted ? '主请求已中断，仍在跟踪委托任务。' : '委托任务仍在执行。');
        if (d.verified) lines.push(`已核验 ${d.verified}/${d.total} 份委托报告。` +
            (d.parentInterrupted ? '主请求状态保持不变。' : ''));
        if (d.unverified) lines.push('部分委托报告暂时无法核验，请勿重复委托。');
        for (const task of job.nativeTasks || []) {
            if (task.archive === 'verified' && task.state === 'completed' && task.summary)
                lines.push(task.highlight ? `${task.agentBaseName} · 原 Agent 选摘　${task.highlight}` :
                    `${task.agentBaseName} · 报告摘录　${task.summary}`);
        }
    }
    if (lines.length && !current) lines.unshift('上次核对记录，联网后请刷新。');
    return lines;
}
