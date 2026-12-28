// Preserve literal Markdown code without weakening HTML sanitization outside code domains.
const { randomUUID } = require('node:crypto');
const { replaceMarkdownCodeDomains } = require('./renderer/markdownCodeDomainScanner.js');

function protectMarkdownCode(source) {
    const prefix = 'VCPCODE' + randomUUID().replace(/-/g, '') + 'TOKEN';
    const regions = [];
    const text = replaceMarkdownCodeDomains(source, (value, { kind }) => {
        const token = prefix + regions.length + 'END';
        regions.push(value);
        return kind === 'fence' ? '\n\n' + token + '\n\n' : token;
    }, { includeUnclosedInline: false });
    return {
        text,
        restore(value) {
            return value.replace(new RegExp(prefix + '(\\d+)END', 'g'), (_, index) => regions[Number(index)]);
        },
    };
}
module.exports = { protectMarkdownCode };
