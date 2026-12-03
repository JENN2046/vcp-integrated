// Voicechatmodules/voicechat.js
import { createMessageRenderer } from '../modules/messageRenderer.js';
import { createStreamProjection } from '../modules/renderer/streamManager.js';
import { createTtsSurfaceOwner } from '../modules/renderer/ttsSurfaceOwner.js';
import { createStreamSpeechOwner } from '../modules/renderer/streamSpeechOwner.js';

const streamManager = createStreamProjection();
const messageRenderer = createMessageRenderer({ streamManager });

document.addEventListener('DOMContentLoaded', () => {
    const chatMessagesDiv = document.getElementById('chatMessages');
    const messageInput = document.getElementById('messageInput');
    const sendMessageBtn = document.getElementById('sendMessageBtn');
    const agentAvatarImg = document.getElementById('agentAvatar');
    const agentNameSpan = document.getElementById('currentChatAgentName');
    const voiceInputShortcutStatus = document.getElementById('voiceInputShortcutStatus');
    const closeBtn = document.getElementById('close-btn-voicechat');
    const toggleInputModeBtn = document.getElementById('toggleInputModeBtn');
    const keyboardIcon = document.getElementById('keyboard-icon');
    const micIcon = document.getElementById('mic-icon');
    let ttsSurfaceOwner = null;
    let closing = false;
    let sendStarting = false;

    // Detect user gestures to unlock the shared Web Audio playback surface.
    function detectUserGesture() {
        ttsSurfaceOwner?.ensureAudioContext();
        document.querySelectorAll('.audio-playback-hint, .audio-playback-error').forEach(el => el.remove());
    }

    // Add gesture listeners to enable audio
    document.addEventListener('click', detectUserGesture, { once: true });
    document.addEventListener('keydown', detectUserGesture, { once: true });
    chatMessagesDiv.addEventListener('click', detectUserGesture, { once: true });
    sendMessageBtn.addEventListener('click', detectUserGesture, { once: true });
    messageInput.addEventListener('keydown', detectUserGesture, { once: true });

    let agentConfig = null;
    let agentId = null;
    let globalSettings = {};
    let currentChatHistory = [];
    let activeStreamingMessageId = null;
    let topicId = null;
    let speech;
    let audibleReply;
    let connected = false;
    let ready = false;
    let bufferedEvents = [];
    let bufferOverflow = false;
    let connectionEpoch = 0;
    let currentReply;
    let refreshPending = false;
    let refreshing = false;
    let historyRevision;
    const voiceCore = command => window.electronAPI.voiceCore(command);
    let inputMode = 'text'; // 'text' or 'voice'
    const markedInstance = new window.marked.Marked({ gfm: true, breaks: true });
    // Local UI Helper for this window
    const uiHelperFunctions = {
        scrollToBottom: () => {
            chatMessagesDiv.scrollTop = chatMessagesDiv.scrollHeight;
        },
        autoResizeTextarea: (textarea) => {
            textarea.style.height = 'auto';
            const scrollHeight = textarea.scrollHeight;
            const maxHeight = parseInt(getComputedStyle(textarea).maxHeight, 10) || Infinity;
            textarea.style.height = `${Math.min(scrollHeight, maxHeight)}px`;
        }
    };

    // --- Event Listeners ---
    closeBtn.addEventListener('click', () => window.close());

    function updateComposer() {
        const blocked = !connected || !ready || sendStarting || Boolean(currentReply);
        sendMessageBtn.disabled = blocked;
        document.getElementById('voice-cancel-reply').disabled = !currentReply;
    }

    function stopAudio() {
        audibleReply = null;
        speech?.mute();
        ttsSurfaceOwner?.stopPlayback();
        void voiceCore({ action: 'stopAudio' }).catch(() => {});
    }

    function disposeVoice() {
        closing = true;
        window.electronAPI.voiceChatSessionReady?.(false);
        disposeLocalHold();
        stopAudio();
        speech?.dispose();
        void ttsSurfaceOwner?.dispose();
        void streamManager.dispose();
        void messageRenderer.disposeRootResources(chatMessagesDiv);
    }

    function showCoreNotice(message) {
        document.getElementById('voice-core-status').textContent = message;
    }

    function previewReply() {
        const preview = document.getElementById('voice-live-reply');
        preview.hidden = !currentReply;
        preview.textContent = currentReply?.text || '等待正式回复…';
        uiHelperFunctions.scrollToBottom();
    }

    async function showHistory(snapshot) {
        if (closing || !snapshot || snapshot.revision === historyRevision) return;
        if (snapshot.offline) stopAudio();
        historyRevision = snapshot.revision;
        messageRenderer.clearChat();
        currentChatHistory = snapshot.history || [];
        await messageRenderer.renderMessageBatch(currentChatHistory, true);
    }

    async function refreshHistory() {
        refreshPending = true;
        if (refreshing || closing || !ready) return;
        refreshing = true;
        try {
            while (refreshPending && !closing) {
                refreshPending = false;
                await showHistory(await voiceCore({ action: 'history' }));
            }
        } catch (error) {
            if (!closing) showCoreNotice('历史暂不可用：' + error.message);
        } finally {
            refreshing = false;
        }
    }

    function acceptReplyEvent({ type, data }) {
        if (!currentReply || data?.workId !== currentReply.workId) return;
        if (type === 'delta' && typeof data.textDelta === 'string' && data.textDelta) {
            currentReply.text += data.textDelta;
            if (audibleReply === currentReply.messageId) speech.append(currentReply.messageId, data.textDelta, currentReply.workId);
            previewReply();
        } else if (type === 'work_state' && ['completed', 'failed', 'cancelled', 'review_required'].includes(data.status)) {
            speech.finish(currentReply.messageId, data.status);
            if (data.status !== 'completed') {
                stopAudio();
                showCoreNotice('回复状态：' + data.status);
            }
            currentReply = null;
            activeStreamingMessageId = null;
            previewReply();
            updateComposer();
            if (!sendStarting) void refreshHistory();
        }
    }

    const disposeCoreEvent = window.electronAPI.onVoiceCoreEvent(({ type, data }) => {
        if (closing) return;
        if (type === 'disconnected' || type === 'unavailable') {
            connectionEpoch += 1;
            bufferedEvents = [];
            connected = false;
            stopAudio();
            showCoreNotice('Core 观察已断开；正式 Work 不会因此取消');
            updateComposer();
            return;
        }
        const reconnecting = !connected;
        connected = true;
        if (reconnecting) showCoreNotice('正式话题已连接');
        if (reconnecting && currentReply) {
            const workId = currentReply.workId;
            void voiceCore({ action: 'replyState' }).then(status => {
                acceptReplyEvent({ type: 'work_state', data: { workId, status } });
            }).catch(() => {});
        }
        updateComposer();
        if (type === 'change_seq') {
            if (!sendStarting) void refreshHistory();
            return;
        }
        if (sendStarting && !currentReply && ['delta', 'work_state'].includes(type)) {
            if (bufferedEvents.length < 2048) bufferedEvents.push({ type, data });
            else {
                bufferOverflow = true;
                if (type === 'work_state') bufferedEvents.push({ type, data });
            }
        } else {
            acceptReplyEvent({ type, data });
        }
    });

    document.getElementById('voice-stop-audio').addEventListener('click', stopAudio);
    document.getElementById('voice-cancel-reply').addEventListener('click', () => {
        void interruptActiveVoiceRequest(activeStreamingMessageId);
    });
    updateComposer();

    // --- Click Handler for Images and Links ---
    chatMessagesDiv.addEventListener('click', (event) => {
        const target = event.target;

        // Handle image clicks
        if (target.tagName === 'IMG' && target.closest('.message-content')) {
            event.preventDefault();
            const imageUrl = target.src;
            const imageTitle = target.alt || '图片预览';
            const theme = document.body.classList.contains('light-theme') ? 'light' : 'dark';
            console.log(`[VoiceChat] Image clicked. Opening in new window. URL: ${imageUrl}`);
            window.electronAPI.openImageInNewWindow(imageUrl, imageTitle, theme);
            return;
        }

        // Handle link clicks
        if (target.tagName === 'A' && target.href) {
            event.preventDefault();
            const url = target.href;
            // Ensure it's a web link before opening
            if (url.startsWith('http:') || url.startsWith('https:')) {
                console.log(`[VoiceChat] Link clicked. Opening externally. URL: ${url}`);
                window.electronAPI.sendOpenExternalLink(url);
            }
            return;
        }
    });

    const sendComposer = () => {
        if (!messageInput.value.trim()) return;
        sendMessage(messageInput.value).catch(error => console.warn('[VoiceChat]', error.message));
    };
    sendMessageBtn.addEventListener('click', sendComposer);
    messageInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendComposer();
        }
    });
    toggleInputModeBtn.disabled = true;
    toggleInputModeBtn.title = '请使用全局按住说话快捷键';

    // --- Initialization ---
    // 等待 electronAPI 加载完成
    function waitForElectronAPI(callback, maxAttempts = 50) {
        let attempts = 0;

        function check() {
            attempts++;
            if (window.electronAPI) {
                console.log('[VoiceChat] electronAPI 已加载');
                callback();
            } else if (attempts < maxAttempts) {
                console.log(`[VoiceChat] 等待 electronAPI 加载... (${attempts}/${maxAttempts})`);
                setTimeout(check, 100);
            } else {
                console.error('[VoiceChat] electronAPI 加载超时');
                agentNameSpan.textContent = "错误";
                chatMessagesDiv.innerHTML = `<div class="message-item system"><p style="color: var(--danger-color);">electronAPI加载失败，请重启应用</p></div>`;
            }
        }

        check();
    }

    function getVoiceRuntimeSettings(settings = {}) {
        return {
            voiceMode: settings.voiceMode === 'network' ? 'network' : 'local',
            voiceInputMode: ['windows_voice_typing', 'right_alt_hold', 'local_sensevoice'].includes(settings.voiceInputMode)
                ? settings.voiceInputMode
                : 'windows_voice_typing',
            localSttLanguage: ['auto', 'zh', 'en', 'yue', 'ja', 'ko'].includes(settings.localSttLanguage)
                ? settings.localSttLanguage
                : 'auto',
            voiceInputShortcut: settings.voiceInputShortcut || 'F7',
            voiceNetworkSettings: settings.voiceNetworkSettings || { providerUrl: '', providerKey: '' },
            voiceLocalSettings: settings.voiceLocalSettings || { sovitsUrl: '', sovitsKey: '' }
        };
    }

    function getVoiceModeLabel(runtimeSettings) {
        return runtimeSettings.voiceMode === 'network' ? '网络语音模式' : '本地语音模式';
    }

    function isLocalSttMode() {
        return globalSettings.voiceInputMode === 'local_sensevoice';
    }

    function getIdlePlaceholder() {
        return isLocalSttMode()
            ? `按住 ${globalSettings.voiceInputShortcut || 'F7'} 说话，松开后本地识别并发送...`
            : '输入消息或使用全局语音快捷键...';
    }

    // 主界面切换语音输入模式后，主进程会重新配置快捷键并广播注册状态；这里据此重载设置
    async function refreshVoiceRuntimeSettings() {
        if (!agentId) return;
        try {
            const latest = await window.electronAPI.loadSettings();
            globalSettings = { ...latest, ...getVoiceRuntimeSettings(latest) };
            if (agentConfig) {
                agentNameSpan.textContent = `${agentConfig.name} - ${getVoiceModeLabel(globalSettings)}`;
            }
            if (inputMode === 'text') {
                messageInput.placeholder = getIdlePlaceholder();
            }
        } catch (error) {
            console.warn('[VoiceChat] Failed to refresh voice settings:', error);
        }
    }

    waitForElectronAPI(() => {
        window.electronAPI.onVoiceChatData(async (data) => {
        console.log('Received voice chat data:', data);
        const { agentId: receivedAgentId, topicId: receivedTopicId, theme } = data;

        agentId = receivedAgentId;
        topicId = receivedTopicId;
        globalSettings = await window.electronAPI.loadSettings();
        globalSettings = {
            ...globalSettings,
            ...getVoiceRuntimeSettings(globalSettings)
        };
        agentConfig = await window.electronAPI.getAgentConfig(agentId);

        if (!agentConfig || agentConfig.error) {
            agentNameSpan.textContent = "错误";
            chatMessagesDiv.innerHTML = `<div class="message-item system"><p style="color: var(--danger-color);">加载助手配置失败: ${agentConfig?.error || '未知错误'}</p></div>`;
            return;
        }

        document.body.classList.toggle('light-theme', theme === 'light');
        document.body.classList.toggle('dark-theme', theme === 'dark');
        const nativeStatus = await window.electronAPI.getNativeVoiceInputStatus?.();
        renderVoiceInputShortcutStatus(
            nativeStatus?.shortcut?.registered
                ? {
                    success: true,
                    registered: true,
                    shortcut: nativeStatus.shortcut.value || globalSettings.voiceInputShortcut,
                }
                : {
                    success: false,
                    registered: false,
                    error: `快捷键 ${globalSettings.voiceInputShortcut} 未注册`,
                }
        );
        if (nativeStatus?.shortcut?.registered && isLocalSttMode()) {
            renderLocalHoldReady();
        }
        agentAvatarImg.src = agentConfig.avatarUrl || '../assets/default_avatar.png';
        agentNameSpan.textContent = `${agentConfig.name} - ${getVoiceModeLabel(globalSettings)}`;
        messageInput.placeholder = getIdlePlaceholder();

        if (closing) return;
        initializeRenderer();
        try {
            await showHistory(await voiceCore({ action: 'attach' }));
            if (closing) return;
            ready = true;
            updateComposer();
            void refreshHistory();
            window.electronAPI.voiceChatSessionReady?.(true);
        } catch (error) {
            showCoreNotice('无法打开正式话题：' + error.message);
        }
        });
    });

    async function interruptActiveVoiceRequest(messageId) {
        if (!currentReply || currentReply.messageId !== messageId) return { success: false };
        const target = currentReply;
        try {
            return await voiceCore({ action: 'cancelReply', workId: target.workId,
                operationId: target.cancelId ||= crypto.randomUUID() });
        } catch (error) {
            showCoreNotice('未确认停止，未影响后台任务：' + error.message);
            return { success: false };
        }
    }

    function initializeRenderer() {
        if (messageRenderer) {
            const chatHistoryRef = {
                get: () => currentChatHistory,
                set: (newHistory) => { currentChatHistory = newHistory; }
            };
            const selectedItemRef = {
                get: () => ({
                    id: agentId,
                    type: 'agent',
                    name: agentConfig.name,
                    avatarUrl: agentConfig.avatarUrl,
                    config: agentConfig
                }),
                set: () => {}
            };
            const globalSettingsRef = {
                get: () => globalSettings,
                set: (newSettings) => { globalSettings = newSettings; }
            };
            const topicIdRef = {
                get: () => topicId,
                set: () => {}
            };
            const readOnly = async () => { throw new Error('请在主聊天中编辑正式历史'); };
            messageRenderer.initializeMessageRenderer({
                chatRepository: { getHistory: async () => currentChatHistory.slice(), saveHistory: readOnly, isSyncEnabled: () => true },
                historyMutationAuthority: { replace: readOnly, mutate: readOnly },
                transientStreamHistory: { prepare: readOnly, finalize: readOnly },
                currentChatHistoryRef: chatHistoryRef,
                currentSelectedItemRef: selectedItemRef,
                currentTopicIdRef: topicIdRef,
                viewAuthority: { isCurrent: context => context?.agentId === agentId && context?.topicId === topicId },
                globalSettingsRef: globalSettingsRef,
                chatMessagesDiv: chatMessagesDiv,
                electronAPI: { ...window.electronAPI, sovitsStop: stopAudio },
                markedInstance: markedInstance,
                morphdom: window.morphdom,
                pretextBridge: window.pretextBridge,
                flowlockProtocol: window.flowlockProtocol,
                uiHelper: uiHelperFunctions, // Pass the local helper
                messageCommands: { handleSendMessage: text => sendMessage(text) },
                summarizeTopicFromMessages: window.summarizeTopicFromMessages || (async () => ""),
                handleCreateBranch: () => {}, // Stub
                interruptHandler: {
                    interrupt: interruptActiveVoiceRequest,
                },
            });
            ttsSurfaceOwner = createTtsSurfaceOwner({
                subscribePlay: callback => window.electronAPI.onPlayTtsAudio(packet => {
                    if (!closing && audibleReply && packet.msgId === audibleReply) callback(packet);
                }),
                subscribeStop: callback => window.electronAPI.onStopTtsAudio(() => {
                    audibleReply = null;
                    callback();
                }),
                createAudioContext: () => new (window.AudioContext || window.webkitAudioContext)(),
                decodeBase64: value => Uint8Array.from(
                    atob(value),
                    character => character.charCodeAt(0)
                ).buffer,
                updateSpeakingIndicator: (messageId, active) => {
                    const messageItem = chatMessagesDiv.querySelector(
                        `.message-item[data-message-id="${messageId}"]`
                    );
                    if (!messageItem) return;
                    const avatar = messageItem.querySelector('.chat-avatar');
                    messageItem.classList.toggle('speaking-active', active);
                    avatar?.classList.toggle('speaking', active);
                    if (avatar) {
                        avatar.title = active ? '正在朗读，点击头像停止' : '';
                        avatar.setAttribute('aria-label', active ? '停止朗读' : 'Agent 头像');
                    }
                },
                showError: message => console.error(`[VoiceChat] ${message}`),
            });
            ttsSurfaceOwner.mount();

            speech = createStreamSpeechOwner({
                document,
                render: source => markedInstance.parse(source),
                speak: (text, messageId, options) => playTTS(text, messageId, options),
                resetPlayback: () => ttsSurfaceOwner?.stopPlayback(),
                subscribeStop: callback => window.electronAPI.onStopTtsAudio(callback),
            });
            console.log('[VoiceChat] Shared messageRenderer initialized.');
        } else {
            console.error('[VoiceChat] shared message renderer provider is not available.');
        }
    }

    function applyNativeCapturePresentation(active) {
        inputMode = active ? 'voice' : 'text';
        keyboardIcon.style.display = active ? 'none' : 'block';
        micIcon.style.display = active ? 'block' : 'none';
        toggleInputModeBtn.setAttribute('aria-pressed', String(active));
        let activePlaceholder;
        if (isLocalSttMode()) {
            activePlaceholder = '正在录音，松开快捷键后本地识别...';
        } else {
            const voiceInputModeLabel = globalSettings.voiceInputMode === 'right_alt_hold'
                ? '右 Alt'
                : 'Win+H';
            activePlaceholder = `正在使用 ${voiceInputModeLabel} 系统听写...`;
        }
        messageInput.placeholder = active ? activePlaceholder : getIdlePlaceholder();
    }

    function renderVoiceInputShortcutStatus(status, state = null) {
        if (!voiceInputShortcutStatus) return;
        voiceInputShortcutStatus.classList.remove('is-ready', 'is-active', 'is-error');

        if (state === 'active') {
            voiceInputShortcutStatus.classList.add('is-active');
            voiceInputShortcutStatus.textContent = `${status?.shortcut || globalSettings.voiceInputShortcut || '快捷键'} 已触发`;
            return;
        }

        if (status?.success && status?.registered !== false) {
            voiceInputShortcutStatus.classList.add('is-ready');
            voiceInputShortcutStatus.textContent = `${status.shortcut || globalSettings.voiceInputShortcut || '快捷键'} 已注册`;
            return;
        }

        const error = status?.error || '快捷键未注册';
        voiceInputShortcutStatus.classList.add('is-error');
        voiceInputShortcutStatus.textContent = error;
        voiceInputShortcutStatus.title = error;
    }

    // --- 本地 SenseVoice 按住说话 ---
    // 主进程在 local_sensevoice 模式下把快捷键的物理按下/松开原样转发过来；
    // 小窗自行录音，松开后交给本地识别子进程，结果直接发送。
    const LOCAL_HOLD_MIN_MS = 300;
    const LOCAL_HOLD_MAX_SECONDS = 180;
    const localHold = {
        recorder: null,
        startPromise: null,
        startedAt: 0,
        maxTimer: null,
        busy: false,
    };

    function isLocalHoldInProgress() {
        return Boolean(localHold.startPromise || localHold.busy);
    }

    function getLocalHoldRecorder() {
        if (!localHold.recorder) {
            const RecorderClass = window.VcpVoice?.AudioRecorder;
            if (RecorderClass) localHold.recorder = new RecorderClass();
        }
        return localHold.recorder;
    }

    function renderLocalHoldStatus(text, state) {
        if (!voiceInputShortcutStatus) return;
        voiceInputShortcutStatus.classList.remove('is-ready', 'is-active', 'is-error');
        voiceInputShortcutStatus.classList.add(`is-${state}`);
        voiceInputShortcutStatus.textContent = text;
        voiceInputShortcutStatus.title = text;
    }

    function renderLocalHoldReady() {
        renderLocalHoldStatus(`${globalSettings.voiceInputShortcut || 'F7'} 按住说话`, 'ready');
    }

    function submitVoiceText(text) {
        // 上一轮回复仍在流式输出：不并发发送，把识别结果留在输入框里
        if (activeStreamingMessageId) {
            messageInput.value = messageInput.value ? `${messageInput.value} ${text}` : text;
            return;
        }
        messageInput.value = text;
        sendMessage(text).catch(error => {
            console.error('[VoiceChat] Failed to send captured voice text:', error);
            messageInput.disabled = false;
            sendMessageBtn.disabled = false;
            messageInput.value = text;
        });
    }

    function beginLocalHold() {
        if (isLocalHoldInProgress() || !agentConfig) return;
        const recorder = getLocalHoldRecorder();
        if (!recorder) {
            renderLocalHoldStatus('录音组件不可用', 'error');
            return;
        }

        // 按住说话即打断正在播放的朗读，也避免把 TTS 录进去
        stopAudio();
        localHold.startedAt = Date.now();
        applyNativeCapturePresentation(true);
        renderLocalHoldStatus('正在录音，松开结束', 'active');
        localHold.startPromise = recorder.start().then(() => true, error => {
            console.error('[VoiceChat] Local hold recording failed to start:', error);
            const isPermission = error?.name === 'NotAllowedError' || /permission/i.test(error?.message || '');
            renderLocalHoldStatus(isPermission ? '麦克风权限未开启' : '麦克风启动失败', 'error');
            return false;
        });
        clearTimeout(localHold.maxTimer);
        localHold.maxTimer = setTimeout(() => {
            endLocalHold().catch(() => {});
        }, LOCAL_HOLD_MAX_SECONDS * 1000);
    }

    async function endLocalHold() {
        const startPromise = localHold.startPromise;
        if (!startPromise) return;
        localHold.startPromise = null;
        clearTimeout(localHold.maxTimer);
        localHold.maxTimer = null;
        localHold.busy = true;

        try {
            // 松开可能早于麦克风就绪，先等启动完成再停止
            const started = await startPromise;
            if (!started) return;
            const heldMs = Date.now() - localHold.startedAt;
            const wavBlob = await localHold.recorder.stop({
                speech: true,
                maxSeconds: LOCAL_HOLD_MAX_SECONDS,
            });
            if (heldMs < LOCAL_HOLD_MIN_MS || !wavBlob) {
                renderLocalHoldStatus('按住时间太短', 'error');
                return;
            }

            renderLocalHoldStatus('正在本地识别...', 'active');
            messageInput.placeholder = '正在本地识别...';
            const sttStatus = await window.electronAPI.getLocalSttStatus?.();
            if (sttStatus?.phase !== 'ready') {
                renderLocalHoldStatus('本地语音资源包未安装', 'error');
                return;
            }
            const wav = new Uint8Array(await wavBlob.arrayBuffer());
            const result = await window.electronAPI.transcribeLocalStt({
                wav,
                language: globalSettings.localSttLanguage || 'auto',
            });
            if (!result?.success) {
                renderLocalHoldStatus(`识别失败：${result?.error || '未知错误'}`, 'error');
                return;
            }
            const text = String(result.text || '').trim();
            if (!text) {
                renderLocalHoldStatus('未识别到语音', 'error');
                return;
            }
            renderLocalHoldReady();
            submitVoiceText(text);
        } catch (error) {
            console.error('[VoiceChat] Local hold transcription failed:', error);
            renderLocalHoldStatus('本地识别失败，请重试', 'error');
        } finally {
            localHold.busy = false;
            applyNativeCapturePresentation(false);
        }
    }

    function disposeLocalHold() {
        clearTimeout(localHold.maxTimer);
        localHold.maxTimer = null;
        localHold.startPromise = null;
        try {
            localHold.recorder?.dispose();
        } catch (_) {}
        localHold.recorder = null;
    }

    window.electronAPI.onVoiceInputLocalHold?.((payload) => {
        if (payload?.phase === 'down') {
            beginLocalHold();
        } else if (payload?.phase === 'up') {
            endLocalHold().catch(() => {});
        }
    });

    window.electronAPI.onVoiceInputShortcutStatus?.((status) => {
        // 注册类状态（不带 active）意味着快捷键被重新配置，可能是主界面切换了语音输入模式
        if (status && !('active' in status)) {
            refreshVoiceRuntimeSettings().then(() => {
                if (status.success && isLocalSttMode() && !isLocalHoldInProgress()) {
                    renderLocalHoldReady();
                }
            });
        }
        if (isLocalHoldInProgress()) return;
        applyNativeCapturePresentation(status?.active === true);
        renderVoiceInputShortcutStatus(status, status?.active === true ? 'active' : null);
        if (status?.success) return;
        const error = status?.error || '语音输入快捷键注册失败';
        console.warn('[VoiceChat] Voice input shortcut unavailable:', error);
        if (inputMode === 'text') {
            messageInput.placeholder = `快捷键不可用：${error}`;
        }
    });

    window.electronAPI.onVoiceInputCapturedText?.((payload) => {
        const text = String(payload?.text || '').trim();
        applyNativeCapturePresentation(false);
        if (!text) return;
        submitVoiceText(text);
    });

    const sendMessage = async (messageContent, { onAccepted = () => {}, deadline, preserveDraft = false } = {}) => {
        const text = messageContent.trim();
        if (!text || closing || !ready || !connected || !agentConfig) throw new Error('正式语音会话尚未连接');
        if (sendStarting || currentReply) throw new Error('上一条语音回复仍在进行');
        sendStarting = true;
        const sendEpoch = connectionEpoch;
        bufferedEvents = [];
        bufferOverflow = false;
        updateComposer();
        stopAudio();
        try {
            const result = await voiceCore({ action: 'send', text, deadline });
            const workId = result?.serverSession?.executionId;
            if (!result?.core || !workId) throw new Error('未收到正式回执');
            onAccepted();
            if (closing) return;
            if (!preserveDraft && messageInput.value.trim() === text) messageInput.value = '';
            const messageId = result.replyId;
            const active = ['queued', 'running', 'waiting_approval', 'cancelling'].includes(result.workState);
            const bufferedCompletion = !result.recovered && result.workState === 'completed'
                && bufferedEvents.some(event => event.type === 'work_state' &&
                    event.data?.workId === workId && event.data.status === 'completed');
            if (active || bufferedCompletion) {
                currentReply = { workId, messageId, text: '' };
                activeStreamingMessageId = messageId;
                if (connected && sendEpoch === connectionEpoch && !result.recovered && !bufferOverflow) {
                    audibleReply = messageId;
                    speech.begin({ id: messageId, streamOperationId: workId });
                }
                for (const event of bufferedEvents) acceptReplyEvent(event);
            }
            previewReply();
        } catch (error) {
            if (!closing) showCoreNotice('发送未确认，草稿保留：' + error.message);
            throw error;
        } finally {
            sendStarting = false;
            bufferedEvents = [];
            updateComposer();
            void refreshHistory();
        }
    };

    const disposePetSend = window.electronAPI.onVoiceChatDeskPetSend?.(async (request = {}) => {
        const { requestId, text, deadline } = request;
        const reply = result => window.electronAPI.voiceChatDeskPetResult?.({ requestId, ...result });
        if (typeof requestId !== 'string' || typeof text !== 'string') return;
        if (!Number.isFinite(deadline) || Date.now() > deadline) {
            reply({ success: false, error: '消息投递已过期，请重新发送' });
            return;
        }
        let accepted = false;
        try {
            await sendMessage(text, { deadline, preserveDraft: true, onAccepted: () => { accepted = true; reply({ success: true }); } });
        } catch (error) {
            if (!accepted) reply({ success: false, error: error.message });
            console.error('[VoiceChat] 桌宠消息发送失败：', error);
        }
    });
    const disposePetInterrupt = window.electronAPI.onVoiceChatDeskPetInterrupt?.(payload => {
        interruptActiveVoiceRequest(payload?.messageId).catch(error => console.warn('[VoiceChat]', error));
    });
    window.addEventListener('pagehide', () => {
        disposeCoreEvent?.();
        disposePetSend?.();
        disposePetInterrupt?.();
        disposeVoice();
    }, { once: true });

    function playTTS(text, msgId, streamOptions = {}) {
        if (!text || audibleReply !== msgId || closing) return;

        if (!agentConfig.ttsVoicePrimary || agentConfig.ttsVoicePrimary === "") {
            console.warn(`[VoiceChat] TTS voice not configured for this agent. Skipping TTS for message ${msgId}`);
            return;
        }

        console.log(`[VoiceChat] Requesting TTS for message ${msgId}`, {
            voiceMode: globalSettings.voiceMode || 'local',
            networkProviderUrl: globalSettings.voiceNetworkSettings?.providerUrl || '',
            localSovitsUrl: globalSettings.voiceLocalSettings?.sovitsUrl || ''
        });
        window.electronAPI.sovitsSpeak({
            ...streamOptions,
            text: text,
            voice: agentConfig.ttsVoicePrimary,
            speed: agentConfig.ttsSpeed,
            msgId: msgId,
            ttsRegex: agentConfig.ttsRegexPrimary,
            directorPrompts: agentConfig.ttsDirectorPrompts,
            voiceSecondary: agentConfig.ttsVoiceSecondary,
            ttsRegexSecondary: agentConfig.ttsRegexSecondary
        });
    }

    // Listen for theme updates from the main process
    window.electronAPI.onThemeUpdated((theme) => {
        console.log(`[VoiceChat Window] Theme updated to: ${theme}`);
        document.body.classList.toggle('light-theme', theme === 'light');
        document.body.classList.toggle('dark-theme', theme !== 'light');
    });

});
