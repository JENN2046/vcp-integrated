// Both text and rich presentation consume the same message-bound sticker
// resource. Neither can turn a model URL into an authenticated asset request.
export const nativeStickerUnavailable = '表情包暂不可用';
export function nativeStickerFallback(text) {
    return String(text ?? '')
        .replace(/<img\b(?:[^>"']|"[^"]*"|'[^']*')*(?:>|$)/gi, nativeStickerUnavailable)
        .replace(/\/pw=[^/\s"'<>]*/gi, '/pw=[已隐藏]');
}
export function nativeStickerUrl(base, index) {
    if (!Number.isInteger(index) || index < 0 || index >= 24 ||
        typeof base !== 'string' || !/^\/mobile\/api\/core\/[^/?#]+\/[^/?#]+\/stickers\/[^/?#]+$/.test(base)) return '';
    return base + '/' + index;
}
