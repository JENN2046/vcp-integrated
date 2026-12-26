// One connection per main renderer. The pane owns presentation only, never a
// second subscription, command transport or persisted copy of Work evidence.
const docks = new WeakMap();
function dock(doc) {
    if (!docks.has(doc)) docks.set(doc, {});
    return docks.get(doc);
}

export function needsAttention(item) {
    return Boolean(item.proposal || item.progress?.deliveryPending ||
        (!item.review && ['blocked','expired','stalled','invalidReview','unknown','authorityUnavailable'].includes(item.progress?.state)));
}

export function shouldSuggest(data) {
    if (data.observerOnly || !data.candidate || data.mode !== 'offer') return false;
    if (typeof data.suggested === 'boolean') return data.suggested;
    // Compatibility for older Core builds without a display decision.
    const text = data.candidate.text.replace(/“[^”]*”|「[^」]*」|"[^"]*"|\x60[^\x60]*\x60/gu,' ');
    if (/(?:不要|取消|不再|不用|无需|别)(?:再|继续)?(?:长期|持续|跟踪|跟进|等待|启动后台)/u.test(text)) return false;
    // An execution restriction alone is not an offer of ongoing work.
    return /(?:长期|持续)(?:负责|跟进|跟踪|追踪|关注|维护|观察|研究|核对|测试|修复|评估|验证|探索|检查|开发|留意)|等.{1,64}(?:到齐|到了|到达|恢复).{0,18}(?:后|就|再|帮我)|(?:请|帮我|替我)(?:你)?(?:接手|接管)|帮我(?:盯着|留意)|(?:修改|调整|更新|变更).{0,12}(?:原委托|长期责任|委托目标)|(?:委托|责任|目标).{0,12}(?:改为|改成|变更为|更新为|调整为)/u.test(text);
}
const title = '责任工作台';
const labels = {responsibility:'长期责任', blocked:'解除阻塞'};
function node(doc, tag, text = '', cls = '') {
    const el = doc.createElement(tag);
    el.textContent = text;
    if (cls) el.className = cls;
    if (tag === 'button') el.type = 'button';
    return el;
}

function createWorkbench(doc, panel, refresh) {
    const root = node(doc,'div','','r3-task-view');
    const toolbar = node(doc,'div','','r3-task-toolbar');
    const heading = node(doc,'strong','责任工作台');
    const reload = node(doc,'button','刷新');
    reload.onclick = () => refresh();
    toolbar.append(heading,reload);
    const tabs = node(doc,'div','','r3-commitment-tabs');
    tabs.setAttribute('role','tablist');
    tabs.setAttribute('aria-label',title);
    const panels = {}, buttons = {};
    let active = 'responsibility';
    const choose = (key,focus = false) => {
        active = key;
        for (const name of Object.keys(labels)) {
            panels[name].hidden = name !== key;
            buttons[name].setAttribute('aria-selected', String(name === key));
            buttons[name].tabIndex = name === key ? 0 : -1;
        }
        if (focus) buttons[key].focus({preventScroll:true});
    };
    root.append(toolbar,tabs);
    for (const [key,label] of Object.entries(labels)) {
        const tab = buttons[key] = node(doc,'button',label);
        const body = panels[key] = node(doc,'div','','r3-workbench-page');
        tab.dataset.commitmentView = body.dataset.view = key;
        tab.id = 'r3-workbench-tab-' + key;
        body.id = 'r3-workbench-page-' + key;
        tab.setAttribute('role','tab');
        body.setAttribute('role','tabpanel');
        body.tabIndex = 0;
        tab.setAttribute('aria-controls',body.id);
        body.setAttribute('aria-labelledby',tab.id);
        tab.onclick = () => choose(key);
        tab.onkeydown = event => {
            if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
            event.preventDefault();
            choose(event.key === 'Home' ? 'responsibility' : event.key === 'End' ? 'blocked' :
                (key === 'blocked' ? 'responsibility' : 'blocked'),true);
        };
        tabs.append(tab);
        root.append(body);
    }
    choose(active);
    const empty = node(doc,'p');
    const hint = node(doc,'p','','r3-review-hint');
    const feedback = node(doc,'p','','r3-review-feedback');
    feedback.setAttribute('role','status');
    const signedFeedback = node(doc,'p','','r3-review-feedback');
    signedFeedback.setAttribute('role','status');
    const signed = node(doc,'div');
    const requests = node(doc,'ul','','r3-review-requests');
    const other = node(doc,'p','','r3-review-other');
    panels.responsibility.append(empty);
    panels.blocked.append(hint,feedback,requests,signedFeedback,signed,other);
    const evidence = new Map();
    let topic = null, signedIds = new Set(), nativeIds = new Set(), state = null;
    const display = () => {
        const count = new Set([...signedIds,...nativeIds]).size;
        buttons.blocked.textContent = labels.blocked + (count ? '　'+count : '');
        const ready = !!state && !state.unavailable;
        empty.hidden = ready;
        empty.textContent = state?.unavailable ? '责任状态暂时无法核实，请刷新后重试。' :
            topic?.ownerType === 'group' ? '群聊的请求请在「解除阻塞」中核对。长期责任请切换到助手单聊。' :
            topic ? '当前助手没有可用的责任记录。' : '选择一个已连接的话题后查看。';
        hint.textContent = count ? '核对原请求和回执，避免重复执行。' :
            !topic || state?.unavailable ? '请先连接并刷新，核实待处理的请求。' : '当前暂无需要解除的阻塞。';
        if (ready && panel.parentElement !== panels.responsibility) {
            panels.responsibility.append(panel);
            panel.open = true;
        } else if (!ready && panel.parentElement === panels.responsibility) panel.remove();
        return count;
    };
    return {
        root, signed, requests, feedback, signedFeedback, panels, display, choose, evidence,
        get active(){return active;},
        get available(){return !!topic && (!!state || nativeIds.size > 0 || !!other.textContent);},
        get state(){return state;},
        context(value, scope) {
            const next = value?.freshness === 'current' && (!value.connection || value.connection === 'online') ? scope : null;
            if (JSON.stringify(next) !== JSON.stringify(topic)) {
                state = null;
                evidence.clear();
                signedIds.clear();
                signed.replaceChildren();
                requests.replaceChildren();
                signedFeedback.textContent = feedback.textContent = '';
                choose(next?.ownerType === 'group' ? 'blocked' : 'responsibility');
                for (const body of Object.values(panels)) body.scrollTop = 0;
            }
            topic = next;
            heading.textContent = next?.ownerType === 'group' ? '群聊请求' : '责任工作台';
            reload.disabled = !scope;
            nativeIds = new Set((next && value.executions || [])
                .filter(job => job.state === 'review_required' && job.recovery?.requiresHuman !== false)
                .map(job => job.id));
            other.textContent = next && value.otherReviews ?
                '同一助手另有 '+value.otherReviews+' 个话题待核对。切换到对应话题查看原请求。' : '';
            other.hidden = !other.textContent;
        },
        setState(next, cards) {
            if (!next || next.unavailable) signedFeedback.textContent = '';
            state = next;
            signedIds = new Set(cards.keys());
            for (const id of evidence.keys()) if (!cards.has(id)) evidence.delete(id);
            for (const [id,card] of cards) {
                if (!evidence.has(id)) evidence.set(id,node(doc,'ul','','r3-review-evidence'));
                card.insertBefore(evidence.get(id),card.querySelector('[data-action=release]'));
            }
            signed.replaceChildren(...cards.values());
        },
        hasWork(id){return nativeIds.has(id) || signedIds.has(id);},
        includes(job){return nativeIds.has(job.id);},
        isSigned(job){return signedIds.has(job.id);},
        locate(work) {
            choose('blocked',true);
            const row = [...panels.blocked.querySelectorAll('[data-work-id],[data-review-work]')]
                .find(el => el.dataset.workId === work || el.dataset.reviewWork === work);
            row?.scrollIntoView?.({block:'nearest'});
        }
    };
}

export function connectCommitments(container, panel, refresh) {
    const doc = container.ownerDocument, d = dock(doc);
    const ui = createWorkbench(doc,panel,refresh);
    const actions = doc.querySelector?.('.chat-header .chat-actions');
    const button = node(doc,'button',title,'r3-task-trigger');
    button.hidden = true;
    button.onclick = () => d.open?.();
    d.connection?.dispose();
    actions?.prepend(button);
    const enabled = () => !!d.open && (!!button.isConnected || !!d.host);
    function sync() {
        if (d.connection !== connection) return;
        const state = ui.state;
        if (!enabled()) {
            if (container.isConnected && panel.nextSibling !== container) container.before(panel);
            button.hidden = true;
            return;
        }
        if (d.host && ui.root.parentElement !== d.host) d.host.replaceChildren(ui.root);
        const count = ui.display();
        if (panel.parentElement !== ui.panels.responsibility) panel.remove();
        const alert = count ? '待核对 '+count : state?.attention ? '待处理 '+state.attention :
            state?.offer ? '待接纳' : state?.unavailable ? '待核实' : '';
        button.hidden = !ui.available;
        button.textContent = title + (alert ? ' · '+alert : '');
        button.title = [title,count && '待核对 '+count,state?.attention && '长期责任待处理 '+state.attention,
            state?.offer && '有新建议',state?.unavailable && '状态待核实'].filter(Boolean).join(' · ');
        button.dataset.attention = String(!!alert);
    }
    const connection = {
        ui, sync, enabled,
        context(value,scope) { ui.context(value,scope);sync(); },
        update(state,cards = new Map()) {
            ui.setState(state,cards);
            sync();
            if (!enabled()) for (const row of cards.values()) panel.append(row);
        },
        canAct(kind) { return !enabled() || ui.active === (kind === 'release' ? 'blocked' : 'responsibility'); },
        openReview(work) { return d.open?.(work); },
        dispose() {
            if (d.connection !== connection) return;
            button.remove();
            ui.root.remove();
            panel.remove();
            d.connection = null;
        }
    };
    d.connection = connection;
    sync();
    return connection;
}

export function registerCommitmentDock(doc, controller) {
    const d = dock(doc);
    const open = async work => {
        const current = d.connection;
        try {
            const handle = await controller.openTab({
                id:'r3-responsibilities:main', kind:'r3-responsibilities', title,
                icon:'fact_check', scopeMode:'global', closable:true
            });
            if (d.open !== open || d.connection !== current) return;
            controller.setVisible(true);
            handle?.focus?.();
            if (typeof work === 'string' && current?.ui.hasWork(work)) current.ui.locate(work);
        } catch {
            doc.defaultView.uiHelperFunctions?.showToastNotification?.('责任工作台未能打开，请重试。','error');
        }
    };
    const provider = {
        mountTab(tab,view) {
            // A layout saved by the earlier preview can carry the old "任务" title.
            if (tab.title !== title) controller.updateTab(tab.id,{title});
            d.host = view;
            if (d.connection) d.connection.sync();
            else view.replaceChildren(node(doc,'p','选择一个已连接的话题后查看。'));
            return {
                focus:()=>view.querySelector('[role=tab][aria-selected=true]')?.focus({preventScroll:true}),
                dispose(){
                    if (d.host !== view) return;
                    d.host = null;
                    view.replaceChildren();
                    d.connection?.sync();
                }
            };
        }
    };
    const off = controller.registerTabType({
        kind:'r3-responsibilities',label:title,icon:'fact_check',searchHint:'长期责任 解除阻塞 核对 签署',
        entry:{id:'r3-responsibilities',order:64,open:()=>open()},provider
    });
    d.open = open;
    d.connection?.sync();
    return {title, open:()=>open(), dispose(){
        off?.();
        if (d.open !== open) return;
        d.open = d.host = null;
        d.connection?.sync();
    }};
}
