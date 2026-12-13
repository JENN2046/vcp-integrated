// One capability per dispatch. Only the outcome travels across a browser
// restart. A short-lived read result stays in this worker's RAM only.
const receiptContinuity = (() => {
    const pending = new Map();
    const reads = new Map();
    const prefix = 'vcp.bridge.receipt.';
    const send = (socket,message) => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };
    async function scope(socket) {
        const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(socket.url));
        return Array.from(new Uint8Array(digest)).join('-');
    }
    function remember(socket,command) {
        const ticket = command.receiptTicket;
        delete command.receiptTicket;
        if (!/^[A-Za-z0-9_-]{43}$/.test(ticket||'')) return;
        const id = command.requestId;
        pending.set(id,{socket,ticket,read:['page_get_info','get_page_info'].includes(command.command)});
        setTimeout(()=>{
            pending.delete(id);
            reads.delete(id);
        },30000);
    }
    async function replay(socket) {
        const key = await scope(socket);
        const keys=(await chrome.storage.local.getKeys()).filter(name=>name.startsWith(prefix));
        if (!keys.length) return;
        const all = await chrome.storage.local.get(keys);
        const stale = [];
        for (const [name,record] of Object.entries(all)) {
            if (!name.startsWith(prefix)) continue;
            if (!record || record.expires<Date.now()) { stale.push(name); continue; }
            if (record.scope===key) send(socket,{type:'bridgeReceipt',data:{
                requestId:name.slice(prefix.length),ticket:record.ticket,status:record.status
            }});
        }
        if (stale.length) await chrome.storage.local.remove(stale);
    }
    async function publish(current,message,sender) {
        const {requestId:id,status} = message.data;
        const item = pending.get(id);
        // Late, duplicate or orphaned results must not follow the current
        // socket after their dispatch context has expired.
        if (!item && !String(id).startsWith('cb-r2-')) return send(current(),message);
        if (!item) return;
        pending.delete(id);
        const key = await scope(item.socket);
        if (item.read && status==='success' && sender?.documentId && Number.isInteger(sender.tab?.id)) {
            reads.set(id,{key,message,tab:sender.tab.id,document:sender.documentId,redacted:redactSensitiveDom});
        }
        const record={ticket:item.ticket,scope:key,status:status==='success'?'returned':'error',expires:Date.now()+600000};
        try { await chrome.storage.local.set({[prefix+id]:record}); } catch { /* keep the original live transport */ }
        const socket=current();
        if (socket===item.socket) send(socket,message);
        else if (socket && await scope(socket)===key) send(socket,{type:'bridgeReceipt',data:{requestId:id,ticket:item.ticket,status:record.status}});
    }
    async function receive(socket,message) {
        const id=message.data?.requestId;
        const key=await scope(socket);
        const record=(await chrome.storage.local.get(prefix+id))[prefix+id];
        if (record?.scope!==key || record.ticket!==message.data?.ticket || record.expires<Date.now()) return;
        if (message.type==='bridgeAck') {
            reads.delete(id);
            await chrome.storage.local.remove(prefix+id);
            return;
        }
        const value=reads.get(id);
        const unavailable=()=>send(socket,{type:'bridgeReadResult',data:{requestId:id,status:'unavailable'}});
        if (!value || value.key!==key || value.redacted!==redactSensitiveDom) return unavailable();
        const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
        if (tab?.id!==value.tab) return unavailable();
        // A navigation or tab change cannot redirect an interrupted read.
        const alive=await Promise.race([
            chrome.tabs.sendMessage(tab.id,{type:'VCP_RECEIPT_DOCUMENT'},{documentId:value.document}).catch(()=>false),
            new Promise(resolve=>setTimeout(()=>resolve(false),1500))
        ]);
        if (alive!==true || reads.get(id)!==value || value.redacted!==redactSensitiveDom) return unavailable();
        send(socket,{type:'bridgeReadResult',data:value.message.data});
    }
    return {remember,replay,publish,receive};
})();
