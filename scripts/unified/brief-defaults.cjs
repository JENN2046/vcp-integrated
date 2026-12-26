'use strict';
// Called on an unpublished staging tree. No edits to an installed profile.
const fs = require('node:fs');
const path = require('node:path');
function prepare(server) {
    const file = path.join(server, 'ToolConfigs/dynamic_tool_bridge.config.json');
    const guide = fs.readFileSync(path.join(server, 'TVStxt/CoreAvailableTools.txt'), 'utf8');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!guide.includes('{{VCPDynamicTools}}') || !guide.includes('{{VCPToolCallFormat}}') ||
        guide.includes('{{VCPAllTools}}') || !config.enabled || !fs.existsSync(path.join(server, 'Plugin/ToolQuery/index.js'))) {
        throw Error('INCOMPLETE_TOOL_GUIDE');
    }
    fs.writeFileSync(file, JSON.stringify({...config, maxExpandedPlugins: 0}, null, 2) + '\n');
}
if (require.main === module) prepare(process.argv[2]);
module.exports = prepare;
