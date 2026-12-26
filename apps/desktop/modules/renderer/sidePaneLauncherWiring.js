/* Compose the current assistant profile and the app/recommendation sources. */
import { createEmotionDirector } from '../emotion/emotionDirector.js';
import { hasPortraitVariants } from '../emotion/portraitVariants.js';
import { createAgentEmotionFeed } from './agentEmotionFeed.js';
import { PORTRAIT_EXPRESSIONS_ENABLED, visiblePortraits } from '../ui-system/side-pane/portrait-features.js';

export function createSidePaneLauncherWiring({ doc, win, chatAPI, chatManager, uiHelper, selectedItemRef, controller, workbench }) {
    const owners = [];
    let disposed = false;
    const subscriptions = { add: owner => owners.push(owner) };
    // 新标签页顶部显示当前助手：点头像去设置页换头像（群组只显示），点名字直接改名
    const beginRename = item => {
        const api = chatAPI || win.electronAPI;
        const group = item.type === 'group';
        const get = group ? api?.getAgentGroupConfig : api?.getAgentConfig;
        const save = group ? api?.saveAgentGroupConfig : api?.saveAgentConfig;
        // Capture the version when the user opens the edit, not when they submit.
        const snapshot = Promise.resolve().then(async () => {
            const current = await get?.call(api, item.id);
            if (!current || current.error) return { error: current?.error || 'config-unavailable' };
            const base = current.__nativeSyncSharedBase;
            if (base && current.name !== item.name) return { error: 'SHARED_CONFIG_CONFLICT' };
            return { base };
        }).catch(error => ({ error: error.message || 'config-unavailable' }));

        return async name => {
            const { base, error } = await snapshot;
            if (disposed || typeof save !== 'function') return { error: 'unsupported' };
            const result = error ? { error } : await save.call(api, item.id, {
                name, ...(base ? { __nativeSyncSharedBase: base } : {}),
            });
            if (!result?.success) {
                const code = result?.error || 'save-failed';
                const pending = code === 'SHARED_CONFIG_PENDING_CONFIRMATION';
                const conflict = code === 'SHARED_CONFIG_CONFLICT';
                const message = pending ? '名称保存结果待确认。请按 Enter 重试核对。'
                    : conflict ? '共享名称或配置已更新。请在共享配置中核对草稿。' : `改名失败: ${code}`;
                uiHelper?.showToastNotification?.(message, pending || conflict ? 'warning' : 'error');
                return { error: code, keepDraft: pending || conflict };
            }
            let current;
            try {
                current = await get.call(api, item.id);
            } catch (error) {
                console.warn('[SidePane] Failed to read saved name:', error);
            }
            if (!current || current.error || typeof current.name !== 'string' || result.refreshError) {
                uiHelper?.showToastNotification?.('名称已保存，本机配置尚未刷新。', 'warning');
            }
            // An old receipt can be replayed after a peer's next accepted edit.
            const displayName = current?.name || item.name;
            const latest = selectedItemRef.get();
            if (latest?.id === item.id && latest.type === item.type) {
                const next = { ...latest, name: displayName };
                if (latest.config) next.config = { ...latest.config, name: displayName };
                selectedItemRef.set(next);
                const header = doc.getElementById('currentChatAgentName');
                if (header && item.name && !win.vcpChatHeader?.renameItem?.(item.name, displayName)
                    && header.textContent.includes(item.name)) {
                    header.textContent = header.textContent.replace(item.name, displayName);
                }
            }
            const [idField, nameField] = group ? ['editingGroupId', 'groupNameInput'] : ['editingAgentId', 'agentNameInput'];
            if (doc.getElementById(idField)?.value === item.id) {
                const input = doc.getElementById(nameField);
                // Preserve a different edit already present in the settings form.
                if (input?.value === item.name) input.value = displayName;
            }
            try {
                await win.itemListManager?.loadItems?.();
                controller.setLauncherProfileProvider(getLauncherProfile);
            } catch (error) {
                console.warn('[SidePane] Failed to refresh agent list after rename:', error);
            }
            return { ...result, displayName };
        };
    };
    // 立绘按助手现取：主进程只看 Agent 目录里有没有 portrait 图。查过的助手记住结果，切回来马上就是立绘、
    // 不先闪一下圆头像；每次选中或回到新标签页时后台再查一次（距上次查过 1 秒以上），换了或删了立绘文件也能跟上。
    // 设置里改了立绘时 force：不等间隔、不管正在进行的查询，后发的查询为准
    const portraitCache = new Map();
    const PORTRAIT_RECHECK_MS = 1000;
    const loadPortraits = (item, { refresh = false, force = false } = {}) => {
        const id = item?.type === 'agent' ? item.id : null;
        const api = chatAPI || win.electronAPI;
        if (!id || typeof api?.getAgentPortraits !== 'function') return;
        const entry = portraitCache.get(id) || { portraits: null, known: false, loading: null, checkedAt: 0 };
        portraitCache.set(id, entry);
        if (!force && (entry.loading || (entry.known && (!refresh || Date.now() - entry.checkedAt < PORTRAIT_RECHECK_MS)))) return;
        const loading = Promise.resolve(api.getAgentPortraits(id)).then((portraits) => {
            if (disposed || entry.loading !== loading) return;
            const next = portraits?.default ? portraits : null;
            const changed = JSON.stringify(next) !== JSON.stringify(entry.portraits);
            Object.assign(entry, { portraits: next, known: true, checkedAt: Date.now() });
            if (changed && selectedItemRef.get()?.id === id) controller.setLauncherProfileProvider(getLauncherProfile);
        }).catch((error) => {
            console.warn('[SidePane] Failed to read agent portraits:', error);
        }).finally(() => {
            if (entry.loading === loading) entry.loading = null;
        });
        entry.loading = loading;
    };
    const getLauncherProfile = () => {
        const item = selectedItemRef.get();
        if (!item?.id) return null;
        loadPortraits(item, { refresh: true });
        return {
            name: item.name || '',
            avatarUrl: item.avatarUrl || '',
            portraits: item.type === 'agent' ? visiblePortraits(portraitCache.get(item.id)?.portraits) : null,
            portraitDisplay: item.config?.portraitDisplay ?? item.portraitDisplay ?? null,
            onEditAvatar: item.type === 'agent' ? () => {
                win.uiManager?.switchToTab?.('settings');
                doc.getElementById('agentAvatarInput')?.click();
            } : null,
            ownerKey: item.type + ':' + item.id,
            beginRename: item.type === 'agent' || item.type === 'group' ? () => beginRename(item) : null
        };
    };
    // 差分立绘：当前助手有情绪或状态立绘时，跟着它的回复换图。情绪源只看这个助手的流，
    // 换了助手就清空回到默认立绘；没有差分的助手完全不读流。差分暂时关着（portrait-features.js），
    // 这时立绘不跟情绪换
    const emotionDirector = createEmotionDirector({
        onFrame: frame => { if (PORTRAIT_EXPRESSIONS_ENABLED) controller.setLauncherPortraitFrame?.(frame); },
    });
    let emotionAgentId = null;
    // 回复的情绪过去以后回到这个助手的长期心情（主进程按聊天记着，其他助手形象用的是同一份）
    const moodApi = chatAPI || win.electronAPI;
    let moodSeq = 0;
    const applyMood = (mood) => {
        if (disposed || !mood?.agentId || mood.agentId !== emotionAgentId) return;
        // 先发的查询晚到时不能盖掉已经推过来的新心情；按主进程的广播序号比（系统时间可能被往回调）
        const seq = Number(mood.seq) || 0;
        if (seq < moodSeq) return;
        moodSeq = seq;
        emotionDirector.setBaseline(mood);
    };
    const syncEmotionAgent = () => {
        const item = selectedItemRef.get();
        const id = item?.type === 'agent' ? item.id : null;
        if (id === emotionAgentId) return;
        emotionAgentId = id;
        moodSeq = 0;
        emotionDirector.reset();
        if (id && typeof moodApi?.getAgentMood === 'function') {
            Promise.resolve(moodApi.getAgentMood(id)).then(applyMood).catch((error) => {
                console.warn('[SidePane] Failed to read agent mood:', error);
            });
        }
    };
    if (typeof moodApi?.onAgentMoodChanged === 'function') {
        const unbindMood = moodApi.onAgentMoodChanged(applyMood);
        if (typeof unbindMood === 'function') subscriptions.add({ dispose: unbindMood });
        else if (unbindMood?.dispose) subscriptions.add(unbindMood);
    }
    const emotionFeed = createAgentEmotionFeed({
        chatAPI: chatAPI || win.electronAPI,
        director: emotionDirector,
        getAgentId: () => emotionAgentId,
        isActive: () => PORTRAIT_EXPRESSIONS_ENABLED && hasPortraitVariants(portraitCache.get(emotionAgentId)?.portraits),
    });
    subscriptions.add(emotionFeed);
    subscriptions.add({ dispose: () => emotionDirector.dispose() });

    syncEmotionAgent();
    controller.setLauncherProfileProvider(getLauncherProfile);
    const unbindLauncherProfile = chatManager?.onSelectionChange?.(() => {
        syncEmotionAgent();
        loadPortraits(selectedItemRef.get(), { refresh: true });
        controller.setLauncherProfileProvider(getLauncherProfile);
    });
    if (unbindLauncherProfile) subscriptions.add({ dispose: unbindLauncherProfile });
    // 助手设置里改了立绘（文件或焦点、高度）：当前助手就重新取一次再重画
    const onPortraitChanged = (event) => {
        const item = selectedItemRef.get();
        if (!item?.id || event?.detail?.agentId !== item.id) return;
        loadPortraits(item, { force: true });
        controller.setLauncherProfileProvider(getLauncherProfile);
    };
    win.addEventListener?.('vcp-agent-portrait-changed', onPortraitChanged);
    subscriptions.add({ dispose: () => win.removeEventListener?.('vcp-agent-portrait-changed', onPortraitChanged) });

    const mijiaKind = 'mijia';
    const openMijiaTab = async () => {
        controller.setVisible(true);
        return controller.openTab({ kind: mijiaKind, id: 'side-pane-mijia', title: '米家',
            scopeMode: 'global', closable: true });
    };
    const unregisterMijia = controller.registerTabType({
        kind: mijiaKind, label: '米家', icon: 'home', searchHint: '米家 智能家居 设备',
        load: async () => {
            const { mountMijiaPanel } = await import('../../Mijiamodules/panel.js');
            return {
                mountTab(_tab, view) {
                    return mountMijiaPanel(view, chatAPI || win.electronAPI);
                },
            };
        },
    });
    subscriptions.add({ dispose: unregisterMijia });

    // 「应用」列表复用托盘目录，米家在右侧工作区内打开。
    // 应用页和「推荐」各自一套动态图标，重画一处不会把另一处的画布停掉
    const createLauncherIconSet = () => {
        let icons = null;
        return {
            reset() {
                icons?.dispose?.();
                icons = null;
                const Icons = win.VCPNextShell?.LaunchpadIcons;
                if (!Icons) return;
                try {
                    icons = new Icons({ document: doc });
                    icons.setActive(true);
                } catch (error) {
                    console.warn('[SidePane] Failed to create launcher icons:', error);
                    icons = null;
                }
            },
            mount: (key, fallbackSvg) => (button, host) => {
                if (fallbackSvg) host.innerHTML = fallbackSvg;
                icons?.attach?.(button, host, key);
            },
            dispose() {
                icons?.dispose?.();
                icons = null;
            }
        };
    };
    const toLauncherApp = (app, iconSet) => {
        const shell = win.VCPNextShellController;
        const tray = win.trayManager;
        const inSidePane = app.action === 'open-mijia-window';
        return {
            id: app.id,
            label: app.name,
            title: inSidePane ? `${app.name}（在右侧栏打开）`
                : app.embed ? `${app.name}（在标签页中打开）` : `${app.name}（在独立窗口中打开）`,
            mountIcon: iconSet.mount(app.icon, tray?.getIcon?.(app.icon) || ''),
            open: inSidePane ? openMijiaTab
                : () => (app.embed && shell?.openEmbeddedApp ? shell.openEmbeddedApp(app) : tray?.launchApp?.(app)),
        };
    };
    const appIcons = createLauncherIconSet();
    const getLauncherApps = () => {
        const shell = win.VCPNextShellController;
        appIcons.reset();
        const external = (win.trayManager?.getApps?.() || [])
            .filter(app => app.id !== 'vchat-app-main')
            .map(app => toLauncherApp(app, appIcons));
        const internal = (win.nextUiApps?.list?.() || []).filter(app => app.discoverable !== false).map(app => ({
            id: `internal:${app.id}`,
            label: app.title,
            title: app.title,
            mountIcon: appIcons.mount(app.id === 'ui-component-library' ? 'widgets' : app.launchpadIcon, app.iconSvg || ''),
            open: () => shell?.openInternalApp?.(app.id),
        }));
        // Keep the native task app and its embed/window policy intact. This
        // neighbouring entry opens a renderer-owned pane, never a utility IPC.
        if (workbench) {
            const taskIndex = external.findIndex(app => app.id === 'vchat-app-task');
            external.splice(taskIndex < 0 ? external.length : taskIndex + 1, 0, {
                id: 'r3-responsibilities', label: workbench.title, title: workbench.title + '（在右侧栏打开）',
                mountIcon: (_button, host) => {
                    const icon = doc.createElement('span');
                    icon.className = 'vcp-ui-icon';
                    icon.setAttribute('aria-hidden','true');
                    icon.textContent = 'fact_check';
                    host.append(icon);
                },
                open: workbench.open
            });
        }
        return [...external, ...internal];
    };
    // 工具页下方的「推荐」：托盘的常用应用（最多 4 个，一排放得下），齿轮里改
    const RECOMMENDED_LIMIT = 4;
    const recommendedIcons = createLauncherIconSet();
    const getLauncherRecommended = () => {
        const tray = win.trayManager;
        recommendedIcons.reset();
        const apps = new Map((tray?.getApps?.() || []).map(app => [app.id, app]));
        return (tray?.getPinnedAppIds?.() || [])
            .map(id => apps.get(id))
            .filter(app => app && app.id !== 'vchat-app-main')
            .slice(0, RECOMMENDED_LIMIT)
            .map(app => toLauncherApp(app, recommendedIcons));
    };
    if (win.trayManager?.getApps) {
        controller.setLauncherAppsProvider(getLauncherApps);
        controller.setLauncherRecommendedProvider(getLauncherRecommended, {
            onSettings: win.trayManager.openSettings ? () => win.trayManager.openSettings() : null
        });
        const unbindPinned = win.trayManager.onPinnedChange?.(() => controller.refreshLauncherRecommended());
        if (unbindPinned) subscriptions.add({ dispose: unbindPinned });
        subscriptions.add({ dispose: () => appIcons.dispose() });
        subscriptions.add({ dispose: () => recommendedIcons.dispose() });
    }

    return Object.freeze({
        dispose() {
            disposed = true;
            owners.splice(0).forEach(owner => owner.dispose?.());
        }
    });
}
