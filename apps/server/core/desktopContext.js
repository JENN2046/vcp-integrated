'use strict';

const { failure } = require('./store');

const workspacePattern = /\{\{VCPChatWorkSpace(?::[^{}\r\n]{1,200})?\}\}/g;
const canvasPlaceholder = '{{VCPChatCanvas}}';
const activeWorkspacePlaceholder = '{{VCPChatWorkSpace}}';
const activeWorkspaceUnavailable = '[VCPChat 当前没有可用的桌面工作区目录]';

class DesktopContext {
    constructor(directory, workspace, toolHost) {
        this.directory = directory;
        this.workspace = workspace;
        this.toolHost = toolHost;
        this.routes = new Map();
    }

    announce(actor, routeHash) {
        if (actor?.kind !== 'desktop') throw failure('CORE_RESOURCE_DESKTOP_REQUIRED', 403);
        this.directory.authorize(actor, this.workspace, 'execute');
        if (typeof routeHash !== 'string' || !/^[a-f0-9]{64}$/.test(routeHash)) throw failure('INVALID_CORE_RESOURCE_ROUTE', 400);
        const prior = this.routes.get(actor.sourceId);
        if (prior?.routeHash !== routeHash || prior.actor.principal !== actor.principal) {
            this.routes.set(actor.sourceId, { actor, routeHash });
        }
    }

    bind(route, name) {
        return this.toolHost?.bindDistributedTool?.(name, route.routeHash, {
            deviceId:route.actor.deviceId, workspace:this.workspace, storageId:this.directory.store?.storageId
        });
    }

    async read(source, request) {
        const route = this.routes.get(source);
        if (!route) throw failure('CORE_RESOURCE_NODE_OFFLINE', 503);
        this.directory.authorize(route.actor, this.workspace, 'execute');
        const sender = this.bind(route, 'internal_core_context');
        if (!sender) throw failure('CORE_RESOURCE_NODE_OFFLINE', 503);
        let result;
        try { result = await sender(request, 15000); }
        catch (error) {
            if (error.message === 'CORE_RESOURCE_UNAVAILABLE') throw failure('CORE_RESOURCE_UNAVAILABLE', 409);
            throw failure('CORE_RESOURCE_NODE_OFFLINE', 503);
        }
        if (this.routes.get(source) !== route) throw failure('CORE_RESOURCE_NODE_OFFLINE', 503);
        this.directory.authorize(route.actor, this.workspace, 'execute');
        if (request.chart) {
            const snapshot = result?.chart;
            const libraries = snapshot?.manifest?.libraries;
            if (snapshot?.manifest?.id !== request.chart.id || !Array.isArray(libraries) ||
                libraries.some(name => !['anime', 'three', 'pixi'].includes(name)) ||
                !['template','style','runtime'].every(key => typeof snapshot[key] === 'string') ||
                Buffer.byteLength(JSON.stringify(snapshot)) > 2 * 1024 * 1024) throw failure('CORE_RESOURCE_UNAVAILABLE', 409);
            return { chart: {
                manifest: { id: request.chart.id, name: String(snapshot.manifest.name || '').slice(0, 120), libraries, dataSources: [] },
                template: snapshot.template, style: snapshot.style, runtime: snapshot.runtime, data: snapshot.data
            } };
        }
        if (!Array.isArray(result?.references) || result.references.length !== request.references.length ||
            !Array.isArray(result.workspaces) || result.workspaces.length !== request.workspaces.length ||
            [...result.references, ...result.workspaces].some(value => typeof value !== 'string') ||
            request.canvases && typeof result.canvas !== 'string' || Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024) {
            throw failure('CORE_RESOURCE_UNAVAILABLE', 409);
        }
        return result;
    }

    async chart(topic, id) {
        if (topic.ownerType !== 'agent') throw failure('CORE_RESOURCE_UNAVAILABLE', 409);
        const binding = this.directory.resourceBinding(topic);
        if (binding.length !== 1) throw failure('CORE_RESOURCE_UNAVAILABLE', 409);
        const [owner] = binding;
        const result = await this.read(topic.originSource, {
            chart: { id, agentId: owner.itemId, nativeTopicId: owner.topicId, topicKey: topic.key }
        });
        return result.chart;
    }

    gameTool(topic, game, agentName, args) {
        const signatures = [args?.maid, args?.valet].filter(value => typeof value === 'string' && value.trim());
        if (!agentName || !signatures.length || signatures.some(value => value.trim().toLowerCase() !== agentName.trim().toLowerCase())) {
            throw failure('CORE_GAME_SEAT_MISMATCH', 403);
        }
        if (args?.matchId !== game.matchId || args?.decisionId !== game.decisionId ||
            !['string','number'].includes(typeof args.revision) || String(args.revision).trim() === '' || Number(args.revision) !== game.revision) {
            throw failure('CORE_GAME_DECISION_MISMATCH', 403);
        }
        return this.gameNode(topic)(args, 30000);
    }

    gameNode(topic) {
        const route = this.routes.get(topic.originSource);
        if (!route) throw failure('CORE_RESOURCE_NODE_OFFLINE', 503);
        this.directory.authorize(route.actor, this.workspace, 'execute');
        const send = this.bind(route, 'GameController');
        if (!send) throw failure('CORE_RESOURCE_NODE_OFFLINE', 503);
        return send;
    }

    async prompt(topic, messages) {
        for (const message of messages) {
            // Expansion of named resources is opted into through the owner's
            // system configuration. Live files arrive separately as references.
            if (message.role !== 'system' || typeof message.content !== 'string') continue;
            const workspaces = [...new Set(message.content.match(workspacePattern) || [])];
            const canvases = message.content.includes(canvasPlaceholder);
            if (!workspaces.length && !canvases) continue;
            const binding = this.directory.resourceBinding(topic);
            if (!binding.length || binding.length > 8) throw failure('CORE_RESOURCE_UNAVAILABLE', 409);
            const topics = topic.ownerType === 'group' ? binding.map(item => ({ ...item, itemType: 'group' })) : binding;
            const named = workspaces.filter(name => name !== activeWorkspacePlaceholder);
            const result = named.length || canvases
                ? await this.read(topic.originSource, { canvases, workspaces: named, references: [], topics })
                : { workspaces: [] };
            const values = new Map(named.map((name, index) => [name, result.workspaces[index]]));
            if (workspaces.includes(activeWorkspacePlaceholder)) {
                // The native global rule describes a workspace only when the
                // enrolled desktop has one available. Named resources, Canvas,
                // live references, and authorization still fail closed.
                try {
                    const active = await this.read(topic.originSource, {
                        canvases: false, workspaces: [activeWorkspacePlaceholder], references: [], topics
                    });
                    values.set(activeWorkspacePlaceholder, active.workspaces[0]);
                } catch (error) {
                    if (!['CORE_RESOURCE_UNAVAILABLE', 'CORE_RESOURCE_NODE_OFFLINE'].includes(error.code)) throw error;
                    values.set(activeWorkspacePlaceholder, error.code === 'CORE_RESOURCE_NODE_OFFLINE'
                        ? '[VCPChat 当前没有可用的桌面工作区目录，来源设备离线或连接已变化]'
                        : activeWorkspaceUnavailable);
                }
            }
            message.content = message.content.replace(/\{\{VCPChat(?:Canvas|WorkSpace(?::[^{}\r\n]{1,200})?)\}\}/g,
                name => name === canvasPlaceholder ? result.canvas : values.get(name));
        }
    }

    async appendReferences(message, parts) {
        const refs = message.desktopReferences || [];
        for (const source of new Set(refs.map(item => item.sourceId))) {
            const selected = refs.filter(item => item.sourceId === source);
            const data = await this.read(source, {
                canvases: false, workspaces: [], references: selected.map(item => item.workspaceRef)
            });
            for (let index = 0; index < selected.length; index++) {
                parts[0].text += '\n\n[实时引用: ' + selected[index].name + ']\n' + data.references[index] + '\n[/实时引用结束]';
            }
        }
        return parts;
    }
}

module.exports = { DesktopContext };
