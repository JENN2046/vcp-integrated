'use strict';

const path = require('node:path');
const { ownedJson } = require('./sharedLocal');
const { fail } = require('./protocol');

function createCoreMemory(root, getLocalCore) {
    async function checkOfflineAuthority() {
        if (await ownedJson(root, path.join(root, '.vcp-core', 'profile.json'), { optional: true })) {
            throw fail('CORE_HISTORY_OFFLINE_UNAVAILABLE');
        }
        const connection = await ownedJson(root, path.join(root, '.native-sync', 'connection.json'), { optional: true });
        if (connection) throw fail('SHARED_AUTHORITY_UNAVAILABLE');
    }

    async function resolve(ownerType, ownerId, topicId, nativeTopicId) {
        if (!topicId) return null;
        const local = getLocalCore?.()?.runtime;
        if (local?.enabled) {
            const client = local.coreSingle;
            // A fresh authorized directory entry can precede desktop sync.
            // Verify its route without defining or publishing a topic on read.
            if (nativeTopicId) {
                const mapping = client.mapping({ itemType: ownerType, itemId: ownerId, topicId: nativeTopicId });
                if (mapping.sharedId !== topicId) throw fail('CORE_TOPIC_OWNER_MISMATCH');
                return { client, runtime: local, mapping };
            }
            const known = local.localTopics.get(topicId);
            if (known) {
                if (known.local.itemType !== ownerType || known.local.itemId !== ownerId) throw fail('CORE_TOPIC_OWNER_MISMATCH');
                return { client, runtime: local, mapping: known };
            }
            const descriptor = { itemType: ownerType, itemId: ownerId, topicId };
            // A history read must not publish a definition. Old Core responses
            // without native IDs still need an already verified directory mapping.
            if (/^local_[a-f0-9]{64}$/.test(topicId)) throw fail('CORE_HISTORY_OFFLINE_UNAVAILABLE');
            return { client, runtime: local, mapping: client.mapping(descriptor) };
        }
        await checkOfflineAuthority();
        return null;
    }

    return {
        root,
        async findAgent(name) {
            const runtime = getLocalCore?.()?.runtime;
            if (runtime?.enabled) {
                const { agent } = await runtime.send(runtime.base + '/' + encodeURIComponent(runtime.workspace) +
                    '/memo-agent?' + new URLSearchParams({ name }));
                return agent;
            }
            await checkOfflineAuthority();
            return undefined;
        },
        async search(request) {
            const target = await resolve(request.ownerType, request.ownerId, request.currentTopicId);
            if (!target) return null;
            const { client, runtime, mapping } = target;
            return runtime.send(client.route(mapping, 'memories'), { body: request });
        },

        async history({ agentId, topicId, nativeTopicId }) {
            const target = await resolve('agent', agentId, topicId, nativeTopicId);
            if (!target) return null;
            const { client, runtime, mapping } = target;
            const rows = [];
            let before, seq;
            for (;;) {
                const query = new URLSearchParams({ limit: '500', ...(before && { before: String(before) }) });
                const page = await runtime.send(client.route(mapping, 'messages?' + query));
                if (seq !== undefined && seq !== page.seq) throw Object.assign(Error('CORE_SNAPSHOT_CHANGED'), { code: 'CORE_SNAPSHOT_CHANGED' });
                seq = page.seq;
                rows.unshift(...page.messages);
                if (!page.hasMore || !page.nextBefore) return rows;
                before = page.nextBefore;
            }
        }
    };
}

module.exports = { createCoreMemory };
