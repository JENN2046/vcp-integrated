// Registered by the existing NativeSync app feature in the main document.
export function createAttachmentInteraction(win) {
    const api = win.chatAPI;
    if (typeof api?.checkOpenedAttachment !== 'function') return;
    const selection = () => win.VCPStateChannels?.get('conversation.current')?.get();
    return function handle({ reason, wrapper, messageId, attachment, sticker, refresh }) {
        const scope = selection();
        const data = attachment._fileManagerData || attachment;
        const hash = attachment.blobHash || data.blobHash || attachment.hash || data.hash;
        if (!wrapper.isConnected || !scope?.topicId || !messageId || !/^[a-f0-9]{64}$/.test(hash)) return;
        const current = () => {
            const next = selection();
            return wrapper.isConnected && next?.topicId === scope.topicId &&
                next.itemId === scope.itemId && next.itemType === scope.itemType;
        };
        return check();

        async function check() {
            try {
                const result = await api.checkOpenedAttachment({
                    itemType: scope.itemType, itemId: scope.itemId, topicId: scope.topicId,
                    messageId, hash, ...(sticker ? {sticker} : {name:attachment.name ?? data.name})
                });
                if (!current()) return true;
                if (result?.handled === false) return false;
                if (!result?.success || !result.src?.startsWith('file:')) throw Error('MEDIA_UNAVAILABLE');
                if (result.repaired || result.src !== attachment.src) refresh?.(result.src);
                return false;
            } catch {
                if (reason === 'open' && current())
                    win.uiHelperFunctions?.showToastNotification?.('暂时无法核对或恢复附件，请检查 Core 连接后重试。', 'info');
                return true;
            }
        }
    };
}
