'use strict';

// Only the native Core history adapter can attest to this validation stage.
// Never infer a receipt from an exception's message or a plugin name.
const invalid = new WeakSet();
const help = Object.freeze({
    TopicMemo: 'command=ListTopics 列出可读话题，query 可筛选，limit/offset 分页。OutlineTopic、GetTopicContent 和 SearchTopic 必填 topic_id（用列表返回的 ID），SearchTopic 还必填 query。本人单聊可省略 maid，其他主体需明确指定并有权限。',
    DeepMemo: 'keyword=检索词（必填），可选 windowSize、resultLimit。默认检索当前主体，其他主体需明确指定并有权限。'
});
function reject(name, reason, code='INVALID_MEMORY_QUERY') {
    const error=Object.assign(Error(code+' '+reason+' '+help[name]),{code,status:400});
    invalid.add(error);
    throw error;
}
const text=value=>typeof value==='string' && value.trim().length>0;
function selector(value,name) {
    if (!text(value) || value.length>200) reject(name,'请提供有效的主体名称或 ID。');
}
function topicRequest(args,topic,authority) {
    const name='TopicMemo';
    if (!args || typeof args!=='object' || Array.isArray(args)) reject(name,'请使用键值参数。');
    const topicId=args.topic_id || args.topicId || args.TopicId;
    const command=args.command ?? (topicId?'GetTopicContent':'ListTopics');
    if (!['ListTopics','OutlineTopic','GetTopicContent','SearchTopic'].includes(command))
        reject(name,'不支持该 command。');
    if (command!=='ListTopics' && !text(topicId)) reject(name,'缺少有效的 topic_id。');
    if (command==='SearchTopic' && !text(args.query)) reject(name,'缺少检索词 query。');
    // This adapter reads agent history only. Never reinterpret a group as an agent.
    if (Object.hasOwn(args,'group')) reject(name,'群组不能通过个人话题地址读取。');
    const explicit=['maid','target_maid'].filter(key=>Object.hasOwn(args,key));
    for(const key of explicit)selector(args[key],name);
    if (args.target_maid) return {...args,command,topic_id:topicId,maid:args.target_maid};
    if (!explicit.length) {
        if (topic.ownerType!=='agent' || authority.agentId!==topic.ownerId)
            reject(name,'当前无法确定查询主体，请指定 maid。');
        return {...args,command,topic_id:topicId,maid:topic.ownerId};
    }
    return {...args,command,topic_id:topicId};
}
function deepRequest(args,config) {
    if (!args || typeof args!=='object' || Array.isArray(args)) reject('DeepMemo','请使用键值参数。');
    if (![args.keyword,args.key_word,args.KeyWord,config?.QueryPreset].some(text))
        reject('DeepMemo','缺少检索词 keyword。');
    if (Object.hasOwn(args,'owner')) selector(args.owner?.id ?? args.owner?.ownerId,'DeepMemo');
    for (const key of ['agentId','maid']) if (Object.hasOwn(args,key)) selector(args[key],'DeepMemo');
    const target=args.owner?.id ?? args.owner?.ownerId ?? args.agentId ?? args.maid;
    return target;
}
module.exports={help,topicRequest,deepRequest,selector,reject,isInvalid:error=>invalid.has(error)};
