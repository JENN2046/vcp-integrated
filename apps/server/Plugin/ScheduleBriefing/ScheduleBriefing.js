const { upcoming } = require('../ScheduleManager/store');

async function main() {
    try {
        const schedules = await upcoming();

        // 2. 找到下一个日程
        if (schedules.length === 0) {
            console.log("用户目前没有待办日程。");
        } else {
            // 按时间排序
            schedules.sort((a, b) => new Date(a.time) - new Date(b.time));
            const next = schedules[0];
            console.log(`用户的下一个日程是：${next.time} - ${next.content}`);
        }
    } catch (error) {
        process.exitCode = 1;
        console.error(`[ScheduleBriefing] Error: ${error.message}`);
    }
}

main();