'use strict';

const { conversationKey } = require('./historyMutationQueue');
const { sortTopics } = require('../shared/topicOrder');
const outline = require('./topicOutline');
const { getTopicCategories, getTopicCategoryInventory } = require('./topicCategories');

const pageSizes = new Set([25, 50, 100]);
const modes = new Set(['created', 'manual', 'activity']);
const states = new Set(['missing', 'invalid', 'stale', 'empty', 'ready', 'history-missing', 'read-error']);
const ordinary = row => typeof row?.id === 'string' && !row.id.startsWith('sidechat_');

async function mapBounded(items, visit) {
    const result = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            result[i] = await visit(items[i]);
        }
    }));
    return result;
}

function containsText(content, needle) {
    const matches = text => typeof text === 'string' && text.toLocaleLowerCase().includes(needle);
    if (typeof content === 'string') return matches(content);
    if (!Array.isArray(content)) return matches(content?.text);
    return matches(content.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n'));
}

function publicRow(row) {
    return { id: row.id ?? null, index: row.index, role: row.role,
        speaker: typeof row.speaker === 'string' ? row.speaker : null,
        speakerId: typeof row.speakerId === 'string' ? row.speakerId : null, text: row.text };
}

function cardRows(rows) {
    const result = [];
    let rounds = 0;
    for (const row of rows) {
        if (!row.text.trim()) continue;
        if (!rounds || row.role === 'user') rounds++;
        if (rounds > 2 || result.length === 4) break;
        result.push(publicRow(row));
    }
    return result;
}

function createTopicLibraryQuery({ historyQueue, topicAuthority }) {
    async function loadOwnerConfig({ itemType, itemId } = {}) {
        conversationKey({ itemType: itemType ?? '', itemId, topicId: 'lookup' });
        const config = await historyQueue.readOwnerConfiguration({ itemId, itemType });
        const authority = await topicAuthority.classify({ itemId, itemType }, { ownerOnly: true });
        if (!authority.success) throw new Error(authority.code);
        if (itemType === 'group' && config.mode === 'game') throw new Error('游戏话题不属于话题库');
        return config;
    }

    function topicsAt(config, location = 'active') {
        if (location !== 'active') throw new TypeError('话题库目前仅支持活跃话题');
        const deleted = new Set(config._historyDeletedTopics ?? []);
        return config.topics.filter(row => ordinary(row) && !deleted.has(row.id));
    }

    async function readHistory(scope) {
        conversationKey(scope);
        const authority = await topicAuthority.classify(scope);
        if (!authority.success) throw new Error(authority.code);
        const client = historyQueue.coreClient;
        if (authority.core) {
            if (!client) throw new Error('CORE_LOCAL_AUTHORITY_UNAVAILABLE');
            return (await client.history(scope)).history;
        }
        if (client || authority.kind !== 'local') throw new Error('TOPIC_AUTHORITY_UNAVAILABLE');
        return historyQueue.readSerialized(scope);
    }

    async function inspectTopic(scope, full = false) {
        try {
            const doc = outline.project(await readHistory(scope));
            return { status: doc.some(row => row.text.trim()) ? 'ready' : 'empty',
                rows: full ? doc.map(publicRow) : cardRows(doc) };
        } catch {
            return { status: 'read-error', rows: [] };
        }
    }

    async function validateTopic(scope, location = 'active') {
        conversationKey({ ...scope, itemType: scope?.itemType ?? '' });
        const config = await loadOwnerConfig(scope);
        if (!topicsAt(config, location).some(row => row.id === scope.topicId)) throw new Error('话题不属于当前归属');
        return config;
    }

    async function preview(scope) {
        await validateTopic(scope, scope?.location);
        return inspectTopic(scope, true);
    }

    async function collect(request = {}, idsOnly = false) {
        const { itemType, itemId, sortMode = 'created', pins = [], search = '', status,
            page = 1, pageSize = 50, categoryId, categoryIds, location = 'active', historySearch = false,
            fromTime, untilTime } = request;
        if ([fromTime, untilTime].some(value => value != null && !Number.isSafeInteger(value))
            || (fromTime != null && untilTime != null && fromTime >= untilTime)) throw new TypeError('无效的时间范围');
        if (!modes.has(sortMode) || !pageSizes.has(pageSize) || !Number.isSafeInteger(page) || page < 1
            || typeof search !== 'string' || search.length > 256 || typeof historySearch !== 'boolean'
            || (status != null && !states.has(status)) || !Array.isArray(pins)) {
            throw new TypeError('无效的话题库查询');
        }
        const filters = categoryIds ?? (categoryId === undefined ? [] : [categoryId]);
        if (!Array.isArray(filters) || filters.length > 255 || filters.some(id => id !== null && typeof id !== 'string')) {
            throw new TypeError('无效分类筛选');
        }
        const filterSet = new Set(filters);
        const config = await loadOwnerConfig({ itemType, itemId });
        const topics = topicsAt(config, location);
        const pinMap = new Map(pins.filter(entry => Array.isArray(entry) && typeof entry[0] === 'string'
            && Number.isSafeInteger(entry[1]) && entry[1] >= 0));
        const needle = search.trim().toLocaleLowerCase();
        const activity = sortMode === 'activity'
            ? new Map(await historyQueue.getActivityTimes(itemId, topics.map(row => row.id), itemType)) : undefined;
        const ordered = sortTopics(topics, { mode: sortMode, pins: pinMap, activity });
        const candidates = ordered.filter(row => {
            if (filterSet.size && !filterSet.has(row.categoryId ?? null)) return false;
            if (fromTime == null && untilTime == null) return true;
            const raw = row.createdAt;
            const time = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
            return Number.isFinite(time) && (fromTime == null || time >= fromTime) && (untilTime == null || time < untilTime);
        });
        const matchesTitle = row => String(row.name ?? '').toLocaleLowerCase().includes(needle);
        const topicScope = row => ({ itemType, itemId, topicId: row.id });
        let sorted;
        if (!needle || !historySearch) sorted = candidates.filter(matchesTitle);
        else {
            const matches = await mapBounded(candidates, async row => {
                if (matchesTitle(row)) return true;
                const history = await readHistory(topicScope(row));
                return history.some(message => !message?.isThinking && containsText(message?.content, needle));
            });
            sorted = candidates.filter((_row, index) => matches[index]);
        }
        const decorate = topics => mapBounded(topics, async row => ({
            id: row.id, title: row.name ?? '', createdAt: row.createdAt ?? null, archivedAt: null,
            categoryId: row.categoryId ?? null,
            // Loading Core History also materializes attachments. Reserve that
            // for a requested preview, history search, or explicit state filter.
            ...(historyQueue.coreClient && !needle && status == null
                ? { status: 'preview', rows: [] }
                : await inspectTopic(topicScope(row))),
        }));
        if (status == null) {
            if (idsOnly) return sorted.map(row => row.id);
            const current = Math.min(page, Math.max(1, Math.ceil(sorted.length / pageSize)));
            const start = (current - 1) * pageSize;
            return { page: current, total: sorted.length, items: await decorate(sorted.slice(start, start + pageSize)) };
        }
        // Exact filters need to inspect every title match; keep only the requested page in memory.
        let total = 0;
        const ids = [];
        let items = [];
        let lastPage = [];
        const start = (page - 1) * pageSize;
        for (let offset = 0; offset < sorted.length; offset += pageSize) {
            for (const item of await decorate(sorted.slice(offset, offset + pageSize))) {
                if (item.status !== status) continue;
                if (idsOnly) { ids.push(item.id); continue; }
                if (total >= start && total - start < pageSize) items.push(item);
                if (total % pageSize === 0) lastPage = [];
                lastPage.push(item);
                total++;
            }
        }
        if (idsOnly) return ids;
        const current = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
        if (current !== page) items = lastPage;
        return { page: current, total, items };
    }

    async function categoryDistribution(scope) {
        const config = await loadOwnerConfig(scope);
        const topics = topicsAt(config, scope.location);
        const counts = new Map(getTopicCategories(config).map(({ id, name, color }) => [id, { id, name, color, count: 0 }]));
        const unclassified = { id: null, name: '未分类', color: null, count: 0 };
        for (const topic of topics) (counts.get(topic.categoryId) ?? unclassified).count++;
        return { total: topics.length, rows: [unclassified, ...counts.values()].sort((a, b) => b.count - a.count) };
    }

    return { query: request => collect(request), select: request => collect(request, true), preview, validateTopic,
        loadOwnerConfig, categoryDistribution, categories: async scope => getTopicCategoryInventory(await loadOwnerConfig(scope)) };
}

module.exports = { createTopicLibraryQuery, cardRows };
