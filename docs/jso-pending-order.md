# JSO: Kaka 创建待排工单（隔离候选，默认关闭）

此插件与旧的 JennShootingOperations `read_state` 是不同能力。只提交一个已确认的平面拍摄工单，上传当前消息关联的原始图片，读回同一笔业务回执和附件名称。JSO 仍是工单、排期、附件和交付的唯一权威。不含改单、取消、排期、管理身份或任何其他 JSO 路由。

这一候选用单次私有许可：VCP 服务端绑定文件由 `VCP_JSO_PENDING_ORDER_BINDING_FILE` 指定，拥有 `ownerId, workId, operationId, endpoint, token, resourceIds`；`VCP_JSO_KAKA_OWNER` 必须指向同一个已核对的 Core Owner。JSO 的 `JSO_KAKA_ORDER_INTAKE_PERMIT` 配置另一份只允许一次原工作、精确意图和资源范围的私有许可文件。原生托管状态默认禁用，Kaka 需要现有 `jsoResources` 授权和原生可信人类批准；普通设备审批不够。日用/生产未启用。令牌和原图不可进日志、模型工具参数、命令或仓库；原图用当前 Work 的原生附件链接读取，模型只出示附件 ID。

VCP 写入丢回包后只查同一操作的回执。只有 JSO 原始回执与工单/图片归属回读一致时才说成功；状态未确认时不重传图片、不补建，也不需要用户重试。单次许可用合成数据复验，真实历史工单不在此验收范围。
