const express = require('express');
const fs = require('fs').promises;
const path = require('path');
const { readPluginDashboardCards } = require('./lib/dashboardCards');
const { assertSafePath } = require('../../modules/safeFilePath');
const { discoverLegacyManifestRecordsFromRoot } = require('../../modules/pluginRootResolver');
const { localScope } = require('../../modules/fileOperationReceipt');
const nativePluginState = require('../../modules/nativePluginState');
const localRoot = path.join(__dirname, '..', '..', 'Plugin');

const manifestFileName = 'plugin-manifest.json';
const blockedManifestExtension = '.block';
const maxReadmeSizeBytes = 2 * 1024 * 1024;

async function findPluginReadmePath(pluginPath) {
    try {
        const entries = await fs.readdir(pluginPath, { withFileTypes: true });
        const readmeEntry = entries.find(entry =>
            entry.isFile() && entry.name.toLowerCase() === 'readme.md'
        );
        return readmeEntry ? path.join(pluginPath, readmeEntry.name) : null;
    } catch (error) {
        if (error.code !== 'ENOENT') {
            console.warn(`[AdminPanelRoutes] Error checking README in ${pluginPath}:`, error);
        }
        return null;
    }
}

module.exports = function(options) {
    const router = express.Router();
    const { pluginManager, DEBUG_MODE } = options;
    const PREPROCESSOR_ORDER_FILE = path.join(__dirname, '..', '..', 'preprocessor_order.json');

    const managedRecords = () => discoverLegacyManifestRecordsFromRoot({ rootPath: localRoot, source: 'core' });
    let pendingMutation = Promise.resolve();

    async function reloadManagedPlugins() {
        const outcome = await pluginManager.loadPlugins();
        if (!outcome?.ok) {
            throw Object.assign(new Error('Native plugin reload failed.'), {
                code: 'NATIVE_PLUGIN_RELOAD_FAILED',
                failures: outcome?.failures || []
            });
        }
    }

    function manage(update, isConfig = false) {
        return (req, res, next) => {
            if (!nativePluginState.configured()) return next();
            const mutation = pendingMutation.then(async () => {
                const { pluginName } = req.params;
                const { records } = await managedRecords();
                const matches = records.filter(record => record.name === pluginName);
                if (matches.length !== 1) {
                    return res.status(matches.length ? 409 : 404).json({ error: 'Plugin is missing or ambiguous.' });
                }
                const record = matches[0];
                if (record.staleState) return res.status(409).json({ error: '插件发行契约已变化，请先核对原配置。' });
                const old = record.managedState || null;
                const patch = update(req.body || {}, req.params, record, old || {});
                if (!patch) {
                    // Bind only an explicit pre-write refusal to the submitted intent.
                    const revision = req.body?.configRevision;
                    const refusal = isConfig && typeof revision === 'string' && /^[a-f0-9-]{36}$/i.test(revision)
                        ? { code: 'PLUGIN_CONFIG_NOT_ACCEPTED', configRevision: revision } : {};
                    return res.status(400).json({ error: 'Invalid plugin settings.', ...refusal });
                }
                if (patch.enabled === true && !record.enabled) {
                    const { missing } = await nativePluginState.dependencyStatus(record.pluginPath);
                    if (missing.length) return res.status(409).json({
                        error: '插件缺少运行依赖，请先安装已审定的依赖包。',
                        missing
                    });
                }
                await nativePluginState.write(record.folderName, nativePluginState.updateSettings(record, patch));
                try {
                    if (record.enabled || patch.enabled === true) await reloadManagedPlugins();
                    if (patch.enabled !== undefined) {
                        const active = pluginManager.plugins.get(pluginName);
                        const samePlugin = active?.basePath === record.pluginPath && !active.isDistributed;
                        if (samePlugin !== patch.enabled) throw new Error('Plugin reload did not reach the requested state.');
                    }
                } catch (error) {
                    try {
                        await nativePluginState.write(record.folderName, old);
                        await reloadManagedPlugins();
                    } catch (restoreError) {
                        throw Object.assign(new Error('Failed to restore the previous plugin runtime.'), {
                            code: 'NATIVE_PLUGIN_RESTORE_FAILED',
                            failures: restoreError.failures || []
                        });
                    }
                    throw error;
                }
                return res.json({ message: '插件设置已保存。' });
            });
            pendingMutation = mutation.catch(() => {});
            mutation.catch(error => {
                console.error('[AdminPanelRoutes] Managed plugin update failed:', error.code || error.name);
                res.status(500).json({
                    error: error.code === 'NATIVE_PLUGIN_RESTORE_FAILED'
                        ? '插件设置更新失败，原运行状态未能确认恢复，请检查服务端日志。'
                        : '无法应用插件设置，请检查服务端日志。',
                    ...(error.code?.startsWith('NATIVE_PLUGIN_') && { code: error.code, failures: error.failures })
                });
            });
        };
    }

    // Read the settled state, including any restoration, without repeating the mutation.
    router.get('/plugins/:pluginName/config-status', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!nativePluginState.configured()) return res.status(404).end();
        try {
            await pendingMutation;
            const matches = (await managedRecords()).records.filter(r => r.name === req.params.pluginName);
            if (matches.length !== 1 || matches[0].staleState) return res.status(409).end();
            const record = matches[0];
            const active = pluginManager.plugins?.get(record.name);
            const local = active && !active.isDistributed && active.basePath === record.pluginPath;
            const savedRevision = record.managedState?.configRevision ?? null;
            const loadedRevision = local ? pluginManager.loadedConfigRevision?.(active) ?? null : null;
            const saved = localScope({ ...record.manifest, basePath: record.pluginPath }, () =>
                nativePluginState.parseConfig(record.managedState?.configText ?? '', record.manifest));
            const current = saved && local && pluginManager._getPluginConfig
                ? localScope(active, () => pluginManager._getPluginConfig(active)) : undefined;
            const scope = saved && require('@vcp/core-rules/file-operations').compareFileScopes(saved, current);
            res.json({ savedRevision, loadedRevision, scope });
        } catch {
            res.status(503).end();
        }
    });

    router.post('/plugins/:pluginName/toggle', manage(body =>
        typeof body.enable === 'boolean' ? { enabled: body.enable } : null));
    router.post('/plugins/:pluginName/config', manage((body, _params, record) => {
        if (typeof body.content !== 'string' || !nativePluginState.validConfig(body.content, record.manifest)) return null;
        const scope = localScope({ ...record.manifest, basePath: record.pluginPath },
            () => nativePluginState.parseConfig(body.content, record.manifest));
        if (scope?.state === 'invalid') return null;
        // Removing the directory key in a managed save is an explicit revocation.
        const content = scope?.state === 'unconfigured' ? body.content + '\nALLOWED_DIRECTORIES=' : body.content;
        const configRevision = body.configRevision ?? require('node:crypto').randomUUID();
        if (typeof configRevision !== 'string' ||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(configRevision)) return null;
        return { configText: content, configRevision };
    }, true));
    router.post('/plugins/:pluginName/description', manage(body =>
        typeof body.description === 'string' ? { description: body.description } : null));
    router.post([
        '/plugins/:pluginName/commands/:commandIdentifier/description',
        '/plugins/:pluginName/commands/:commandIdentifier/metadata'
    ], manage((body, { commandIdentifier }, record, old) => {
        const present = record.manifest.capabilities?.invocationCommands?.some(command =>
            (command.commandIdentifier || command.command) === commandIdentifier);
        const patch = {};
        if (Object.hasOwn(body, 'description') && typeof body.description === 'string') patch.description = body.description;
        if (Object.hasOwn(body, 'example') && (typeof body.example === 'string' || body.example === null)) patch.example = body.example;
        if (!present || !Object.keys(patch).length || Object.keys(body).length !== Object.keys(patch).length) return null;
        const commands = old.commands || {};
        const previous = Object.hasOwn(commands, commandIdentifier) ? commands[commandIdentifier] : null;
        return { commands: { ...commands, [commandIdentifier]: { ...previous, ...patch } } };
    }));

    // GET plugin list
    router.get('/plugins', async (req, res) => {
        try {
            // A disconnected writer may still be saving or restoring the old state.
            // Only reopened editors need this barrier. Keep navigation independent.
            if (req.query.settled === '1') {
                res.set('Cache-Control', 'no-store');
                await pendingMutation;
            }
            const pluginDataMap = new Map();
            const PLUGIN_DIR = path.join(__dirname, '..', '..', 'Plugin');

            const loadedPlugins = Array.from(pluginManager.plugins.values());
            const managed = nativePluginState.configured() ? (await managedRecords()).records : [];
            const byPath = new Map(managed.map(record => [record.pluginPath, record]));
            for (const p of loadedPlugins) {
                let configEnvContent = null;
                if (!p.isDistributed && p.basePath) {
                    try {
                        const pluginConfigPath = path.join(p.basePath, 'config.env');
                        configEnvContent = byPath.get(p.basePath)?.managedState?.configText
                            ?? await fs.readFile(pluginConfigPath, 'utf-8');
                    } catch (envError) {
                        if (envError.code !== 'ENOENT') {
                            console.warn(`[AdminPanelRoutes] Error reading config.env for ${p.name}:`, envError);
                        }
                    }
                }
                const readmePath = !p.isDistributed && p.basePath
                    ? await findPluginReadmePath(p.basePath)
                    : null;
                pluginDataMap.set(p.name, {
                    name: p.name,
                    manifest: p,
                    availability: pluginManager.toolAvailability?.(p),
                    dashboardCards: readPluginDashboardCards(p.name, p),
                    enabled: true,
                    ...(byPath.has(p.basePath) && {
                        dependencyStatus: await nativePluginState.dependencyStatus(p.basePath)
                    }),
                    configEnvContent: configEnvContent,
                    hasReadme: Boolean(readmePath),
                    isDistributed: p.isDistributed || false,
                    serverId: p.serverId || null
                });
            }

            if (nativePluginState.configured()) {
                for (const record of managed) {
                    if (pluginDataMap.has(record.name)) continue;
                    const configEnvContent = record.managedState?.configText ??
                        await fs.readFile(path.join(record.pluginPath, 'config.env'), 'utf8').catch(error => {
                            if (error.code === 'ENOENT') return null;
                            throw error;
                        });
                    const manifest = { ...record.manifest, basePath: record.pluginPath };
                    pluginDataMap.set(record.name, {
                        name: record.name,
                        manifest,
                        dashboardCards: readPluginDashboardCards(record.name, manifest),
                        enabled: false,
                        dependencyStatus: await nativePluginState.dependencyStatus(record.pluginPath),
                        staleState: record.staleState === true,
                        configEnvContent,
                        hasReadme: Boolean(await findPluginReadmePath(record.pluginPath)),
                        isDistributed: false,
                        serverId: null
                    });
                }
                return res.json(Array.from(pluginDataMap.values()));
            }

            const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
            for (const folder of pluginFolders) {
                if (folder.isDirectory()) {
                    const pluginPath = path.join(PLUGIN_DIR, folder.name);
                    const manifestPath = path.join(pluginPath, manifestFileName);
                    const blockedManifestPath = manifestPath + blockedManifestExtension;

                    try {
                        const manifestContent = await fs.readFile(blockedManifestPath, 'utf-8');
                        const manifest = JSON.parse(manifestContent);

                        if (!pluginDataMap.has(manifest.name)) {
                            let configEnvContent = null;
                            try {
                                const pluginConfigPath = path.join(pluginPath, 'config.env');
                                configEnvContent = await fs.readFile(pluginConfigPath, 'utf-8');
                            } catch (envError) {
                                if (envError.code !== 'ENOENT') {
                                    console.warn(`[AdminPanelRoutes] Error reading config.env for disabled plugin ${manifest.name}:`, envError);
                                }
                            }
                            manifest.basePath = pluginPath;
                            const readmePath = await findPluginReadmePath(pluginPath);
                            pluginDataMap.set(manifest.name, {
                                name: manifest.name,
                                manifest: manifest,
                                dashboardCards: readPluginDashboardCards(manifest.name, manifest),
                                enabled: false,
                                configEnvContent: configEnvContent,
                                hasReadme: Boolean(readmePath),
                                isDistributed: false,
                                serverId: null
                            });
                        }
                    } catch (error) {
                        if (error.code !== 'ENOENT') {
                            console.warn(`[AdminPanelRoutes] Error processing potential disabled plugin in ${folder.name}:`, error);
                        }
                    }
                }
            }

            const pluginDataList = Array.from(pluginDataMap.values());
            res.json(pluginDataList);
        } catch (error) {
            console.error('[AdminPanelRoutes] Error listing plugins:', error);
            res.status(500).json({ error: 'Failed to list plugins', details: error.message });
        }
    });

    // Read a plugin README (README.md match is case-insensitive)
    router.get('/plugins/:pluginName/readme', async (req, res) => {
        const pluginName = req.params.pluginName;
        const PLUGIN_DIR = path.join(__dirname, '..', '..', 'Plugin');

        try {
            const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
            let targetPluginPath = null;

            for (const folder of pluginFolders) {
                if (!folder.isDirectory()) {
                    continue;
                }

                const pluginPath = path.join(PLUGIN_DIR, folder.name);
                const manifestPaths = [
                    path.join(pluginPath, manifestFileName),
                    path.join(pluginPath, manifestFileName + blockedManifestExtension)
                ];

                for (const manifestPath of manifestPaths) {
                    try {
                        const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
                        if (manifest.name === pluginName) {
                            targetPluginPath = pluginPath;
                            break;
                        }
                    } catch (error) {
                        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
                            console.warn(`[AdminPanelRoutes] Error checking manifest ${manifestPath}:`, error);
                        }
                    }
                }

                if (targetPluginPath) {
                    break;
                }
            }

            if (!targetPluginPath) {
                return res.status(404).json({ error: `Plugin '${pluginName}' not found.` });
            }

            const readmePath = await findPluginReadmePath(targetPluginPath);
            if (!readmePath) {
                return res.status(404).json({ error: `Plugin '${pluginName}' does not provide a README.md file.` });
            }

            const readmeStat = await fs.stat(readmePath);
            if (!readmeStat.isFile() || readmeStat.size > maxReadmeSizeBytes) {
                return res.status(413).json({ error: 'Plugin README is too large to display.' });
            }

            const content = await fs.readFile(readmePath, 'utf-8');
            res.json({
                fileName: path.basename(readmePath),
                content
            });
        } catch (error) {
            console.error(`[AdminPanelRoutes] Error reading README for plugin ${pluginName}:`, error);
            res.status(500).json({ error: `读取插件 ${pluginName} README 时出错`, details: error.message });
        }
    });

    // Toggle plugin status
    router.post('/plugins/:pluginName/toggle', async (req, res) => {
        const pluginName = req.params.pluginName;
        const { enable } = req.body;
        const PLUGIN_DIR = path.join(__dirname, '..', '..', 'Plugin');

        if (typeof enable !== 'boolean') {
            return res.status(400).json({ error: 'Invalid request body. Expected { enable: boolean }.' });
        }

        try {
            const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
            let targetPluginPath = null;
            let foundManifest = null;

            for (const folder of pluginFolders) {
                if (folder.isDirectory()) {
                    const potentialPluginPath = path.join(PLUGIN_DIR, folder.name);
                    const potentialManifestPath = path.join(potentialPluginPath, manifestFileName);
                    const potentialBlockedPath = potentialManifestPath + blockedManifestExtension;
                    let manifestContent = null;

                    try {
                        manifestContent = await fs.readFile(potentialManifestPath, 'utf-8');
                    } catch (err) {
                        if (err.code === 'ENOENT') {
                            try {
                                manifestContent = await fs.readFile(potentialBlockedPath, 'utf-8');
                            } catch (blockedErr) { continue; }
                        } else { continue; }
                    }

                    try {
                        const manifest = JSON.parse(manifestContent);
                        if (manifest.name === pluginName) {
                            targetPluginPath = potentialPluginPath;
                            foundManifest = manifest;
                            break;
                        }
                    } catch (parseErr) { continue; }
                }
            }

            if (!targetPluginPath || !foundManifest) {
                return res.status(404).json({ error: `Plugin '${pluginName}' not found.` });
            }

            const manifestPathToUse = path.join(targetPluginPath, manifestFileName);
            const blockedManifestPathToUse = manifestPathToUse + blockedManifestExtension;

            await assertSafePath(PLUGIN_DIR, manifestPathToUse);
            await assertSafePath(PLUGIN_DIR, blockedManifestPathToUse);
            if (enable) {
                try {
                    await fs.rename(blockedManifestPathToUse, manifestPathToUse);
                    await pluginManager.loadPlugins();
                    res.json({ message: `插件 ${pluginName} 已启用。` });
                } catch (error) {
                    if (error.code === 'ENOENT') {
                        try {
                            await fs.access(manifestPathToUse);
                            res.json({ message: `插件 ${pluginName} 已经是启用状态。` });
                        } catch (accessError) {
                            res.status(500).json({ error: `无法启用插件 ${pluginName}。找不到 manifest 文件。`, details: accessError.message });
                        }
                    } else {
                        console.error(`[AdminPanelRoutes] Error enabling plugin ${pluginName}:`, error);
                        res.status(500).json({ error: `启用插件 ${pluginName} 时出错`, details: error.message });
                    }
                }
            } else {
                try {
                    await fs.rename(manifestPathToUse, blockedManifestPathToUse);
                    await pluginManager.loadPlugins();
                    res.json({ message: `插件 ${pluginName} 已禁用。` });
                } catch (error) {
                    if (error.code === 'ENOENT') {
                        try {
                            await fs.access(blockedManifestPathToUse);
                            res.json({ message: `插件 ${pluginName} 已经是禁用状态。` });
                        } catch (accessError) {
                            res.status(500).json({ error: `无法禁用插件 ${pluginName}。找不到 manifest 文件。`, details: accessError.message });
                        }
                    } else {
                        console.error(`[AdminPanelRoutes] Error disabling plugin ${pluginName}:`, error);
                        res.status(500).json({ error: `禁用插件 ${pluginName} 时出错`, details: error.message });
                    }
                }
            }
        } catch (error) {
            console.error(`[AdminPanelRoutes] Error toggling plugin ${pluginName}:`, error);
            res.status(500).json({ error: `处理插件 ${pluginName} 状态切换时出错`, details: error.message });
        }
    });

    // Update plugin description
    router.post('/plugins/:pluginName/description', async (req, res) => {
        const pluginName = req.params.pluginName;
        const { description } = req.body;
        const PLUGIN_DIR = path.join(__dirname, '..', '..', 'Plugin');

        if (typeof description !== 'string') {
            return res.status(400).json({ error: 'Invalid request body. Expected { description: string }.' });
        }

        try {
            const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
            let targetManifestPath = null;
            let manifest = null;

            for (const folder of pluginFolders) {
                if (folder.isDirectory()) {
                    const potentialPluginPath = path.join(PLUGIN_DIR, folder.name);
                    const potentialManifestPath = path.join(potentialPluginPath, manifestFileName);
                    const potentialBlockedPath = potentialManifestPath + blockedManifestExtension;
                    let currentPath = null;
                    let manifestContent = null;

                    try {
                        manifestContent = await fs.readFile(potentialManifestPath, 'utf-8');
                        currentPath = potentialManifestPath;
                    } catch (err) {
                        if (err.code === 'ENOENT') {
                            try {
                                manifestContent = await fs.readFile(potentialBlockedPath, 'utf-8');
                                currentPath = potentialBlockedPath;
                            } catch (blockedErr) { continue; }
                        } else { continue; }
                    }

                    try {
                        const parsedManifest = JSON.parse(manifestContent);
                        if (parsedManifest.name === pluginName) {
                            targetManifestPath = currentPath;
                            manifest = parsedManifest;
                            break;
                        }
                    } catch (parseErr) { continue; }
                }
            }

            if (!targetManifestPath || !manifest) {
                return res.status(404).json({ error: `Plugin '${pluginName}' or its manifest file not found.` });
            }

            manifest.description = description;
            await assertSafePath(PLUGIN_DIR, targetManifestPath);
            await fs.writeFile(targetManifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
            const refreshResult = await pluginManager.refreshPluginManifestMetadata(targetManifestPath);
            res.json({
                message: refreshResult.refreshed
                    ? `插件 ${pluginName} 的描述已更新并刷新到内存。`
                    : `插件 ${pluginName} 的描述已保存。`
            });
        } catch (error) {
            console.error(`[AdminPanelRoutes] Error updating description for plugin ${pluginName}:`, error);
            res.status(500).json({ error: `更新插件 ${pluginName} 描述时出错`, details: error.message });
        }
    });

    // Save plugin config
    router.post('/plugins/:pluginName/config', async (req, res) => {
        const pluginName = req.params.pluginName;
        const { content } = req.body;
        const PLUGIN_DIR = path.join(__dirname, '..', '..', 'Plugin');

        if (typeof content !== 'string') {
            return res.status(400).json({ error: 'Invalid content format. String expected.' });
        }

        try {
            const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
            let targetPluginPath = null;

            for (const folder of pluginFolders) {
                if (folder.isDirectory()) {
                    const potentialPluginPath = path.join(PLUGIN_DIR, folder.name);
                    const manifestPath = path.join(potentialPluginPath, manifestFileName);
                    const blockedManifestPath = manifestPath + blockedManifestExtension;
                    let manifestContent = null;
                    try {
                        manifestContent = await fs.readFile(manifestPath, 'utf-8');
                    } catch (err) {
                        if (err.code === 'ENOENT') {
                            try { manifestContent = await fs.readFile(blockedManifestPath, 'utf-8'); }
                            catch (blockedErr) { continue; }
                        } else { continue; }
                    }
                    try {
                        const manifest = JSON.parse(manifestContent);
                        if (manifest.name === pluginName) {
                            targetPluginPath = potentialPluginPath;
                            break;
                        }
                    } catch (parseErr) { continue; }
                }
            }

            if (!targetPluginPath) {
                return res.status(404).json({ error: `Plugin folder for '${pluginName}' not found.` });
            }

            const configPath = path.join(targetPluginPath, 'config.env');
            await assertSafePath(PLUGIN_DIR, configPath);
            await fs.writeFile(configPath, content, 'utf-8');
            await pluginManager.loadPlugins();
            res.json({ message: `插件 ${pluginName} 的配置已保存并已重新加载。` });
        } catch (error) {
            console.error(`[AdminPanelRoutes] Error writing config.env for plugin ${pluginName}:`, error);
            res.status(500).json({ error: `保存插件 ${pluginName} 配置时出错`, details: error.message });
        }
    });

    // Omitted fields remain unchanged, including for legacy description requests.
    router.post([
        '/plugins/:pluginName/commands/:commandIdentifier/description',
        '/plugins/:pluginName/commands/:commandIdentifier/metadata'
    ], async (req, res) => {
        const { pluginName, commandIdentifier } = req.params;
        const body = req.body || {};
        const hasDescription = Object.prototype.hasOwnProperty.call(body, 'description');
        const hasExample = Object.prototype.hasOwnProperty.call(body, 'example');
        const { description, example } = body;
        const PLUGIN_DIR = path.join(__dirname, '..', '..', 'Plugin');

        if ((!hasDescription && !hasExample) ||
            (hasDescription && typeof description !== 'string') ||
            (hasExample && example !== null && typeof example !== 'string') ||
            (req.path.endsWith('/description') && !hasDescription)) {
            return res.status(400).json({ error: 'Expected description: string and/or example: string | null (null removes the example).' });
        }

        try {
            const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
            let targetManifestPath = null;
            let manifest = null;
            let pluginFound = false;

            for (const folder of pluginFolders) {
                if (folder.isDirectory()) {
                    const potentialPluginPath = path.join(PLUGIN_DIR, folder.name);
                    const potentialManifestPath = path.join(potentialPluginPath, manifestFileName);
                    const potentialBlockedPath = potentialManifestPath + blockedManifestExtension;
                    let currentPath = null;
                    let manifestContent = null;

                    try {
                        manifestContent = await fs.readFile(potentialManifestPath, 'utf-8');
                        currentPath = potentialManifestPath;
                    } catch (err) {
                        if (err.code === 'ENOENT') {
                            try {
                                manifestContent = await fs.readFile(potentialBlockedPath, 'utf-8');
                                currentPath = potentialBlockedPath;
                            } catch (blockedErr) { continue; }
                        } else { continue; }
                    }

                    try {
                        const parsedManifest = JSON.parse(manifestContent);
                        if (parsedManifest.name === pluginName) {
                            targetManifestPath = currentPath;
                            manifest = parsedManifest;
                            pluginFound = true;
                            break;
                        }
                    } catch (parseErr) {
                        console.warn(`[AdminPanelRoutes] Error parsing manifest for ${folder.name}: ${parseErr.message}`);
                        continue;
                    }
                }
            }

            if (!pluginFound || !manifest) {
                return res.status(404).json({ error: `Plugin '${pluginName}' or its manifest file not found.` });
            }

            let commandUpdated = false;
            if (manifest.capabilities && manifest.capabilities.invocationCommands && Array.isArray(manifest.capabilities.invocationCommands)) {
                const commandIndex = manifest.capabilities.invocationCommands.findIndex(cmd => cmd.commandIdentifier === commandIdentifier || cmd.command === commandIdentifier);
                if (commandIndex !== -1) {
                    const command = manifest.capabilities.invocationCommands[commandIndex];
                    if (hasDescription) command.description = description;
                    if (hasExample) {
                        if (example === null) delete command.example;
                        else command.example = example;
                    }
                    commandUpdated = true;
                }
            }

            if (!commandUpdated) {
                return res.status(404).json({ error: `Command '${commandIdentifier}' not found in plugin '${pluginName}'.` });
            }

            await assertSafePath(PLUGIN_DIR, targetManifestPath);
            await fs.writeFile(targetManifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
            const refreshResult = await pluginManager.refreshPluginManifestMetadata(targetManifestPath);
            res.json({
                message: refreshResult.refreshed
                    ? `指令 '${commandIdentifier}' 在插件 '${pluginName}' 中的元数据已更新并刷新到内存。`
                    : `指令 '${commandIdentifier}' 在插件 '${pluginName}' 中的元数据已保存。`
            });
        } catch (error) {
            console.error(`[AdminPanelRoutes] Error updating command description for plugin ${pluginName}, command ${commandIdentifier}:`, error);
            res.status(500).json({ error: `更新指令描述时出错`, details: error.message });
        }
    });

    // --- Preprocessor Order Management API ---
    router.get('/preprocessors/order', (req, res) => {
        try {
            const order = pluginManager.getPreprocessorOrder();
            res.json({ status: 'success', order });
        } catch (error) {
            console.error('[AdminAPI] Error getting preprocessor order:', error);
            res.status(500).json({ status: 'error', message: 'Failed to get preprocessor order.' });
        }
    });

    router.post('/preprocessors/order', async (req, res) => {
        const { order } = req.body;
        if (!Array.isArray(order)) {
            return res.status(400).json({ status: 'error', message: 'Invalid request: "order" must be an array.' });
        }

        try {
            await fs.writeFile(PREPROCESSOR_ORDER_FILE, JSON.stringify(order, null, 2), 'utf-8');
            if (DEBUG_MODE) console.log('[AdminAPI] Saved new preprocessor order to file.');

            const newOrder = await pluginManager.hotReloadPluginsAndOrder();
            res.json({ status: 'success', message: 'Order saved and hot-reloaded successfully.', newOrder });
        } catch (error) {
            console.error('[AdminAPI] Error saving or hot-reloading preprocessor order:', error);
            res.status(500).json({ status: 'error', message: 'Failed to save or hot-reload preprocessor order.' });
        }
    });

    return router;
};
