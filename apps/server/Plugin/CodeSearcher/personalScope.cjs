'use strict';

const path = require('node:path');
const execution = require('../../modules/requestExecutionContext');
const { denied } = require('../../core/nativeCapabilityGrants');
const { snapshot } = require('../../modules/commitments/nativeWork');
const { findExecutable, ownerPath } = require('./CodeSearcher');

function project() {
    const root = execution.ownerProject();
    if (!root) throw denied();
    return root;
}

module.exports = {
    ownerProjectOnly: true,
    personalResource: 'workspace',
    matches: p => p.name === 'ServerCodeSearcher' && p.basePath === __dirname &&
        p.pluginSource === 'core' && !p.isDistributed && !p.requiresAdmin && p.agentCallable !== false &&
        p.pluginType === 'synchronous' && p.communication?.protocol === 'stdio' &&
        p.entryPoint?.command === 'node CodeSearcher.js',
    describeScope(policy, declared) {
        if (!policy.project || policy.project !== execution.ownerProject()) return null;
        try { findExecutable(); } catch { return null; }
        // Do not advertise the unscoped server search or its host path examples.
        return declared.filter(c => c.commandIdentifier === 'SearchCode').map(c => ({
            ...c, example:undefined, shortDescription: '只搜索本人独立工程中的源码。',
            description: '在本人独立工程搜索源码。query 为关键词或 Rust 正则，普通文本用 is_regex=false。' +
                'search_path 可省略，或填工程相对目录/文件。include 可填 *.js 等通配符。' +
                '支持 case_sensitive、whole_word、context_lines、max_results。'
        }));
    },
    assertCoreAuthority(args) {
        const space = project();
        try {
            if (args.command && args.command !== 'SearchCode') throw denied();
            ownerPath(space, args.search_path);
            findExecutable();
        } catch { throw denied(); }
        return { access: 'read', space };
    },
    environment() {
        const root = project();
        let state;
        try { state = snapshot(root); } catch { throw denied(); }
        const { version, directories } = state;
        return { LANG: 'C.UTF-8', PATH: process.env.PATH,
            VCP_CODE_SEARCH_SNAPSHOT: JSON.stringify({ root, version, directories }) };
    }
};
