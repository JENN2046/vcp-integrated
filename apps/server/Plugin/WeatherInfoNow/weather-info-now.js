const fs = require('node:fs');
const { getFreshWeather, weatherCachePath, parseWeatherTime } = require('../WeatherReporter/weather-data');

// WeatherReporter atomically replaces this cache. No network on a chat turn.
function readWeather({city, provider, now}={}) {
    const data = JSON.parse(fs.readFileSync(weatherCachePath('weather_cache.json'), 'utf-8'));
    if ((city && city !== data.requestedCity) || (provider && provider !== 'auto' && provider !== data.provider))
        throw new Error('天气配置已变更，请等待刷新。');
    return getFreshWeather(data, now);
}

async function main() {
    try {
        const weatherData = readWeather();
        const now = weatherData.now;
        if (!now) {
            process.stdout.write('[暂无有效实况，请查天气预报]');
            return;
        }
        const air = weatherData.airQuality;
        
        let output = `【当前天气】${weatherData.city}（${weatherData.provider}）${now.text}，温度 ${now.temp}℃`;
        
        if (now.windDir && now.windScale) {
            output += `，${now.windDir}${now.windScale}级`;
        }
        
        if (air && air.category) {
            output += `，空气质量：${air.category}(${air.aqi})`;
        }

        if (weatherData.warning && weatherData.warning.length > 0) {
            let warningDetail = '\n【天气预警详情】';
            weatherData.warning.forEach(w => {
                warningDetail += `\n- ${w.title}: ${w.text}`;
            });
            output += warningDetail;
        }

        output += `\n观测时间: ${new Date(parseWeatherTime(now.obsTime)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`;
        process.stdout.write(output);
    } catch (error) {
        if (error.code === 'ENOENT') {
            process.stdout.write('[等待 WeatherReporter 插件生成数据...]');
        } else {
            process.stdout.write(`[获取实时天气简报失败: ${error.message}]`);
        }
    }
}

if (require.main === module) main();
module.exports = {readWeather};