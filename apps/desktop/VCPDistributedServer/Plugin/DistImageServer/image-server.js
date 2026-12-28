const { isPathInside } = require('../../shared/fileKit/paths');
const path = require('path');
const fs = require('fs');

function registerRoutes(app, pluginConfig, projectBasePath) {
    const imageKey = pluginConfig.DIST_IMAGE_KEY;
    const imagePath = pluginConfig.DIST_IMAGE_PATH;

    if (!imageKey || !imagePath) {
        console.error('[DistImageServer] 错误: config.env 中缺少 DIST_IMAGE_KEY 或 DIST_IMAGE_PATH。');
        return;
    }

    if (!fs.statSync(imagePath, { throwIfNoEntry: false })?.isDirectory()) {
        console.error(`[DistImageServer] 错误: 配置的路径不存在: ${imagePath}`);
        return;
    }

    const root = fs.realpathSync(imagePath);

    // 使用正则表达式以兼容旧版 path-to-regexp
    app.get(/\/pw=([^\/]+)\/files\/(.*)/, async (req, res) => {
        const requestKey = req.params[0];
        const requestedFile = req.params[1];

        // 1. 认证
        if (requestKey !== imageKey) {
            return res.status(401).send('Unauthorized');
        }

        // 2. 获取文件名
        if (!requestedFile) {
            return res.status(400).send('Bad Request: Missing filename.');
        }

        // Use the same directory boundary as FileOperator, before and after
        // resolving links. A sibling with the same path prefix is outside.
        const candidate = path.resolve(root, requestedFile);
        if (!isPathInside(candidate, root)) return res.status(403).send('Forbidden');
        let fullFilePath;
        try {
            fullFilePath = await fs.promises.realpath(candidate);
            if (!isPathInside(fullFilePath, root)) return res.status(403).send('Forbidden');
            if (!(await fs.promises.stat(fullFilePath)).isFile()) return res.status(404).send('File not found');
        } catch {
            return res.status(404).send('File not found');
        }

        // 4. 使用 res.sendFile 发送文件
        res.sendFile(fullFilePath, (err) => {
            if (err) {
                if (!res.headersSent) {
                    res.status(404).send('File not found');
                }
            }
        });
    });

    console.log(`[DistImageServer] 分布式图床服务已启动。`);
    console.log(`[DistImageServer] 托管目录: ${imagePath}`);
    // 更新日志中的访问路径格式
    console.log(`[DistImageServer] 访问路径格式: /pw=<密钥>/files/<文件名>`);
}

module.exports = { registerRoutes };