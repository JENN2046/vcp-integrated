// One capability per dispatch. Only the outcome travels across a browser
// restart. A short-lived read result stays in this worker's RAM only.
const receiptContinuity = (() => {
    const pending = new Map();
    const reads = new Map();
    // Includes changes back to the previous value while a read is in flight.
    let epoch = 0;
    function invalidate() {
        epoch++;
        reads.clear();
    }
    function valid(read) {
        return read.epoch===epoch && read.redacted===redactSensitiveDom && read.mode===runtimeIdentity.clientKind;
    }
    async function active(read) {
        const [tab]=await chrome.tabs.query({active:true,currentWindow:true}).catch(()=>[]);
        return valid(read) && tab?.id===read.tab && tab.windowId===read.window;
    }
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
        pending.set(id,{socket,ticket,epoch,redacted:redactSensitiveDom,mode:runtimeIdentity.clientKind,read:['page_get_info','get_page_info'].includes(command.command)});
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
        const read=item.read && status==='success';
        const value=read && {epoch:item.epoch,redacted:item.redacted,mode:item.mode,
            key,message,tab:sender?.tab?.id,window:sender?.tab?.windowId,document:sender?.documentId};
        if (read && value.document && Number.isInteger(value.tab) && valid(value) &&
            message.readRedacted===item.redacted) reads.set(id,value);
        const record={ticket:item.ticket,scope:key,status:status==='success'&&(!read||reads.has(id))?'returned':'error',expires:Date.now()+600000};
        try { await chrome.storage.local.set({[prefix+id]:record}); } catch { /* keep the original live transport */ }
        if (read && (!reads.has(id) || !await active(value) || reads.get(id)!==value || !valid(value))) {
            reads.delete(id);
            message={type:'command_result',data:{requestId:id,status:'error',code:'BROWSER_READ_INVALIDATED'}};
        }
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
        if (!value || value.key!==key || !valid(value) || !await active(value)) return unavailable();
        // A navigation or tab change cannot redirect an interrupted read.
        const alive=await Promise.race([
            chrome.tabs.sendMessage(value.tab,{type:'VCP_RECEIPT_DOCUMENT'},{documentId:value.document}).catch(()=>false),
            new Promise(resolve=>setTimeout(()=>resolve(false),1500))
        ]);
        if (alive!==true || !await active(value) || reads.get(id)!==value || !valid(value) ||
            socket!==ws || record.expires<Date.now()) return unavailable();
        send(socket,{type:'bridgeReadResult',data:value.message.data});
    }
    return {remember,replay,publish,receive,invalidate};
})();
