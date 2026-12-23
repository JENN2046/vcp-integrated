// Tavernmodules/tavern-manager.js
// 高级回复 (VCPChatTarven) - 渲染端管理器
// 提供两个 UI:
//   1. 高级回复浮窗（依附在发送按钮附近）：开关每条规则
//   2. 规则管理模态窗：增删改查规则

(function () {
    'use strict';

    const TYPE_LABELS = {
        system_suffix: '系统提示词',
        user_suffix: '用户消息',
        context_inject: '上下文注入'
    };

    const SCOPE_LABELS = {
        global: '全局',
        agent: '单聊',
        group: '群聊'
    };

    function getApi(savingEditor) {
        const api = window.chatAPI || window.electronAPI;
        return savingEditor?.ruleSaveApi?.(api, savingEditor.store, savingEditor.overrideContext) ?? api;
    }

    function escapeHtml(s) {
        if (s == null) return '';
        return String(s).replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        })[ch]);
    }

    function makeIconBtn(svgPath, title) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tavern-icon-btn';
        btn.title = title || '';
        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${svgPath}</svg>`;
        return btn;
    }

    const TavernManager = {
        store: { version: 1, rules: [] },
        popoverEl: null,
        popoverAnchorEl: null,
        modalEl: null,
        selectedRuleId: null,
        _outsideClickHandler: null,

        async init() {
            await this.loadStore();
            // 监听全局点击关闭浮窗
            this._outsideClickHandler = (e) => {
                if (!this.popoverEl) return;
                if (this.popoverEl.contains(e.target)) return;
                if (this.popoverAnchorEl?.contains(e.target)) return;
                this.hidePopover();
            };
            console.log('[TavernManager] Initialized.');
        },

        async loadStore() {
            if (this.coreRuleSavePending || this.popoverEl?.ruleWrites) return;
            this.ruleReadError = null;
            this.coreRuleWriteError = null;
            const api = getApi();
            if (!api?.tavernGetRules) {
                console.warn('[TavernManager] tavernGetRules API not available.');
                this.store = { version: 1, rules: [] };
                return;
            }
            try {
                const result = await api.tavernGetRules();
                if (result && result.success && result.store) {
                    this.store = result.store;
                } else {
                    this.ruleReadError = result?.error || 'RULE_READ_FAILED';
                    this.store = result?.store || { version: 1, rules: [] };
                }
            } catch (error) {
                console.error('[TavernManager] Failed to load tavern rules:', error);
                this.ruleReadError = error.message || 'RULE_READ_FAILED';
                this.store = { version: 1, rules: [] };
            }
        },

        ruleAccessMessage() {
            if (this.ruleReadError) return '规则读取失败，请重新打开：' + this.ruleReadError;
            const state = this.store.__coreRuleState;
            if (!state || state.editable) return '';
            if (state.reason === 'CORE_WORKSPACE_FORBIDDEN') return '当前设备没有 Core 配置权限，不能读取或编辑高级规则正文。';
            if (state.reason === 'CORE_RULE_AUTHORING_UNINITIALIZED') return 'Core 高级规则尚未完成初始化，未发布的本地规则不会生效。';
            return 'Core 规则权威暂不可用，请重新打开。';
        },

        reportCoreRuleFailure(error) {
            if (!this.store.__coreRuleState) return;
            this.coreRuleWriteError = error || 'CORE_RULE_SAVE_UNCONFIRMED';
            const message = this.coreRuleWriteError === 'CORE_RULE_AUTHORING_CONFLICT'
                ? '规则版本已变化，当前编辑未发布。请先保留草稿，再重新打开规则面板。'
                : this.coreRuleWriteError === 'CORE_RULE_SAVE_UNCONFIRMED'
                    ? '规则保存结果未确认。请重新打开面板核对 Core 状态，不要重复提交。'
                    : '规则编辑未获确认：' + this.coreRuleWriteError;
            window.uiHelperFunctions?.showToastNotification?.(message, 'warning');
            const status = this.modalEl?.querySelector('[data-role="core-rule-write-status"]');
            if (status) { status.hidden = false; status.textContent = message; }
        },

        async saveStore(fcSettings) {
            const api = getApi(this);
            if (!api?.tavernSaveRules) return { success: false, error: 'API unavailable' };
            if (this.ruleAccessMessage()) return { success: false, error: 'CORE_RULE_READ_ONLY' };
            const draft = this.store, managed = Boolean(draft.__coreRuleState);
            if (managed && this.coreRuleWriteError) return { success: false, error: 'CORE_RULE_REOPEN_REQUIRED' };
            if (managed && this.coreRuleSavePending) return { success: false, error: 'CORE_CONFIGURATION_BUSY' };
            const pending = managed ? {} : null;
            if (pending) this.coreRuleSavePending = pending;
            try {
                const payload = fcSettings && managed
                    ? {__coreRuleBase:draft.__coreRuleBase, __hostedNativeFc:fcSettings}
                    : managed ? JSON.parse(JSON.stringify(draft)) : draft;
                let result = await api.tavernSaveRules(payload);
                if (managed && result?.success && (!result.store?.__coreRuleBase || !result.store.__coreRuleState?.editable)) {
                    result = { success: false, error: 'CORE_RULE_SAVE_UNCONFIRMED' };
                }
                if (this.store === draft || !managed) {
                    if (result?.success && result.store) this.store = result.store;
                    else if (managed) this.reportCoreRuleFailure(result?.error);
                }
                return result;
            } catch (error) {
                console.error('[TavernManager] Failed to save tavern rules:', error);
                if (this.store === draft) this.reportCoreRuleFailure(error.message);
                return { success: false, error: error.message };
            } finally {
                if (pending && this.coreRuleSavePending === pending) this.coreRuleSavePending = null;
            }
        },

        // ====================== Popover ======================
        getConversationOwner() {
            const value = window.VCPStateChannels?.get?.('conversation.current')?.get?.();
            return value?.itemId && ['agent', 'group'].includes(value.itemType)
                ? { type: value.itemType, id: value.itemId } : null;
        },

        // Read on demand so a closed panel costs nothing and a pending choice settles first.
        async notifyRulesChanged(readContext) {
            const popover = this.popoverEl;
            if (!popover || !this.overrideOwner) return;
            const retry = () => this.notifyRulesChanged(readContext);
            popover.refreshRules = retry;
            if (popover.ruleWrites) return;
            const next = await readContext(this.overrideOwner, this.overrideContext);
            if (this.popoverEl !== popover || popover.refreshRules !== retry || popover.ruleWrites) return;
            popover.refreshRules = null;
            if (!next) return;
            const body = popover.querySelector('.tavern-popover-body');
            const scrollTop = body.scrollTop;
            const focused = document.activeElement?.closest('.tavern-rule-row');
            const focusKey = body.contains(focused) ? focused?.dataset.overrideKey : null;
            this.overrideContext = next;
            this.store = { ...this.store, rules: next.rules };
            this._renderPopoverList(popover.querySelector('.tavern-popover-search-input')?.value || '');
            body.scrollTop = scrollTop;
            if (focusKey) {
                const row = [...body.querySelectorAll('.tavern-rule-row')].find(n => n.dataset.overrideKey === focusKey);
                row?.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
            }
        },

        async togglePopover(anchorEl) {
            if (this.coreRuleSavePending || this.popoverEl?.ruleWrites) return;
            if (this.popoverEl) {
                const sameAnchor = !anchorEl || anchorEl === this.popoverAnchorEl;
                this.hidePopover();
                // 同一入口再次触发 = 关闭；换了入口（加号 ↔ 发送按钮）则在新的一侧重新打开
                if (sameAnchor) return;
            }
            const owner = this.getConversationOwner();
            await this.loadStore();
            this.overrideContext = null;
            this.overrideOwner = owner;
            if (owner && !this.ruleAccessMessage() && getApi()?.resolveConversationContext) {
                const snapshot = await getApi().resolveConversationContext(owner);
                const current = this.getConversationOwner();
                if (current?.id !== owner.id || current?.type !== owner.type) return;
                if (!snapshot?.success) {
                    window.uiHelperFunctions?.showToastNotification?.(snapshot?.error || '读取覆盖失败', 'error');
                    return;
                }
                this.overrideContext = snapshot;
                this.store = { ...this.store, rules: snapshot.rules,
                    ...(snapshot.__coreRuleState && { __coreRuleState: snapshot.__coreRuleState,
                        __coreRuleBase: snapshot.__coreRuleBase }) };
            }
            this.showPopover(anchorEl);
        },

        showPopover(anchorEl) {
            this.hidePopover();
            const popover = document.createElement('div');
            popover.className = 'tavern-popover';
            popover.id = 'tavernPopover';
            popover.setAttribute('role', 'dialog');
            popover.setAttribute('aria-label', '高级回复');
            popover.innerHTML = `
                <div class="tavern-popover-header">
                    <span class="tavern-popover-title">${this.overrideOwner ? '高级回复 · 当前对象覆盖' : '高级回复 · 全局默认'}</span>
                    <div class="tavern-popover-actions">
                        <button type="button" class="tavern-icon-btn" data-action="close" title="关闭">
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                        </button>
                    </div>
                </div>
                <div class="tavern-popover-search">
                    <span class="tavern-popover-search-icon">
                        <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
                    </span>
                    <input type="text" class="tavern-popover-search-input" placeholder="搜索规则名称或标签..." spellcheck="false" autocomplete="off">
                    <button type="button" class="tavern-popover-search-clear" title="清空搜索" aria-label="清空搜索">×</button>
                </div>
                <div class="tavern-popover-runtime" hidden></div>
                <div class="tavern-popover-body"></div>
                <div class="tavern-popover-footer">
                    <span>开启的规则将用于下一次回复</span>
                    <button type="button" data-action="manage">管理规则</button>
                </div>
            `;
            document.body.appendChild(popover);
            this.popoverEl = popover;
            this.popoverAnchorEl = anchorEl || null;
            this.popoverAnchorEl?.setAttribute('aria-expanded', 'true');
            this.popoverAnchorEl?.setAttribute('aria-controls', 'tavernPopover');

            const searchInput = popover.querySelector('.tavern-popover-search-input');
            const clearBtn = popover.querySelector('.tavern-popover-search-clear');
            searchInput.addEventListener('input', () => {
                const val = searchInput.value;
                clearBtn.style.display = val ? 'inline-flex' : 'none';
                this._renderPopoverList(val);
            });
            clearBtn.addEventListener('click', () => {
                searchInput.value = '';
                clearBtn.style.display = 'none';
                searchInput.focus();
                this._renderPopoverList('');
            });
            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    if (searchInput.value) {
                        e.stopPropagation();
                        searchInput.value = '';
                        clearBtn.style.display = 'none';
                        this._renderPopoverList('');
                    }
                }
            });

            this._renderPopoverList();

            // 按钮负责触发，整个输入框负责定位和宽度。
            this._positionPopover(anchorEl);
            this._repositionPopover = () => this._positionPopover(this.popoverAnchorEl);
            window.addEventListener('resize', this._repositionPopover);
            const composer = anchorEl?.closest('.chat-input-card');
            if (composer && typeof ResizeObserver !== 'undefined') {
                this._composerResizeObserver = new ResizeObserver(this._repositionPopover);
                this._composerResizeObserver.observe(composer);
            }

            // 事件
            popover.querySelector('[data-action="close"]').addEventListener('click', () => this.hidePopover());
            popover.querySelector('[data-action="manage"]').addEventListener('click', () => {
                this.hidePopover();
                this.openManagerModal();
            });

            // 延迟挂载外部点击监听，避免立刻被自己触发
            setTimeout(() => {
                document.addEventListener('mousedown', this._outsideClickHandler, true);
            }, 0);
        },

        hidePopover() {
            if (this._repositionPopover) {
                window.removeEventListener('resize', this._repositionPopover);
                this._repositionPopover = null;
            }
            this._composerResizeObserver?.disconnect();
            this._composerResizeObserver = null;
            if (this.popoverAnchorEl) {
                this.popoverAnchorEl.setAttribute('aria-expanded', 'false');
                this.popoverAnchorEl.removeAttribute('aria-controls');
                this.popoverAnchorEl = null;
            }
            if (this.popoverEl) {
                this.popoverEl.remove();
                this.popoverEl = null;
            }
            document.removeEventListener('mousedown', this._outsideClickHandler, true);
        },

        _positionPopover(anchorEl) {
            if (!this.popoverEl) return;
            const popover = this.popoverEl;
            const viewportMargin = 8;
            const composerGap = 4;
            // 半宽模式下的最小宽度，避免窄窗口里标签被挤没
            const minHalfWidth = 320;
            const composer = anchorEl?.closest('.chat-input-card') || anchorEl;
            const rect = composer?.getBoundingClientRect();
            if (rect) {
                // 根据触发按钮位于输入框的左/右半边，决定浮窗贴左还是贴右
                const anchorRect = anchorEl?.getBoundingClientRect();
                const alignRight = !!anchorRect
                    && (anchorRect.left + anchorRect.width / 2) > (rect.left + rect.width / 2);
                popover.classList.toggle('tavern-popover--right', alignRight);

                const maxWidth = Math.min(rect.width, window.innerWidth - viewportMargin * 2);
                const width = Math.min(maxWidth, Math.max(minHalfWidth, rect.width / 2));
                const availableHeight = Math.max(80, rect.top - viewportMargin - composerGap);
                popover.style.width = `${width}px`;
                popover.style.maxHeight = `${availableHeight}px`;
                const top = Math.max(viewportMargin, rect.top - popover.offsetHeight - composerGap);
                const preferredLeft = alignRight ? rect.right - width : rect.left;
                const left = Math.max(viewportMargin, Math.min(preferredLeft, window.innerWidth - width - viewportMargin));
                popover.style.top = `${top}px`;
                popover.style.left = `${left}px`;
            } else {
                popover.style.right = '20px';
                popover.style.bottom = '80px';
            }
        },

        _renderPopoverList(query = '') {
            if (!this.popoverEl) return;
            const body = this.popoverEl.querySelector('.tavern-popover-body');
            const slot = this.popoverEl.querySelector('.tavern-popover-runtime');
            if (slot) { slot.hidden = true; slot.innerHTML = ''; }
            const accessMessage = this.ruleAccessMessage();
            if (accessMessage) {
                body.innerHTML = '<div class="tavern-popover-empty">' + escapeHtml(accessMessage) + '</div>';
                return;
            }
            const rules = this.store.rules || [];
            if (rules.length === 0) {
                body.innerHTML = `
                    <div class="tavern-popover-empty">
                        <div>还没有任何规则</div>
                        <button type="button" data-action="open-manage">添加第一条规则</button>
                    </div>
                `;
                const openBtn = body.querySelector('[data-action="open-manage"]');
                if (openBtn) openBtn.addEventListener('click', () => {
                    this.hidePopover();
                    this.openManagerModal();
                });
                return;
            }

            const q = (query || '').trim().toLowerCase();
            const filteredRules = rules.filter(rule => {
                if (!q) return true;
                const name = (rule.name || '').toLowerCase();
                const typeText = (rule.runtimeSwitch ? '请求开关' : TYPE_LABELS[rule.type] || rule.type || '').toLowerCase();
                const scopeText = (SCOPE_LABELS[rule.scope || 'global'] || rule.scope || '').toLowerCase();
                const builtinText = rule.isBuiltin ? '官方预置' : '';
                return name.includes(q) || typeText.includes(q) || scopeText.includes(q) || builtinText.includes(q);
            });

            if (filteredRules.length === 0) {
                body.innerHTML = `
                    <div class="tavern-popover-empty">
                        <div>未找到匹配的规则</div>
                    </div>
                `;
                return;
            }

            // 仅排序过滤后的显示副本，不改变存储及规则执行顺序。
            // 与开关保持一致：只有 enabled === false 才视为关闭；同组保留原顺序。
            filteredRules.sort((a, b) => Number(a.enabled === false) - Number(b.enabled === false));

            body.innerHTML = '';
            filteredRules.forEach(rule => {
                // 仅捕获 ID;saveStore 后 this.store 会被整体替换,
                // 闭包里直接持有 rule 引用会指向"游魂对象",改了也不会被持久化
                const ruleId = rule.id;
                const row = document.createElement('div');
                row.className = rule.runtimeSwitch ? 'tavern-rule-row tavern-runtime-row' : 'tavern-rule-row';
                const container = rule.runtimeSwitch && slot ? slot : body;
                if (rule.runtimeSwitch && slot) slot.hidden = false;
                row.setAttribute('role', 'option');
                row.setAttribute('data-rule-id', ruleId);
                const typeTagClass = rule.type === 'system_suffix' ? 'tag-system'
                                    : rule.type === 'user_suffix' ? 'tag-user' : 'tag-context';
                const scopeTagClass = `tag-scope-${rule.scope || 'global'}`;
                row.innerHTML = `
                    <div class="tavern-rule-info">
                        <span class="tavern-rule-name" title="${escapeHtml(rule.name || '未命名规则')}">${escapeHtml(rule.name || '未命名规则')}</span>
                        <div class="tavern-rule-meta">
                            <span class="tavern-rule-tag ${typeTagClass}">${rule.runtimeSwitch ? '请求开关' : (TYPE_LABELS[rule.type] || rule.type)}</span>
                            <span class="tavern-rule-tag ${scopeTagClass}">${SCOPE_LABELS[rule.scope || 'global']}</span>
                            ${rule.type === 'context_inject' ? `<span class="tavern-rule-tag">${rule.role === 'assistant' ? 'AI' : '用户'} · 深度 ${rule.depth || 0}</span>` : ''}
                            ${rule.isBuiltin ? '<span class="tavern-rule-tag tag-builtin">官方预置</span>' : ''}
                        </div>
                    </div>
                    <label class="tavern-switch">
                        <input type="checkbox" ${rule.enabled !== false ? 'checked' : ''}>
                        <span class="tavern-slider"></span>
                    </label>
                `;
                const checkbox = row.querySelector('input[type="checkbox"]');
                if (this.overrideOwner) {
                    row.dataset.overrideKey = rule.overrideKey;
                    row.querySelector('.tavern-switch').remove();
                    const capsule = document.createElement('div');
                    capsule.className = 'tavern-override-capsule';
                    capsule.setAttribute('role', 'radiogroup');
                    capsule.setAttribute('aria-label', `${rule.name || '规则'}的局部覆盖`);
                    const values = ['inherit', 'true', 'false'];
                    const labels = ['全局', '开启', '关闭'];
                    let selected = rule.overrideEnabled == null ? 'inherit' : String(rule.overrideEnabled);
                    let busy = false;
                    const buttons = values.map((value, index) => {
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.className = 'tavern-override-segment';
                        button.dataset.value = value;
                        button.setAttribute('role', 'radio');
                        button.textContent = labels[index];
                        button.title = index === 0
                            ? `跟随全局：当前${rule.globalEnabled ? '开启' : '关闭'}`
                            : `仅当前对象${labels[index]}`;
                        capsule.appendChild(button);
                        return button;
                    });
                    const paint = value => {
                        capsule.dataset.value = value;
                        capsule.dataset.globalEnabled = String(rule.globalEnabled === true);
                        buttons[0].title = `全局当前${rule.globalEnabled ? '开启' : '关闭'}；` +
                            (value === 'inherit' ? '再次点击切换全局开关，影响所有跟随者' : '点击切换为跟随全局，不修改全局开关');
                        buttons[0].setAttribute('aria-label', buttons[0].title);
                        capsule.style.setProperty('--segment-index', values.indexOf(value));
                        buttons.forEach((button, index) => {
                            const checked = values[index] === value;
                            button.setAttribute('aria-checked', String(checked));
                            button.tabIndex = checked ? 0 : -1;
                        });
                    };
                    const owner = { ...this.overrideOwner };
                    const choose = async (value, activate = false) => {
                        const toggleGlobal = activate && value === 'inherit' && selected === 'inherit';
                        if (busy || value === selected && !toggleGlobal) return;
                        if (this.store.__coreRuleState && (this.coreRuleWriteError || this.popoverEl.ruleWrites)) return;
                        const popover = this.popoverEl;
                        let acceptedCoreContext = null;
                        popover.ruleWrites = (popover.ruleWrites || 0) + 1;
                        busy = true;
                        paint(value);
                        capsule.setAttribute('aria-busy', 'true');
                        buttons.forEach(button => { button.setAttribute('aria-disabled', 'true'); });
                        try {
                            const result = toggleGlobal
                                ? await getApi(this).tavernToggleRuleEnabled(rule.overrideKey)
                                : await getApi(this).updateConversationOverride(owner, {
                                    kind: 'rule', key: rule.overrideKey,
                                    value: value === 'inherit' ? null : value === 'true',
                                });
                            if (this.popoverEl !== popover) return;
                            if (!result?.success) throw new Error(result?.error || '保存失败');
                            if (this.store.__coreRuleState) {
                                const context = toggleGlobal ? result.context : result;
                                if (!context?.__coreRuleBase || context.owner?.id !== owner.id || context.owner?.type !== owner.type ||
                                    !Array.isArray(context.rules)) throw new Error('CORE_RULE_SAVE_UNCONFIRMED');
                                acceptedCoreContext = context;
                                return;
                            }
                            if (toggleGlobal) {
                                const globalRule = result.store?.rules?.find(r =>
                                    `${r.source}:${r.id}` === rule.overrideKey);
                                if (!globalRule) throw new Error('全局规则回执缺失，请重新打开浮窗');
                                rule.globalEnabled = globalRule.enabled !== false;
                            }
                            selected = value;
                            rule.overrideEnabled = value === 'inherit' ? null : value === 'true';
                            rule.enabled = rule.overrideEnabled == null ? rule.globalEnabled : rule.overrideEnabled;
                            window.dispatchEvent(new CustomEvent('vcp-conversation-overrides-changed', { detail: { owner } }));
                        } catch (error) {
                            if (this.popoverEl === popover) this.reportCoreRuleFailure(error.message);
                            window.uiHelperFunctions?.showToastNotification?.(error.message, 'error');
                        } finally {
                            busy = false;
                            paint(selected);
                            capsule.removeAttribute('aria-busy');
                            buttons.forEach(button => { button.removeAttribute('aria-disabled'); });
                            if (capsule.contains(document.activeElement)) {
                                buttons[values.indexOf(selected)].focus();
                            }
                            if (!--popover.ruleWrites && this.popoverEl === popover) {
                                if (acceptedCoreContext) {
                                    this.overrideContext = acceptedCoreContext;
                                    this.store = { ...this.store, rules: acceptedCoreContext.rules,
                                        __coreRuleState: acceptedCoreContext.__coreRuleState,
                                        __coreRuleBase: acceptedCoreContext.__coreRuleBase };
                                    this._renderPopoverList(popover.querySelector('.tavern-popover-search-input')?.value || '');
                                    window.dispatchEvent(new CustomEvent('vcp-conversation-overrides-changed', { detail: { owner } }));
                                } else if (!this.coreRuleWriteError) {
                                    void popover.refreshRules?.();
                                }
                            }
                        }
                    };
                    buttons.forEach((button, index) => {
                        button.addEventListener('click', () => { void choose(values[index], true); });
                        button.addEventListener('keydown', event => {
                            if (busy) return;
                            let next;
                            if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % 3;
                            else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index + 2) % 3;
                            else if (event.key === 'Home') next = 0;
                            else if (event.key === 'End') next = 2;
                            else return;
                            event.preventDefault();
                            event.stopPropagation();
                            buttons[next].focus();
                            void choose(values[next]);
                        });
                    });
                    paint(selected);
                    row.appendChild(capsule);
                    container.appendChild(row);
                    return;
                }
                row.addEventListener('click', (e) => {
                    if (e.target.closest('.tavern-switch')) return;
                    checkbox.click();
                });
                checkbox.addEventListener('change', async () => {
                    // 防止快速连点引发的并发保存
                    if (checkbox.disabled) return;
                    const desired = checkbox.checked;
                    if (this.store.__coreRuleState && (this.coreRuleWriteError || this.popoverEl?.ruleWrites)) {
                        checkbox.checked = !desired;
                        return;
                    }
                    checkbox.disabled = true;
                    const popover = this.popoverEl;
                    if (this.store.__coreRuleState && popover) popover.ruleWrites = 1;
                    try {
                        const latestRule = (this.store.rules || []).find(r => r.id === ruleId);
                        if (!latestRule) {
                            // 规则已被外部删除,直接刷新一次列表
                            const currentQuery = this.popoverEl?.querySelector('.tavern-popover-search-input')?.value || '';
                            this._renderPopoverList(currentQuery);
                            return;
                        }
                        latestRule.enabled = desired;
                        const result = await this.saveStore(rule.runtimeSwitch ? {
                            scope:rule.scope, enabled:desired, description:rule.functionDescription
                        } : undefined);
                        if (!result || !result.success) {
                            // 保存失败时把开关回滚
                            checkbox.checked = !desired;
                            if (this.store.__coreRuleState) latestRule.enabled = !desired;
                            if (window.uiHelperFunctions?.showToastNotification) {
                                window.uiHelperFunctions.showToastNotification(
                                    `保存失败: ${result?.error || '未知错误'}`,
                                    'error'
                                );
                            }
                        }
                    } catch (err) {
                        checkbox.checked = !desired;
                        console.error('[TavernManager] toggle save failed:', err);
                    } finally {
                        checkbox.disabled = false;
                        if (popover) popover.ruleWrites = 0;
                    }
                });
                container.appendChild(row);
            });
        },

        // ====================== Manager Modal ======================
        async openManagerModal() {
            if (this.coreRuleSavePending || this.popoverEl?.ruleWrites) return;
            this.overrideOwner = null;
            this.overrideContext = null;
            await this.loadStore();
            this.selectedRuleId = (this.store.rules && this.store.rules[0]) ? this.store.rules[0].id : null;
            this._buildManagerModal();
        },

        _buildManagerModal() {
            // 移除旧的
            const existing = document.getElementById('tavernManagerModal');
            if (existing) existing.remove();

            const modal = document.createElement('div');
            modal.className = 'modal active';
            modal.id = 'tavernManagerModal';
            modal.innerHTML = `
                <div class="modal-content tavern-modal-content">
                    <span class="close-button" data-action="close">×</span>
                    <h2>高级回复 - 全局规则与默认启停</h2>
                    <div class="tavern-help-text" data-role="core-rule-write-status" hidden></div>
                    <div class="tavern-manager-layout">
                        <div class="tavern-manager-list-panel">
                            <div class="tavern-manager-list-toolbar">
                                <select data-role="new-type">
                                    <option value="system_suffix">系统提示词注入</option>
                                    <option value="user_suffix">用户消息注入</option>
                                    <option value="context_inject">上下文注入</option>
                                </select>
                                <button type="button" data-action="add">新建</button>
                            </div>
                            <div class="tavern-manager-list" data-role="list"></div>
                        </div>
                        <div class="tavern-manager-edit-panel" data-role="edit"></div>
                    </div>
                </div>
            `;
            document.body.appendChild(modal);
            this.modalEl = modal;
            if (this.ruleAccessMessage()) {
                modal.querySelector('[data-action="add"]').disabled = true;
                modal.querySelector('[data-role="new-type"]').disabled = true;
            }

            modal.querySelector('[data-action="close"]').addEventListener('click', () => this.closeManagerModal());
            modal.addEventListener('click', (e) => {
                if (e.target === modal) this.closeManagerModal();
            });
            modal.querySelector('[data-action="add"]').addEventListener('click', () => {
                const select = modal.querySelector('[data-role="new-type"]');
                this._addNewRule(select.value);
            });

            this._renderManagerList();
            this._renderManagerEditPanel();
        },

        closeManagerModal() {
            const zoomModal = document.getElementById('tavernContentZoomModal');
            if (zoomModal) {
                if (typeof zoomModal._closeModal === 'function') {
                    zoomModal._closeModal();
                } else {
                    zoomModal.remove();
                }
            }
            if (this.sortableInstance) {
                this.sortableInstance.destroy();
                this.sortableInstance = null;
            }
            if (this.modalEl) {
                this.modalEl.remove();
                this.modalEl = null;
            }
        },

        _renderManagerList() {
            if (!this.modalEl) return;
            const list = this.modalEl.querySelector('[data-role="list"]');
            
            // 销毁旧的 Sortable 实例以防内存泄漏和事件重复绑定
            if (this.sortableInstance) {
                this.sortableInstance.destroy();
                this.sortableInstance = null;
            }

            const rules = this.store.rules || [];
            list.innerHTML = '';
            const accessMessage = this.ruleAccessMessage();
            if (accessMessage) {
                list.textContent = accessMessage;
                return;
            }
            if (rules.length === 0) {
                list.innerHTML = `<div style="padding:14px;color:var(--secondary-text);text-align:center;font-size:12px;">尚无规则</div>`;
                return;
            }
            rules.forEach(rule => {
                const item = document.createElement('div');
                item.className = 'tavern-manager-list-item';
                if (rule.runtimeSwitch) item.classList.add('tavern-runtime-rule');
                item.setAttribute('data-id', rule.id);
                if (rule.id === this.selectedRuleId) item.classList.add('selected');
                if (rule.enabled === false) item.classList.add('disabled');
                const typeTagClass = rule.type === 'system_suffix' ? 'tag-system'
                                    : rule.type === 'user_suffix' ? 'tag-user' : 'tag-context';
                item.innerHTML = `
                    <span class="tavern-rule-tag ${typeTagClass}" style="flex-shrink:0;">${rule.runtimeSwitch ? '请求开关' : (TYPE_LABELS[rule.type] || rule.type)}</span>
                    ${rule.isBuiltin ? '<span class="tavern-rule-tag" style="flex-shrink:0;">官方</span>' : ''}
                    <span class="item-name">${escapeHtml(rule.name || '未命名规则')}</span>
                    <div class="tavern-drag-handle" title="长按整行或拖拽手柄排序">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="9" cy="12" r="1"></circle>
                            <circle cx="9" cy="5" r="1"></circle>
                            <circle cx="9" cy="19" r="1"></circle>
                            <circle cx="15" cy="12" r="1"></circle>
                            <circle cx="15" cy="5" r="1"></circle>
                            <circle cx="15" cy="19" r="1"></circle>
                        </svg>
                    </div>
                `;
                if (rule.runtimeSwitch) item.querySelector('.tavern-drag-handle')?.remove();
                item.addEventListener('click', (e) => {
                    // 如果点击的是拖拽手柄，不触发选中
                    if (e.target.closest('.tavern-drag-handle')) return;
                    this.selectedRuleId = rule.id;
                    this._renderManagerList();
                    this._renderManagerEditPanel();
                });
                list.appendChild(item);
            });

            // 初始化 Sortable
            if (window.Sortable) {
                this.sortableInstance = window.Sortable.create(list, {
                    draggable: '.tavern-manager-list-item:not(.tavern-runtime-rule)',
                    delay: 300, // 长按 300ms 触发拖拽
                    delayOnTouchOnly: false, // 桌面端也支持长按
                    touchStartThreshold: 5,
                    animation: 150,
                    ghostClass: 'tavern-sortable-ghost',
                    chosenClass: 'tavern-sortable-chosen',
                    dragClass: 'tavern-sortable-drag',
                    fallbackTolerance: 3,
                    onEnd: async () => {
                        if (this.coreRuleSavePending || this.coreRuleWriteError || this.ruleAccessMessage()) {
                            this._renderManagerList();
                            return;
                        }
                        const items = list.querySelectorAll('.tavern-manager-list-item');
                        const newOrderIds = Array.from(items).map(el => el.getAttribute('data-id'));
                        
                        const ruleMap = new Map(this.store.rules.map(r => [r.id, r]));
                        const sortedRules = [];
                        newOrderIds.forEach(id => {
                            if (ruleMap.has(id)) {
                                sortedRules.push(ruleMap.get(id));
                            }
                        });
                        
                        this.store.rules.forEach(r => {
                            if (!newOrderIds.includes(r.id)) {
                                sortedRules.push(r);
                            }
                        });
                        
                        this.store.rules = sortedRules;
                        
                        const result = await this.saveStore();
                        if (result && result.success) {
                            if (window.uiHelperFunctions?.showToastNotification) {
                                window.uiHelperFunctions.showToastNotification('顺序已更新并保存', 'success');
                            }
                            this._renderManagerList();
                        } else {
                            if (window.uiHelperFunctions?.showToastNotification) {
                                window.uiHelperFunctions.showToastNotification(`保存顺序失败: ${result?.error || '未知错误'}`, 'error');
                            }
                            this._renderManagerList();
                        }
                    }
                });
            } else {
                console.warn('[TavernManager] Sortable.js is not loaded.');
            }
        },

        _renderManagerEditPanel() {
            if (!this.modalEl) return;
            const panel = this.modalEl.querySelector('[data-role="edit"]');
            if (this.ruleAccessMessage()) {
                panel.textContent = this.ruleAccessMessage();
                return;
            }
            const rule = (this.store.rules || []).find(r => r.id === this.selectedRuleId);
            if (!rule) {
                panel.innerHTML = `<div class="tavern-manager-edit-empty">在左侧选择或新建一条规则</div>`;
                return;
            }
            if (rule.runtimeSwitch) {
                panel.innerHTML = `
                    <div class="tavern-form-row">
                        <label>${escapeHtml(rule.name)}</label>
                        <div class="tavern-help-text">${escapeHtml(rule.description)}</div>
                    </div>
                    <div class="tavern-form-row-inline">
                        <div>
                            <label for="tavern-hosted-fc-scope">作用范围</label>
                            <select id="tavern-hosted-fc-scope" data-field="scope">
                                <option value="agent" ${rule.scope === 'agent' ? 'selected' : ''}>仅单聊</option>
                                <option value="group" ${rule.scope === 'group' ? 'selected' : ''}>仅群聊</option>
                                <option value="global" ${rule.scope === 'global' ? 'selected' : ''}>全局（单聊＋群聊）</option>
                            </select>
                        </div>
                        <div class="tavern-form-toggle-cell">
                            <label for="tavern-hosted-fc-enabled">默认启用</label>
                            <label class="tavern-switch tavern-switch-large">
                                <input id="tavern-hosted-fc-enabled" data-field="enabled" type="checkbox" ${rule.enabled ? 'checked' : ''}>
                                <span class="tavern-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="tavern-form-row tavern-form-row--content">
                        <div class="tavern-form-row-header">
                            <label for="tavern-hosted-fc-description">工具描述（function.description）</label>
                            <button type="button" class="tavern-content-zoom-btn" data-action="zoom-content">放大编辑</button>
                        </div>
                        <textarea id="tavern-hosted-fc-description" data-field="description" maxlength="4000">${escapeHtml(rule.functionDescription)}</textarea>
                        <div class="tavern-help-text">仅随 vcptools 工具声明发送。留空恢复内置描述。</div>
                    </div>
                    <div class="tavern-edit-actions"><button type="button" class="save-button" data-action="save">保存</button></div>`;
                const description = panel.querySelector('[data-field="description"]');
                const zoom = () => this.openContentZoomModal(description, '工具描述');
                panel.querySelector('[data-action="zoom-content"]').addEventListener('click', zoom);
                description.addEventListener('dblclick', zoom);
                const save = panel.querySelector('[data-action="save"]');
                save.addEventListener('click', async () => {
                    const modal = this.modalEl;
                    save.disabled = true;
                    try {
                        const result = await this.saveStore({
                            enabled:panel.querySelector('[data-field="enabled"]').checked,
                            scope:panel.querySelector('[data-field="scope"]').value,
                            description:description.value
                        });
                        if (!result?.success || modal !== this.modalEl) return;
                        this._renderManagerList();
                        if (save.isConnected) this._renderManagerEditPanel();
                        window.uiHelperFunctions?.showToastNotification?.('原生 FC 设置已保存', 'success');
                    } finally { save.disabled = false; }
                });
                return;
            }
            const isContext = rule.type === 'context_inject';
            const wrapEnabled = rule.wrap !== false;
            panel.innerHTML = `
                ${rule.isBuiltin ? `
                <div class="tavern-help-text" style="margin-bottom:12px;">
                    此规则来源于官方规则文件。它与用户规则具有相同权限，可编辑、排序或删除，修改通过当前规则存储的权威入口保存。
                </div>
                ` : ''}
                <div class="tavern-form-row">
                    <label>规则名称</label>
                    <input type="text" data-field="name" value="${escapeHtml(rule.name || '')}">
                </div>
                <div class="tavern-form-row-inline">
                    <div>
                        <label>规则类型</label>
                        <select data-field="type">
                            <option value="system_suffix" ${rule.type === 'system_suffix' ? 'selected' : ''}>系统提示词尾部</option>
                            <option value="user_suffix" ${rule.type === 'user_suffix' ? 'selected' : ''}>用户消息尾部</option>
                            <option value="context_inject" ${rule.type === 'context_inject' ? 'selected' : ''}>上下文注入</option>
                        </select>
                    </div>
                    <div>
                        <label>作用范围</label>
                        <select data-field="scope">
                            <option value="global" ${rule.scope === 'global' ? 'selected' : ''}>全局（单聊+群聊）</option>
                            <option value="agent"  ${rule.scope === 'agent' ? 'selected' : ''}>仅单聊</option>
                            <option value="group"  ${rule.scope === 'group' ? 'selected' : ''}>仅群聊</option>
                        </select>
                    </div>
                    <div class="tavern-form-toggle-cell">
                        <label>启用</label>
                        <label class="tavern-switch tavern-switch-large">
                            <input type="checkbox" data-field="enabled" ${rule.enabled !== false ? 'checked' : ''}>
                            <span class="tavern-slider"></span>
                        </label>
                    </div>
                </div>
                ${isContext ? `
                <div class="tavern-form-row-inline">
                    <div>
                        <label>注入角色</label>
                        <select data-field="role">
                            <option value="user"      ${rule.role === 'user' ? 'selected' : ''}>用户 (user)</option>
                            <option value="assistant" ${rule.role === 'assistant' ? 'selected' : ''}>AI (assistant)</option>
                        </select>
                    </div>
                    <div>
                        <label>深度</label>
                        <input type="number" data-field="depth" min="0" step="1" value="${Number(rule.depth) || 0}">
                        <div class="tavern-help-text">0 = 插入在最后一条消息之后；N = 倒数第 N+1 条之前</div>
                    </div>
                </div>
                ` : ''}
                <div class="tavern-form-row tavern-form-toggle-row">
                    <div class="tavern-form-toggle-line">
                        <div class="tavern-form-toggle-info">
                            <div class="tavern-form-toggle-title">使用 VCPChat 包裹标记</div>
                            <div class="tavern-help-text">关闭后将进行裸注入，不再添加 [本信息由VCPChat客户端注入] / [临时注入结束] 包裹</div>
                        </div>
                        <label class="tavern-switch tavern-switch-large">
                            <input type="checkbox" data-field="wrap" ${wrapEnabled ? 'checked' : ''}>
                            <span class="tavern-slider"></span>
                        </label>
                    </div>
                </div>
                <div class="tavern-form-row tavern-form-row--content">
                    <div class="tavern-form-row-header">
                        <label>注入内容</label>
                        <button type="button" class="tavern-content-zoom-btn" data-action="zoom-content" title="放大编辑注入内容 (可双击输入框)">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="15 3 21 3 21 9"></polyline>
                                <polyline points="9 21 3 21 3 15"></polyline>
                                <line x1="21" y1="3" x2="14" y2="10"></line>
                                <line x1="3" y1="21" x2="10" y2="14"></line>
                            </svg>
                            <span>放大编辑</span>
                        </button>
                    </div>
                    <textarea data-field="content" placeholder="${wrapEnabled ? '将以 [本信息由VCPChat客户端注入] ... [临时注入结束] 包裹后注入' : '裸注入：将原样发送给模型'}">${escapeHtml(rule.content || '')}</textarea>
                </div>
                <div class="tavern-edit-actions">
                    <button type="button" class="save-button" data-action="save">保存</button>
                    <button type="button" class="secondary-button" data-action="cancel">取消</button>
                    <button type="button" class="danger-button" data-action="delete">删除</button>
                </div>
            `;

            panel.querySelector('[data-action="save"]').addEventListener('click', async () => {
                await this._saveCurrentEdit();
            });
            panel.querySelector('[data-action="cancel"]').addEventListener('click', () => {
                this._renderManagerEditPanel();
            });
            panel.querySelector('[data-action="delete"]').addEventListener('click', async () => {
                await this._deleteCurrentRule();
            });

            const contentTextarea = panel.querySelector('textarea[data-field="content"]');
            const zoomBtn = panel.querySelector('[data-action="zoom-content"]');
            const triggerZoom = () => {
                const nameInput = panel.querySelector('input[data-field="name"]');
                const ruleName = nameInput ? nameInput.value : (rule.name || '');
                this.openContentZoomModal(contentTextarea, ruleName);
            };

            if (zoomBtn && contentTextarea) {
                zoomBtn.addEventListener('click', triggerZoom);
                contentTextarea.addEventListener('dblclick', triggerZoom);
            }
        },

        openContentZoomModal(textarea, ruleName = '') {
            if (!textarea) return;
            const existing = document.getElementById('tavernContentZoomModal');
            if (existing) {
                if (typeof existing._closeModal === 'function') {
                    existing._closeModal();
                } else {
                    existing.remove();
                }
            }

            const isLight = document.body.classList.contains('light-theme')
                || document.documentElement.classList.contains('light-theme')
                || document.body.getAttribute('data-vcp-theme') === 'light'
                || document.documentElement.getAttribute('data-vcp-theme') === 'light';

            const modal = document.createElement('div');
            modal.id = 'tavernContentZoomModal';
            modal.className = `modal tavern-content-zoom-modal active ${isLight ? 'light-theme' : ''}`;
            if (isLight) modal.dataset.vcpTheme = 'light';

            const rawVal = textarea.value || '';
            const initialStart = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : rawVal.length;
            const initialEnd = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : rawVal.length;

            const calcStats = (val) => {
                const chars = val.length;
                const lines = val ? val.split('\n').length : 0;
                return `${lines} 行 · ${chars} 字符`;
            };

            const titleId = 'tavernContentZoomTitle';
            modal.innerHTML = `
                <div class="modal-content tavern-content-zoom-dialog" role="dialog" aria-modal="true" aria-labelledby="${titleId}">
                    <div class="tavern-content-zoom-header">
                        <div class="tavern-content-zoom-title-group">
                            <span class="tavern-content-zoom-title" id="${titleId}">注入内容 · 放大编辑</span>
                            ${ruleName ? `<span class="tavern-content-zoom-rule-badge">${escapeHtml(ruleName)}</span>` : ''}
                            <span class="tavern-content-zoom-stats">${calcStats(rawVal)}</span>
                        </div>
                        <div class="tavern-content-zoom-actions">
                            <button type="button" class="tavern-content-zoom-tool-btn tavern-zoom-wrap-btn active" title="切换自动换行">自动换行: 开</button>
                            <button type="button" class="tavern-content-zoom-tool-btn tavern-zoom-copy-btn" title="复制全部内容">复制内容</button>
                            <span class="close-button tavern-content-zoom-close" title="关闭 (Esc)">×</span>
                        </div>
                    </div>
                    <div class="tavern-content-zoom-body">
                        <textarea class="tavern-content-zoom-editor is-wrapped" placeholder="在此编辑注入内容...">${escapeHtml(rawVal)}</textarea>
                    </div>
                    <div class="tavern-content-zoom-footer">
                        <div class="tavern-content-zoom-hint">
                            <span>提示：实时双向同步，支持 <kbd>Esc</kbd> 退出或 <kbd>Ctrl+Enter</kbd> 完成</span>
                        </div>
                        <div class="tavern-content-zoom-footer-actions">
                            <button type="button" class="tavern-content-zoom-btn-confirm">完成</button>
                        </div>
                    </div>
                </div>
            `;

            document.body.appendChild(modal);

            const editor = modal.querySelector('.tavern-content-zoom-editor');
            const stats = modal.querySelector('.tavern-content-zoom-stats');
            const wrapBtn = modal.querySelector('.tavern-zoom-wrap-btn');
            const copyBtn = modal.querySelector('.tavern-zoom-copy-btn');
            const closeBtn = modal.querySelector('.tavern-content-zoom-close');
            const confirmBtn = modal.querySelector('.tavern-content-zoom-btn-confirm');

            editor.addEventListener('input', () => {
                textarea.value = editor.value;
                try {
                    textarea.dispatchEvent(new Event('input', { bubbles: true }));
                } catch (_) {}
                stats.textContent = calcStats(editor.value);
            });

            wrapBtn.addEventListener('click', () => {
                const isWrap = editor.classList.toggle('is-wrapped');
                wrapBtn.classList.toggle('active', isWrap);
                wrapBtn.textContent = `自动换行: ${isWrap ? '开' : '关'}`;
            });

            let copyResetTimer = null;
            copyBtn.addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(editor.value);
                    copyBtn.textContent = '已复制!';
                } catch (e) {
                    copyBtn.textContent = '复制失败';
                }
                if (copyResetTimer) clearTimeout(copyResetTimer);
                copyResetTimer = setTimeout(() => {
                    copyBtn.textContent = '复制内容';
                    copyResetTimer = null;
                }, 1500);
            });

            let isClosed = false;
            const closeModal = () => {
                if (isClosed) return;
                isClosed = true;
                if (copyResetTimer) {
                    clearTimeout(copyResetTimer);
                    copyResetTimer = null;
                }
                window.removeEventListener('keydown', onKeyDown);
                modal._closeModal = null;
                modal.remove();
                try {
                    textarea.focus();
                } catch (_) {}
            };
            modal._closeModal = closeModal;

            const onKeyDown = (e) => {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeModal();
                } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeModal();
                }
            };

            window.addEventListener('keydown', onKeyDown);
            closeBtn.addEventListener('click', closeModal);
            confirmBtn.addEventListener('click', closeModal);
            modal.addEventListener('click', (e) => {
                if (e.target === modal) closeModal();
            });

            setTimeout(() => {
                try {
                    editor.focus();
                    editor.setSelectionRange(initialStart, initialEnd);
                } catch (_) {}
            }, 30);
        },

        _addNewRule(type) {
            if (this.ruleAccessMessage() || this.coreRuleWriteError || this.coreRuleSavePending) return;
            const engine = window.TavernRulesEngine;
            const newRule = engine
                ? engine.createDefaultRule(type)
                : {
                    id: 'rule_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
                    name: '新规则',
                    type: type || 'system_suffix',
                    enabled: true,
                    content: '',
                    scope: 'global',
                    ...(type === 'context_inject' ? { role: 'user', depth: 0 } : {})
                };
            newRule.source = 'user';
            newRule.isBuiltin = false;
            if (!Array.isArray(this.store.rules)) this.store.rules = [];
            this.store.rules.push(newRule);
            this.selectedRuleId = newRule.id;
            this.saveStore().then(() => {
                this._renderManagerList();
                this._renderManagerEditPanel();
            });
        },

        async _saveCurrentEdit() {
            if (!this.modalEl || this.ruleAccessMessage() || this.coreRuleWriteError || this.coreRuleSavePending) return;
            const rule = (this.store.rules || []).find(r => r.id === this.selectedRuleId);
            if (!rule) return;
            const panel = this.modalEl.querySelector('[data-role="edit"]');
            const get = (field) => panel.querySelector(`[data-field="${field}"]`);

            const newType = get('type').value;
            const switchedToContext = newType === 'context_inject' && rule.type !== 'context_inject';
            const switchedFromContext = rule.type === 'context_inject' && newType !== 'context_inject';

            rule.name = (get('name').value || '').trim() || '未命名规则';
            rule.type = newType;
            rule.scope = get('scope').value || 'global';
            rule.enabled = !!get('enabled').checked;
            const wrapEl = get('wrap');
            rule.wrap = wrapEl ? !!wrapEl.checked : true;
            rule.content = get('content').value || '';

            if (newType === 'context_inject') {
                if (switchedToContext) {
                    rule.role = 'user';
                    rule.depth = 0;
                }
                const roleEl = get('role');
                const depthEl = get('depth');
                if (roleEl) rule.role = roleEl.value === 'assistant' ? 'assistant' : 'user';
                if (depthEl) rule.depth = Math.max(0, parseInt(depthEl.value, 10) || 0);
            } else if (switchedFromContext) {
                delete rule.role;
                delete rule.depth;
            }

            const result = await this.saveStore();
            if (result && result.success) {
                if (window.uiHelperFunctions?.showToastNotification) {
                    window.uiHelperFunctions.showToastNotification('规则已保存', 'success');
                }
                this._renderManagerList();
                this._renderManagerEditPanel();
            } else {
                if (window.uiHelperFunctions?.showToastNotification) {
                    window.uiHelperFunctions.showToastNotification(`保存失败: ${result?.error || '未知错误'}`, 'error');
                }
            }
        },

        async _deleteCurrentRule() {
            if (this.ruleAccessMessage() || this.coreRuleWriteError || this.coreRuleSavePending) return;
            const draft = this.store, modal = this.modalEl;
            const rule = (this.store.rules || []).find(r => r.id === this.selectedRuleId);
            if (!rule) return;

            const confirmFn = (window.uiHelperFunctions && typeof window.uiHelperFunctions.showConfirmDialog === 'function')
                ? window.uiHelperFunctions.showConfirmDialog.bind(window.uiHelperFunctions)
                : null;
            let confirmed;
            if (confirmFn) {
                const sourceLabel = rule.isBuiltin ? '官方规则' : '用户规则';
                confirmed = await confirmFn(
                    `确定要删除${sourceLabel} "${rule.name}" 吗？删除后不会自动恢复。`,
                    '删除规则',
                    '删除',
                    '取消',
                    true
                );
            } else {
                confirmed = window.confirm(
                    `确定要删除${rule.isBuiltin ? '官方规则' : '用户规则'} "${rule.name}" 吗？删除后不会自动恢复。`
                );
            }
            if (!confirmed || this.store !== draft || this.modalEl !== modal ||
                this.coreRuleSavePending || this.coreRuleWriteError || this.ruleAccessMessage()) return;

            this.store.rules = (this.store.rules || []).filter(r => r.id !== rule.id);
            this.selectedRuleId = (this.store.rules[0] && this.store.rules[0].id) || null;
            await this.saveStore();
            this._renderManagerList();
            this._renderManagerEditPanel();
        },

        // ====================== 给主聊天流程使用的注入辅助 ======================
        /**
         * 渲染端用：返回符合作用域的活跃规则
         */
        getActiveRulesForScope(scope) {
            // A failed or unacknowledged Core draft is never an execution source.
            if (this.store.__coreRuleState && (this.coreRuleSavePending || this.coreRuleWriteError || this.ruleAccessMessage())) return [];
            return (this.store.rules || []).filter(r => {
                if (!r || r.runtimeSwitch || r.enabled === false) return false;
                const ruleScope = r.scope || 'global';
                return ruleScope === 'global' || ruleScope === scope;
            });
        }
    };

    window.TavernManager = TavernManager;

    // 自动初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            TavernManager.init().catch(err => console.error('[TavernManager] init error:', err));
        });
    } else {
        TavernManager.init().catch(err => console.error('[TavernManager] init error:', err));
    }
})();
