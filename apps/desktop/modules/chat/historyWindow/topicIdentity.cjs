'use strict';

// Persistent routing identity for one native topic in its owner namespace.
// Never substitute this storage key for the topic ID in native tool output.
const { createHash } = require('node:crypto');
const localTopicKey = (ownerType, ownerId, topicId) => 'local_' +
    createHash('sha256').update(JSON.stringify([ownerType, ownerId, topicId])).digest('hex');
// Native child directories have their own local history and marker. Their
// exact namespace must never be newly claimed by a formal agent definition.
const SIDE_CHAT_CHILD_ID = /^sidechat_\d+_[0-9a-f]+$/;
module.exports = { localTopicKey, SIDE_CHAT_CHILD_ID };
