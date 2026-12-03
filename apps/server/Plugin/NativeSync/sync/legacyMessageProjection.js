'use strict';
const { identity, messageHash, tombstoneHash } = require('./protocol');
const {validateEnvelope,withFields,controlFields}=require('./metadata');

class SyncError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.status = status;
  }
}
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function storageCorrupt(cause) {
  const error = new SyncError('SYNC_STORAGE_CORRUPT', 'Stored sync data failed integrity validation', 500);
  error.cause = cause;
  return error;
}
// Validate persisted facts before projecting them. A valid JSON document alone
// does not prove its identity, content digest, deletion or metadata authority.
function projectStoredMessage(row) {
  try {
    const id = identity({ownerType:row.owner_type,ownerId:row.owner_id,topicId:row.topic_id,msgId:row.msg_id});
    const seq = row.seq ?? row.last_seq;
    const action = Object.hasOwn(row,'action') ? row.action : row.deleted === 0 ? 'upsert' : row.deleted === 1 ? 'delete' : null;
    if (!Number.isSafeInteger(seq) || seq < 1 || !['upsert','delete'].includes(action) || !digest(row.hash) ||
        !Number.isSafeInteger(row.metadata_version) || row.metadata_version < 0 ||
        (row.metadata_version === 0 ? row.metadata_hash !== null : !digest(row.metadata_hash))) throw Error('Invalid stored columns');
    if (action === 'delete') {
      if (row.message_json !== null || row.metadata_version !== 0 || row.hash !== tombstoneHash(id)) throw Error('Invalid stored deletion');
      return null;
    }
    if (typeof row.message_json !== 'string') throw Error('Missing stored message');
    const message = JSON.parse(row.message_json);
    if (!message || Array.isArray(message) || typeof message !== 'object' || message.id !== id.msgId || messageHash(message) !== row.hash) throw Error('Invalid stored message');
    if (!row.metadata_version) {
      for (const key of ['_nativeSyncMetadata',...controlFields]) delete message[key];
      return message;
    }
    const envelope = validateEnvelope(message,message._nativeSyncMetadata);
    if (envelope.version !== row.metadata_version || envelope.hash !== row.metadata_hash) throw Error('Invalid stored metadata authority');
    return withFields(message,envelope);
  } catch (error) { throw storageCorrupt(error); }
}
module.exports = { projectStoredMessage };
