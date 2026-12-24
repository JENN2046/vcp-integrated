const store = require('./store');

async function handleRequest(request) {
    const { command } = request;


    switch (command) {
        case 'AddSchedule':
            const newSchedule = await store.save(request.time, request.content || request.text || request.title || request.event);
            return { status: 'success', result: `日程已添加。ID: ${newSchedule.id}` };

        case 'DeleteSchedule':
            if (!await store.remove(request.id)) {
                return { status: 'error', error: `未找到 ID 为 ${request.id} 的日程。` };
            }
            return { status: 'success', result: `日程 ${request.id} 已删除。` };

        case 'ListSchedules':
            const schedules = await store.read();
            if (schedules.length === 0) {
                return { status: 'success', result: '当前没有日程。' };
            }
            const list = schedules.map(s => `[${s.id}] ${s.time}: ${s.content}`).join('\n');
            return { status: 'success', result: `当前日程列表：\n${list}` };

        default:
            return { status: 'error', error: `未知命令: ${command}` };
    }
}

async function main() {
    try {
        let inputData = '';
        process.stdin.on('data', (chunk) => {
            inputData += chunk;
        });

        process.stdin.on('end', async () => {
            try {
                if (!inputData.trim()) {
                    console.log(JSON.stringify({ status: 'error', error: '无输入数据' }));
                    process.exit(0);
                }
                const request = JSON.parse(inputData);
                const response = await handleRequest(request).catch(error => ({
                    status: 'error', error: error.code === 'INVALID_SCHEDULE' ? error.message : '日程存储失败: ' + error.message
                }));
                console.log(JSON.stringify(response));
            } catch (e) {
                console.log(JSON.stringify({ status: 'error', error: `解析输入失败: ${e.message}` }));
            }
            process.exit(0);
        });
    } catch (error) {
        console.log(JSON.stringify({ status: 'error', error: error.message }));
        process.exit(1);
    }
}

main();