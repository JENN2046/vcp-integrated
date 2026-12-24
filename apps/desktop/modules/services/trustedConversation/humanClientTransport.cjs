'use strict';
const {validSignedModel}=require('@vcp/core-rules/signed-model');

const { createHash } = require('node:crypto');

const apiRoot = '/core/api/human-client';
const identifier = /^[A-Za-z0-9_-]{43}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// ApprovalReceiptAuthority canonicalizes JSON by sorted object keys.
function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') {
        return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    }
    return JSON.stringify(value);
}

function failure(code) {
    return Object.assign(new Error(code), { code });
}

function validPublicResources({capabilities, peers, reads, instruction, maxOutputTokens}) {
    if (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) ||
        maxOutputTokens < 1 || maxOutputTokens > 2_000_000)) return false;
    if (!Array.isArray(capabilities) || !capabilities.includes('R3Source') ||
        new Set(capabilities).size !== capabilities.length ||
        !capabilities.every(id => typeof id === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(id)) ||
        !/^[a-f0-9]{64}$/.test(instruction)) return false;
    // Additional providers must describe the actual read commands the user
    // sees. No plugin inherits permission merely by being installed.
    const extensions = capabilities.filter(id => !['R3Source','TopicMemo','AgentAssistant'].includes(id));
    if (extensions.length || reads !== undefined) {
        if (!Array.isArray(reads) || !reads.length || reads.length !== extensions.length ||
            !reads.every(read => read && Object.keys(read).sort().join() === 'commands,name' &&
                extensions.includes(read.name) && Array.isArray(read.commands) && read.commands.length &&
                new Set(read.commands).size === read.commands.length &&
                read.commands.every(command => typeof command === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(command))) ||
            new Set(reads.map(read => read.name)).size !== reads.length) return false;
    }
    if (!capabilities.includes('AgentAssistant')) return peers === undefined;
    const display = value => typeof value === 'string' && value === value.trim() && value.length > 0 &&
        value.length <= 128 && !/[\p{Cc}{}<>\[\]\u202a-\u202e\u2066-\u2069]/u.test(value);
    return Array.isArray(peers) && peers.length > 0 &&
        peers.every(peer => peer && Object.keys(peer).sort().join() === 'baseName,name' &&
            display(peer.name) && display(peer.baseName)) &&
        new Set(peers.map(peer => peer.name)).size === peers.length &&
        new Set(peers.map(peer => peer.baseName)).size === peers.length;
}

function createHumanClientTransport(origin, identity, request = fetch) {
    if (new URL(origin).origin !== origin || !origin.startsWith('https://')) throw failure('TRUSTED_CORE_HTTPS_REQUIRED');
    async function post(path, body) {
        const response = await request(origin + apiRoot + path, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            redirect: 'error', cache: 'no-store', credentials: 'omit',
            signal: AbortSignal.timeout(15000), body: JSON.stringify(body)
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result) {
            const code = result?.error?.code;
            throw failure(typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : 'TRUSTED_CLIENT_ROUTE_UNAVAILABLE');
        }
        return result;
    }
    function prove(challenge, purpose, path, bindings, body) {
        const nonceId = challenge?.nonceId;
        if (!identifier.test(nonceId || '') || !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= Date.now() ||
            challenge.publicKeyFingerprint !== identity.fingerprint) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
        const fields = {
            protocolVersion: 1, purpose, hostBootId: origin, trustedHostOrigin: origin,
            nonceId, publicKeyFingerprint: identity.fingerprint, method: 'POST',
            path, bodyDigest: hash(canonical(body)), ...bindings
        };
        const digest = hash(canonical(fields));
        if (digest !== challenge.boundFieldDigest || canonical(fields) !== canonical(challenge.boundFields)) {
            throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
        }
        const transcript = Buffer.concat([Buffer.from('VCP-HUMAN-CLIENT\0v1\0' + purpose + '\0', 'ascii'), Buffer.from(digest, 'hex')]);
        return { nonceId, signature: identity.sign(transcript) };
    }
    async function approval(sessionId, operation, payload) {
        if (!identifier.test(sessionId || '')) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
        const path = '/approvals/' + operation;
        const challenge = await post('/sessions/' + sessionId + '/approval-challenge', { operation, payload });
        const proof = prove(challenge, 'http-request', apiRoot + path, { sessionId }, payload);
        return post(path, { sessionId, payload, proof });
    }
    return Object.freeze({
        async enroll() {
            const enrollment = await post('/enrollments', { protocolVersion: 1, publicKeySpki: identity.publicKeySpki });
            const clientEnrollmentId = enrollment.enrollmentId;
            if (!identifier.test(clientEnrollmentId || '')) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
            const path = '/enrollments/' + clientEnrollmentId + '/claim';
            const body = { clientEnrollmentId };
            const proof = prove(enrollment.proof, 'enrollment-claim', apiRoot + path, body, body);
            return post(path, proof);
        },
        async authenticate() {
            const challenge = await post('/sessions/challenge', { publicKeySpki: identity.publicKeySpki });
            const body = { clientEnrollmentId: challenge.boundFields?.clientEnrollmentId };
            if (!identifier.test(body.clientEnrollmentId || '')) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
            const path = '/sessions/authenticate';
            const proof = prove(challenge, 'session-authenticate', apiRoot + path, body, body);
            return post(path, { ...body, proof });
        },
        async revoke(sessionId) {
            if (!identifier.test(sessionId || '')) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
            const base = '/sessions/' + sessionId;
            const challenge = await post(base + '/revoke-challenge', {});
            const path = base + '/revoke';
            const body = { sessionId };
            return post(path, prove(challenge, 'self-revoke', apiRoot + path, body, body));
        },
        commitmentProof(target,sessionId,request,d,challenge,text,previous) {
            const {owner,topic,workspace,storageId,deviceId,controller}=target;
            const {kind,operationId,expected,id,messageId}=request;
            if(Object.hasOwn(require('./activity.cjs').labels,kind)){
                const expectedDecision=require('./activity.cjs').decision(target,request,d);
                if(!identifier.test(sessionId)||!identifier.test(controller)||!/^local_[a-f0-9]{64}$/.test(topic)||
                    canonical(d)!==canonical(expectedDecision))throw failure('ACTIVITY_CHANGED');
                return ()=>prove(challenge,'http-request','/core/api/'+workspace+'/'+topic+'/responsibilities',{sessionId},expectedDecision);
            }
            if(kind==='depositEvidence'){
                const expectedDecision={owner,topic,workspace,storageId,controller,domain:d.domain,
                    scope:'one-off-document-deposit-v1',principal:'desktop:'+deviceId,kind,operationId,expected,id,
                    evidence:{id:messageId,digest:hash(canonical({id:messageId,topic,rev:1,text}))}};
                if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>4096||
                    !identifier.test(sessionId)||!identifier.test(controller)||!/^local_[a-f0-9]{64}$/.test(topic)||
                    canonical(d)!==canonical(expectedDecision))throw failure('R3_EVIDENCE_SOURCE_INVALID');
                return ()=>prove(challenge,'http-request','/core/api/'+workspace+'/'+topic+'/responsibilities',{sessionId},expectedDecision);
            }
            const renew=kind==='renew';
            if(renew && (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.grant)||!Number.isSafeInteger(request.from)||
                !d.background || d.background.until<=request.from))throw failure('R3_RENEWAL_CONFLICT');
            const latest=Date.now()+(renew?30*86400000:86500000);
            const source=messageId && {id:messageId,topic,rev:1,
                digest:hash(canonical({id:messageId,topic,rev:1,text}))};
            const expectedDecision={owner,topic,workspace,storageId,controller,domain:d.domain,
                scope:kind==='dismiss'?'dismiss-opportunity-v1':renew?'renew-background-v1':
                    request.research?.trial?'integrated-experiment-v1':request.research?.integrated?'integrated-comparison-v1':request.research?.explore?'public-exploration-v1':request.native?.group?'workspace-development-group-v1':request.native?.build?'workspace-development-v1':request.native?.lab?'workspace-experiment-v1':request.native?.explore?'native-exploration-v1':kind==='release'?'inbox-review-v1':request.native?'native-workspace-v1':request.research?'agent-public-tree-v1':request.wait?'agent-inbox-v1':'agent-workspace-chat-only-v1',principal:'desktop:'+deviceId,
                ...(request.evidenceSource&&{evidenceSource:request.evidenceSource}),...(request.sourceIssuer&&{sourceIssuer:request.sourceIssuer}),...(request.selfExtend===true&&{selfExtend:true}),...(request.selfRevisit===true&&{selfRevisit:true}),...(request.hardDeliveryDeadline!==undefined&&{hardDeliveryDeadline:request.hardDeliveryDeadline}),...(renew&&{grant:request.grant,from:request.from}),kind,operationId,expected,id:kind==='accept'?operationId:id,
                ...(source && {source}),...(id && {previousDigest:hash(canonical(previous))})};
            if(kind==='dismiss'){
                if (!request.candidate || !/^[a-f0-9]{64}$/.test(request.candidate.key) ||
                    typeof request.candidate.value!=='string' || !previous || d.background)throw failure('R3_CANDIDATE_CHANGED');
                expectedDecision.candidate=request.candidate;
            }
            if (kind==='release')expectedDecision.review=request.review;
            // Resume verifies and displays the prior policy. It cannot introduce
            // a new grant, extend its duration or change the signed control kind.
            const resume=kind==='resume' && d.resumeScope;
            if (resume && (request.native || request.wait || request.research || d.background || !previous))
                throw failure('R3_GRANT_INVALID');
            const grant=resume || d.background;
            const native=resume?.method==='native-workspace-v1'?resume:request.native;
            const research=resume?.method==='public-tree-v1'?resume:request.research;
            const wait=resume?.method==='text-inbox-v1'?resume:request.wait;
            if(grant?.review){
                const r=grant.review;
                const modern=grant.method==='native-workspace-v1' && r.independence!==undefined;
                const keys=['instruction','method','model'];
                if(modern){
                    keys.push('independence');
                    for(const key of ['authorRoute','reviewRoute'])if(r[key]!==undefined){
                        if(typeof r[key]!=='string' || !validSignedModel(r[key]))
                            throw failure('R3_REVIEW_MODEL_REQUIRED');
                        keys.push(key);
                    }
                    if(!['context-and-label','distinct-model'].includes(r.independence) ||
                        !resume && (r.independence==='distinct-model')!==!!native?.distinctModel)
                        throw failure('R3_REVIEW_MODEL_REQUIRED');
                }
                if(native && !modern && !resume && !renew ||
                    r.method!=='independent-evidence-v1'||r.model===grant.model||
                    !validSignedModel(r.model)||!/^[a-f0-9]{64}$/.test(r.instruction)||
                    Object.keys(r).sort().join()!==keys.sort().join())throw failure('R3_REVIEW_MODEL_REQUIRED');
            }
            if (native) {
                const g=grant,n=native;
                if (wait || research || !resume && !['accept','revise','enable','renew'].includes(kind) ||
                    !g || (g.spaceIdentity!==undefined && !/^[a-f0-9]{64}$/.test(g.spaceIdentity)) ||
                    (g.providerChain!==undefined && (!n.group || !n.build || !Array.isArray(g.providerChain) ||
                        g.providerChain.length!==2 || g.providerChain[0]===g.providerChain[1] ||
                        g.providerChain.some(model=>typeof model!=='string' || !validSignedModel(model) ||
                            model===g.review?.model))) ||
                    g.group!==n.group || n.group!==undefined && (n.group!==true||!n.build) ||
                    g.build!==n.build || n.build!==undefined && (!g.spaceIdentity || n.access!=='edit' || n.explore!==undefined ||
                        n.lab!==undefined || typeof n.build!=='string' || !/^[a-f0-9]{64}$/.test(n.build)) ||
                    g.lab!==n.lab || n.lab!==undefined && (!g.spaceIdentity||n.access!=='read'||n.explore!==undefined||
                        typeof n.lab!=='string'||!/^[a-f0-9]{64}$/.test(n.lab)) ||
                    g.explore!==n.explore || n.explore!==undefined && (n.explore!==true ||
                        n.access!=='read' || !n.watch || !g.spaceIdentity) ||
                    Object.keys(g).filter(k=>k!=='explore'&&k!=='lab'&&k!=='build'&&k!=='group'&&k!=='providerChain').sort().join()!==(g.spaceIdentity?'access,endpoint,method,model,review,space,spaceIdentity,until,watch':'access,endpoint,method,model,review,space,until,watch') ||
                    g.method!=='native-workspace-v1' || !g.review || typeof g.space!=='string' ||
                    !require('node:path').isAbsolute(g.space) || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/u.test(g.space) ||
                    !['read','edit'].includes(n.access) || g.access!==n.access || g.watch!==n.watch || typeof n.watch!=='boolean' ||
                    g.until!==n.until || !Number.isSafeInteger(g.until) || !resume && (g.until<=Date.now() || g.until>latest) ||
                    !/^https:\/\/|^http:\/\/127\.0\.0\.1:/.test(g.endpoint) || !validSignedModel(g.model) ||
                    (source?d.messageDigest!==source.digest:!previous)) throw failure('R3_GRANT_INVALID');
            }
            if (research) {
                if (wait || !resume && !['accept','revise','enable','renew'].includes(kind) ||
                    grant?.trial!==research.trial ||
                    grant?.trial!==undefined && (!grant.integrated || typeof grant.trial!=='string' || !/^[a-f0-9]{64}$/.test(grant.trial)) ||
                    canonical(grant?.integrated)!==canonical(research.integrated) ||
                    grant?.integrated!==undefined && (!grant.explore || !/^[a-f0-9]{40}$/.test(grant.integrated?.revision) ||
                        !Object.keys(grant.integrated.files||{}).length ||
                        !Object.entries(grant.integrated.files).every(([path,sha])=>
                            /^@integrated\/(?:[a-zA-Z]+\/)+[a-zA-Z]+\.js$/.test(path) && /^[a-f0-9]{64}$/.test(sha))) ||
                    grant?.explore!==research.explore ||
                    grant?.explore!==undefined && (grant.explore!==true||!grant.review) ||
                    grant?.method!=='public-tree-v1'||grant.repository!=='https://github.com/lioensky/VCPToolBox.git'||
                    grant.branch!=='main'||grant.until!==research.until||
                    !Number.isSafeInteger(grant.until)||!resume && (grant.until<=Date.now()||grant.until>latest)||
                    !/^https:\/\/|^http:\/\/127\.0\.0\.1:/.test(grant.endpoint)||
                    !validSignedModel(grant.model)||
                    !validPublicResources(grant)||
                    (source?d.messageDigest!==source.digest:!previous)) throw failure('R3_GRANT_INVALID');
            }
            if (wait) {
                if(!grant || !resume && !['enable','accept','renew'].includes(kind) || grant.method!=='text-inbox-v1' ||
                    !Number.isSafeInteger(grant.count) || grant.count<1 || grant.count>12 ||
                    grant.count!==wait.count || grant.until!==wait.until ||
                    !Number.isSafeInteger(grant.until) || !resume && (grant.until<=Date.now() || grant.until>latest) ||
                    !/^https:\/\/|^http:\/\/127\.0\.0\.1:/.test(grant.endpoint) ||
                    typeof grant.directory!=='string' || !require('node:path').isAbsolute(grant.directory) ||
                    /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(grant.directory) ||
                    !(resume ? /\/inbox\/[a-f0-9-]{36}$/.test(grant.directory.split(require('node:path').sep).join('/')) :
                        grant.directory.split(require('node:path').sep).join('/').endsWith('/inbox/'+(renew?request.grant:operationId))) ||
                    !validSignedModel(grant.model) ||
                    (source ? d.messageDigest!==source.digest : !previous)) throw failure('R3_GRANT_INVALID');
            }
            if (native || research || wait) {
                if (resume) expectedDecision.resumeScope=grant;
                else {
                    expectedDecision.messageDigest=d.messageDigest;
                    expectedDecision.background=grant;
                }
            }
            if(source || kind==='enable') {
                const a=d.assent;
                const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
                if(!a || a.choice!=='accept' || a.proposal!==hash(canonical(expectedDecision)) ||
                    !uuid.test(a.work) || !uuid.test(a.origin?.work) || a.origin.reply!=='reply_'+a.origin.work ||
                    !/^[a-f0-9]{64}$/.test(a.origin.hash) || !/^[a-f0-9]{64}$/.test(a.output) ||
                    Object.keys(a).sort().join()!=='choice,origin,output,proposal,work' ||
                    Object.keys(a.origin).sort().join()!=='hash,reply,work')
                    throw failure('R3_PROPOSAL_CHANGED');
                expectedDecision.assent=a;
            }
            if (!identifier.test(sessionId) || !identifier.test(controller) || !/^local_[a-f0-9]{64}$/.test(topic) ||
                canonical(d)!==canonical(expectedDecision)) throw failure('RESPONSIBILITY_CHANGED');
            return () => prove(challenge,'http-request', '/core/api/'+workspace+'/'+topic+'/responsibilities',
                {sessionId},expectedDecision);
        },
        async pendingApprovals(sessionId) {
            const reply = await approval(sessionId, 'pending', {});
            if (!Array.isArray(reply.requests) || reply.requests.length > 4) throw failure('TRUSTED_APPROVAL_TARGET_INVALID');
            return reply.requests;
        },
        async decideApproval(sessionId, target, decision) {
            if (!['approve', 'deny'].includes(decision) || !/^approve-[A-Za-z0-9-]{1,128}$/.test(target?.requestId || '')
                || hash(canonical(target.args)) !== target.targetDigest) throw failure('TRUSTED_APPROVAL_TARGET_INVALID');
            const { requestId, targetDigest } = target;
            const receipt = await approval(sessionId, 'decision', { requestId, targetDigest, decision });
            if (receipt.settled !== true || receipt.requestId !== requestId || receipt.targetDigest !== targetDigest ||
                receipt.decision !== decision) throw failure('TRUSTED_APPROVAL_RECEIPT_INVALID');
            return receipt;
        }
    });
}

module.exports = { createHumanClientTransport };
