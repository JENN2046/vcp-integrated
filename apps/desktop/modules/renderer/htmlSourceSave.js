// App-owned control; the iframe cannot call this or choose a destination.
// Save the source, not a screenshot or a claim that generated download data exists.
const hostSaveButtons = new WeakSet();
export function isHtmlSourceSaveButton(button) { return hostSaveButtons.has(button); }
export function createHtmlSourceSaveButton(ownerDocument, source, { fragment = false } = {}) {
    const button = ownerDocument.createElement('button');
    hostSaveButtons.add(button);
    button.type = 'button';
    button.className = 'vcp-code-copy-button';
    const label = fragment ? '保存预览片段' : '保存 HTML 源码';
    button.textContent = label;
    button.title = (fragment ? '保存当前预览的 HTML 片段（非原始完整文档）' : '保存此代码块的 HTML 源码') + '；不包含页面运行时生成的数据，打开前请检查代码。';
    button.setAttribute('aria-live', 'polite');
    button.addEventListener('click', async event => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        // Synthetic clicks from renderer scripts must not open a save dialog.
        if (!event.isTrusted || !button.isConnected || button.disabled) return;
        const api = ownerDocument.defaultView?.chatAPI;
        button.disabled = true;
        try {
            if (typeof api?.saveHtmlSource !== 'function') {
                button.textContent = '当前客户端不支持保存';
                return;
            }
            const receipt = await api.saveHtmlSource(source);
            if (!button.isConnected) return;
            if (receipt?.status === 'saved') button.textContent = '已保存';
            else if (receipt?.status === 'canceled') button.textContent = '已取消，重新保存';
            else {
                button.textContent = '保存失败，点此重试';
                button.title = receipt?.error || '未收到保存完成回执';
            }
        } catch {
            if (button.isConnected) {
                button.textContent = '保存状态未确认';
                button.title = '未收到保存完成回执，请确认目标文件后再试。';
            }
        } finally { button.disabled = false; }
    });
    return button;
}
