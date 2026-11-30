'use strict';

// Keep key representations that legacy native servers already accept. Encode
// only when URL parsing would change the path or treat key text as query/hash.
// New servers accept both this legacy form and one percent-decoding pass.
function encodeNativeWebSocketKey(key) {
    const value = String(key);
    const pathname = '/VCP_Key=' + value;
    const parsed = new URL('ws://native.invalid' + pathname);
    return parsed.pathname === pathname && !parsed.search && !parsed.hash
        ? value : encodeURIComponent(value);
}

module.exports = { encodeNativeWebSocketKey };
