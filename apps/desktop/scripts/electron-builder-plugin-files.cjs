'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { minimatch } = require('minimatch');

const pluginRoot = 'VCPDistributedServer/Plugin/';
const generatedFiles = [
    pluginRoot + 'CodeSearcher/CodeSearcher-*',
    pluginRoot + 'ProjectForge/bin/*/projectforge_indexer{,.exe}',
];

module.exports = function includeNativePluginFiles({ packager, outDir }) {
    const files = execFileSync('git', ['ls-files', '-z', '--', pluginRoot], {
        cwd: packager.projectDir, encoding: 'utf8',
    }).split('\0').filter(Boolean);
    if (!files.length) throw new Error('No tracked distributed plugin files in the desktop source');
    const sourceFiles = files.filter(file => !/(^|\/)(?:config\.env|\.env)$/.test(file));
    if (sourceFiles.some(file => /[*?{}[\]!]/.test(file))) {
        throw new Error('A tracked distributed plugin path contains Electron file-pattern syntax');
    }

    const existingFiles = require(path.join(packager.projectDir, 'package.json')).build.files;
    const existingPluginPatterns = existingFiles.filter(file => typeof file === 'string' && file.startsWith(pluginRoot));
    const staging = path.join(outDir, '.native-plugin-defaults');
    const blockedDefaults = [];
    const selected = sourceFiles.filter(file => {
        if (!file.endsWith('/plugin-manifest.json') ||
            existingPluginPatterns.some(pattern => minimatch(file, pattern))) return true;
        // A plugin omitted by the previous package has no installed enabled state.
        const blocked = file.slice(pluginRoot.length) + '.block';
        const destination = path.join(staging, blocked);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(path.join(packager.projectDir, file), destination);
        blockedDefaults.push(blocked);
        return false;
    });
    packager.config.files = [
        ...existingFiles.filter(file => typeof file !== 'string' || !file.startsWith(pluginRoot)),
        ...selected,
        ...generatedFiles,
        ...(blockedDefaults.length ? [{ from: staging, to: pluginRoot, filter: blockedDefaults }] : []),
    ];
};
