'use strict';
const limit = 65536;
function write(stream, value) {
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > limit || !stream.writable || stream.writableLength > limit*2) throw Error('BROWSER_FRAME');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(bytes.length);
    stream.write(Buffer.concat([header,bytes]));
}
function read(stream, receive, invalid) {
    let rest = Buffer.alloc(0);
    function next(chunk) {
        try {
            rest = Buffer.concat([rest,chunk]);
            while (rest.length >= 4) {
                const n = rest.readUInt32LE();
                if (!n || n > limit) throw Error('BROWSER_FRAME');
                if (rest.length < 4+n) break;
                const data = JSON.parse(rest.subarray(4,4+n));
                rest = rest.subarray(4+n);
                if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('BROWSER_FRAME');
                receive(data);
            }
        } catch { stream.off('data',next); invalid(); }
    }
    stream.on('data',next);
}
module.exports = {read,write};
