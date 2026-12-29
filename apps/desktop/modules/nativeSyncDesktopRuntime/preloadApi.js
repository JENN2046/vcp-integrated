'use strict';
const { invoke, on } = require('../../preloads/core/define');
module.exports = {
    handlers: ['modules/nativeSyncDesktopRuntime/profileStatus.js', 'modules/services/nativeSync/queries.js'],
    roles: ['chat'],
    api: {
        checkOpenedAttachment: invoke('native-sync-setup:check-opened-attachment', 'payload'),
        getNativeSyncDesktopStatus: invoke('native-sync:desktop-status'),
        onCoreConnectionStatus: on('native-sync:core-connection-status'),
        configureCoreConnection: invoke('native-sync:configure-core-connection', 'options'),
        onNativeSyncShowProfileStatus: on('native-sync:show-profile-status'),
        cancelSharedSession: invoke('native-sync:session-cancel', 'payload'),
        getNativeDeletionContext: invoke('native-sync:directory-context', 'scope'),
        getNativeExecutionStatus: invoke('native-sync:executions', 'itemId', 'itemType', 'topicId', 'refresh'),
        getNativeTaskResult: invoke('native-sync:task-result', 'itemId', 'itemType', 'topicId', 'executionId', 'nativeTaskId'),
        acknowledgeDisplayedHistory: invoke('native-sync:read-marker', 'payload'),
        coreCompact: invoke('native-sync:core-compact', 'payload'),
        coreFlowlock: invoke('native-sync:core-flowlock', 'payload'),
        manageCommitment: invoke('native-sync:commitment', 'payload'),
        coreTimedTool: invoke('native-sync:core-timed-tool', 'payload'),
        stopNativeTask: invoke('native-sync:task-stop', 'payload'),
        onNativeExecutionStatusChanged: on('native-sync:executions-changed'),
        onSharedDirectoryChanged:on('native-sync:directory-changed'),
        submitSharedSteering: invoke('native-sync:steer', 'payload'),
        prepareSharedSend: invoke('native-sync:prepare-send', 'payload'),
        abandonSharedSend: invoke('native-sync:abandon-send', 'payload'),
    },
};
