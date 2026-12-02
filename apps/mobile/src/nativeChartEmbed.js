const sandboxUrl = '/mobile/native-chart/chart-sandbox.html';

export function attachNativeChart(slot, resource) {
    const doc = slot.ownerDocument;
    const win = doc.defaultView;
    const button = doc.createElement('button');
    const status = doc.createElement('span');
    button.type = 'button';
    button.textContent = '打开图表';
    status.setAttribute('role', 'status');
    slot.append(button, status);

    let frame, timer, controller, snapshot, nonce;
    function send(type, extra = {}) {
        frame?.contentWindow?.postMessage({
            source: 'vcp-chart-shell', chartId: resource.id, type, generation: 1, nonce, ...extra
        }, '*');
    }
    function close() {
        win.clearTimeout(timer);
        controller?.abort();
        if (frame) {
            send('destroy');
            frame.remove();
        }
        frame = undefined;
        snapshot = undefined;
        button.disabled = false;
        button.textContent = '打开图表';
    }
    function resize() {
        if (!frame) return;
        send('resize', { size: { width: frame.clientWidth, height: frame.clientHeight, devicePixelRatio: win.devicePixelRatio } });
    }
    function receive(event) {
        if (!frame || event.source !== frame.contentWindow || event.origin !== 'null' ||
            event.data?.source !== 'vcp-chart-sandbox') return;
        const message = event.data;
        if (message.type === 'sandbox-ready' && snapshot) {
            const original = snapshot;
            snapshot = undefined;
            send('initialize', { snapshot: { ...original, generation: 1 } });
            resize();
            return;
        }
        if (message.nonce !== nonce || message.chartId !== resource.id || message.generation !== 1) return;
        if (message.type === 'status' && ['ready', 'stable'].includes(message.status)) {
            win.clearTimeout(timer);
            status.textContent = '';
        } else if (message.type === 'error' || message.type === 'status' && message.status === 'error') {
            close();
            status.textContent = '图表无法运行，可重试。';
        }
    }
    async function open() {
        if (frame) { close(); status.textContent = ''; return; }
        button.disabled = true;
        status.textContent = '正在读取图表…';
        const request = controller = new AbortController();
        try {
            const response = await fetch(resource.url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: request.signal });
            if (!response.ok) throw Error('CHART_UNAVAILABLE');
            const result = await response.json();
            if (request.signal.aborted) return;
            if (result?.manifest?.id !== resource.id) throw Error('CHART_ID_MISMATCH');
            snapshot = result;
            nonce = crypto.randomUUID();
            frame = doc.createElement('iframe');
            frame.title = resource.title;
            frame.className = 'native-chart-frame';
            frame.height = resource.height;
            frame.setAttribute('sandbox', 'allow-scripts');
            frame.referrerPolicy = 'no-referrer';
            frame.src = sandboxUrl;
            slot.append(frame);
            button.disabled = false;
            button.textContent = '关闭图表';
            timer = win.setTimeout(() => {
                close();
                status.textContent = '图表启动超时，可重试。';
            }, 16000);
        } catch {
            if (request.signal.aborted) return;
            close();
            status.textContent = '此话题的图表暂不可读，请确认原桌面在线。';
        }
    }
    button.addEventListener('click', open);
    win.addEventListener('message', receive);
    win.addEventListener('resize', resize);
    return () => {
        close();
        win.removeEventListener('message', receive);
        win.removeEventListener('resize', resize);
    };
}
