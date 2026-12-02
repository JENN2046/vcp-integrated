export const nativeAssistantReply = /^reply_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function renderNativeAssistantReportLinks(content, messageId, openReport) {
    if (!nativeAssistantReply.test(messageId || '') || !content.textContent.includes('{{VCP_ASYNC_RESULT::AgentAssistant::')) return;
    const document = content.ownerDocument;
    const marker = /\{\{VCP_ASYNC_RESULT::AgentAssistant::(aa-delegation-\d+-[a-f0-9]{8})\}\}/g;
    const walker = document.createTreeWalker(content, document.defaultView.NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.parentElement?.closest('pre, button, a, script, style, .tool-result-block, .native-rich-tool')) nodes.push(node);
    }
    for (const node of nodes) {
        const matches = [...node.data.matchAll(marker)];
        if (!matches.length) continue;
        const fragment = document.createDocumentFragment();
        let start = 0;
        for (const match of matches) {
            fragment.append(node.data.slice(start, match.index));
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.vcpSystemControl = 'true';
            button.className = 'native-sync-aa-report-link';
            button.textContent = '打开 AA 原生报告';
            button.addEventListener('click', () => {
                if (openReport) openReport(match[1]);
                else button.dispatchEvent(new document.defaultView.CustomEvent('native-sync:open-aa-report', {
                    bubbles: true, detail: {messageId, taskId: match[1]},
                }));
            });
            fragment.append(button);
            start = match.index + match[0].length;
        }
        fragment.append(node.data.slice(start));
        node.replaceWith(fragment);
    }
}
