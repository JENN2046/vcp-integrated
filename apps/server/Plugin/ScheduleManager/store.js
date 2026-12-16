'use strict';

const path = require('node:path');
const { pluginDir, readOptional, withFileLock, replaceFile } = require('../../modules/pluginData');
const file = path.join(pluginDir('ScheduleManager'), 'schedules.json');

async function read() {
    const raw = await readOptional(file);
    if (raw === null) {
        if (process.env.VCP_PLUGIN_DATA_DIR && await readOptional(path.join(__dirname, 'schedules.json')) !== null) {
            throw Error('旧日程尚未迁移');
        }
        return [];
    }
    const items = JSON.parse(raw);
    if (!Array.isArray(items) || items.some(s => !s?.id)) throw Error('日程文件损坏');
    return items;
}

function change(mutate) {
    return withFileLock(file, async () => {
        const items = await read();
        const result = mutate(items);
        if (result) {
            items.sort((a, b) => new Date(a.time) - new Date(b.time));
            await replaceFile(file, JSON.stringify(items, null, 2));
        }
        return result;
    });
}

function save(time, content, id) {
    const match = typeof time === 'string' && /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]([01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/.exec(time);
    const date = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
    if (!date || !Number.isFinite(Date.parse(time)) || date.getUTCMonth() !== +match[2] - 1
        || date.getUTCDate() !== +match[3] || typeof content !== 'string' || !content.trim()) {
        throw Object.assign(Error('请填写有效日程时间和非空内容'), { code: 'INVALID_SCHEDULE' });
    }
    return change(items => {
        if (id !== undefined) {
            const item = items.find(s => s.id === id);
            return item && Object.assign(item, { time, content });
        }
        let key = Date.now();
        while (items.some(s => s.id === String(key))) key++;
        const item = { id: String(key), time, content };
        items.push(item);
        return item;
    });
}

function remove(id) {
    return change(items => {
        const index = items.findIndex(s => s.id === id);
        return index >= 0 && items.splice(index, 1)[0];
    });
}

async function upcoming() {
    const expired = item => Date.parse(item.time) <= Date.now();
    const items = await read();
    if (!items.some(expired)) return items;
    return change(current => {
        for (let i = current.length - 1; i >= 0; i--) {
            if (expired(current[i])) current.splice(i, 1);
        }
        return current;
    });
}

module.exports = { read, save, remove, upcoming };
