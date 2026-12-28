'use strict';

// Upgrade the managed, shared default at the same point in a release switch
// on a Git host and a packaged host, before either reader caches the files.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const state = require('./nativePluginState');
const { DEFAULT_CONFIG, mergeConfig } = require('./dynamicToolSemantics');

const legacyGuide = 'ed6798d46cd188c50d12153d1766f290fb44f2977a18e50ebb9f693a70c53669';
const guideName = 'CoreAvailableTools.txt';

async function replace(file, before, after) {
    const tmp = file + '.' + randomUUID() + '.tmp';
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe tool guide destination');
    try {
        await fs.writeFile(tmp, after, { flag:'wx', mode:stat.mode & 0o777, flush:true });
        if (await fs.readFile(file,'utf8') !== before) throw Error('Tool guide changed during upgrade');
        await fs.rename(tmp, file);
    } finally {
        await fs.rm(tmp, { force:true });
    }
}

async function upgradeToolGuide(server, tvs) {
    if (!state.configured() || process.env.VarToolList !== guideName) return 'unmanaged';
    const guide = path.join(tvs, guideName);
    const previous = await fs.readFile(guide,'utf8').catch(e => {
        if (e.code === 'ENOENT') return '';
        throw e;
    });
    if (createHash('sha256').update(previous.replaceAll('\r\n','\n')).digest('hex') !== legacyGuide)
        return 'preserved';

    const configFile = path.join(server,'ToolConfigs/dynamic_tool_bridge.config.json');
    const original = await fs.readFile(configFile,'utf8');
    const config = JSON.parse(original);
    const effective = mergeConfig(DEFAULT_CONFIG, config);
    if (!effective.enabled || effective.manualOverrides.excludedOriginKeys.includes('local:ToolQuery'))
        return 'disabled';
    const query = await state.read('ToolQuery');
    const folder = path.join(server,'Plugin/ToolQuery');
    const manifest = JSON.parse(await fs.readFile(path.join(folder,'plugin-manifest.json.block'),'utf8'));
    const record = {name:'ToolQuery',folderName:'ToolQuery',source:'core',manifest};
    if (query && (!query.enabled || state.apply(record,query).staleState))
        return 'preserved-plugin';
    if (manifest.name !== 'ToolQuery' || manifest.entryPoint?.script !== 'index.js')
        throw Error('Incomplete ToolQuery');
    await fs.access(path.join(folder,'index.js'));
    const next = await fs.readFile(path.resolve(server,'../../deploy/duannao2',guideName),'utf8');
    if (!next.includes('{{VCPDynamicTools}}') || !next.includes('{{VCPToolCallFormat}}') ||
        !next.includes('targetCommand') || next.includes('{{VCPAllTools}}'))
        throw Error('Incomplete brief tool guide');

    // Publish the guide last. An interrupted preparation still serves full
    // help and can resume using the existing native state on the next start.
    if (!query) await state.write('ToolQuery', state.updateSettings(record,{enabled:true,configText:''}));
    if (effective.maxExpandedPlugins === 4) {
        config.maxExpandedPlugins = 0;
        await replace(configFile, original, JSON.stringify(config,null,2) + '\n');
    }
    await replace(guide, previous, next);
    return 'upgraded';
}

module.exports = upgradeToolGuide;
