'use strict';

class CoreTurnSink {
    constructor({ signal, observe, present, commit, captureExecutionError, providerFailure, replyDiagnostics = false }) {
        this.signal = signal;
        this.observe = observe;
        this.commit = commit;
        this.captureExecutionError = captureExecutionError;
        this.present = present;
        if (providerFailure) this.onProviderFailure = providerFailure;
        if (replyDiagnostics) this.onProviderBody = (status, text) => {
            this.replyDiagnostic = require('./replyNoticeDiagnostics').classifyReply(status, text);
        };
    }

    onToolLimit() {
        this.replyDiagnostic = { ...this.replyDiagnostic, hostToolLimit: true };
    }

    isClosed() { return this.signal.aborted; }
    hasEnded() { return this.signal.aborted; }
    isDestroyed() { return false; }
    disableReplay() {}
    onProtocolFrame() {}
    endStream() {}
    onNonStreamResponse() {}

    onDelta({ textDelta, reasoningDelta, displayDelta }) {
        const display = typeof displayDelta === 'string' ? displayDelta : '';
        if (this.signal.aborted || !(display || textDelta || reasoningDelta)) return;
        this.observe('delta', { text: display, textDelta: textDelta ?? '', reasoningDelta: reasoningDelta ?? '', displayDelta: display });
    }

    onToolBatchDisplay(content) {
        if (!this.signal.aborted) this.observe('tool_display', { content });
    }

    createPresentationSink({ type, validate }) {
        let emitted = false;
        return async presentation => {
            this.signal.throwIfAborted();
            if (emitted) throw new Error('TURN_PRESENTATION_ALREADY_EMITTED');
            this.present(type, validate(presentation));
            emitted = true;
            return true;
        };
    }

    async beginUpstream(response) {
        if (response.ok) return true;
        this.onUpstreamError({ status: response.status, phase: 'initial' });
        if (this.onProviderFailure) response.body?.destroy();
        else {
            const body = await response.text();
            this.onProviderBody?.(response.status, body);
        }
        return false;
    }

    onUpstreamError({ status, phase, bodyText }) {
        this.errorCode = 'UPSTREAM_ERROR';
        if (typeof bodyText === 'string' || !this.replyDiagnostic) this.onProviderBody?.(status, bodyText);
        this.observe('upstream_error', { status, phase });
    }

    onExecutionError(error) {
        this.errorCode = error.code || 'TURN_FAILED';
        try { this.captureExecutionError?.(error); } catch { /* diagnostic only */ }
    }
    onModelIncomplete(errorCode) { this.errorCode = errorCode; }
    onModelFinal(outcome) {
        this.signal.throwIfAborted();
        try {
            this.committed = this.commit(outcome.content) !== false;
        } catch (error) {
            this.archiveFailed = error.name !== 'AbortError' && !error.code?.startsWith('WORK_');
            throw error;
        }
    }

    beginInteraction({ oneRingModule, oneRingMeta, messages, tavernInteraction }) {
        let settled = false;
        const run = (label, action) => {
            Promise.resolve().then(action).catch(error => console.error(`[${label}] Core interaction settlement failed`, error));
        };
        const settle = (completed, aiText) => {
            if (settled) return;
            settled = true;
            if (oneRingModule) {
                run('OneRing', () => {
                    if (!completed && typeof oneRingModule.markAIResponseAborted === 'function') {
                        return oneRingModule.markAIResponseAborted(oneRingMeta);
                    }
                    return oneRingMeta && typeof oneRingModule.recordAIResponseWithMeta === 'function'
                        ? oneRingModule.recordAIResponseWithMeta(oneRingMeta, aiText, { completed })
                        : oneRingModule.recordAIResponseFromMessages?.(messages, aiText, { completed });
                });
            }
            if (completed && typeof tavernInteraction?.commit === 'function') run('VCPTavern', () => tavernInteraction.commit());
        };
        return {
            accept: outcome => settle(this.committed === true, this.committed ? outcome.aiText : ''),
            fail: () => settle(false, '')
        };
    }
}

module.exports = { CoreTurnSink };
