import path from 'node:path';
import fs from 'node:fs/promises';
import historyQueue from '../../modules/services/historyMutationQueue.js';

// 原生 IPC 夹具使用宿主的真实单写队列和隔离 owner 配置。
export async function sideChatQueue(t, root, owners = { agent: ['parent'] }) {
    const agentDir = path.join(root, 'Agents');
    for (const [id, ids] of Object.entries(owners)) {
        await fs.mkdir(path.join(agentDir, id), { recursive: true });
        await fs.writeFile(path.join(agentDir, id, 'config.json'), JSON.stringify({ id, topics: ids.map(id => ({ id })) }));
    }
    const queue = new historyQueue.HistoryMutationQueue({ userDataDir: root, agentDir, groupDir: path.join(root, 'AgentGroups') });
    t.after(() => queue.dispose());
    return queue;
}
