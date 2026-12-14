const HttpTurnSink = require('./httpTurnSink');
// modules/handlers/streamHandler.js
const { StringDecoder } = require('string_decoder');
const vcpInfoHandler = require('../../vcpInfoHandler.js');
const contextBudget = require('../contextBudget.js');
const finalContextStore = require('../finalContextStore.js');
const { streamChunk, endStream } = require('../nativeModelTrajectory');
const roleDivider = require('../roleDivider.js');
const { formatToolResultBatch, projectToolBatchForUpstream, buildToolPayloadMessage } = require('../toolResultBatch.js');
const { NATIVE_CALL_ID, isMalformedFunctionCall, collectStreamToolCalls, admitNativeCalls, rejectionNotice, prepareNativeToolMessages } = require('../nativeToolLoop');
const protocolCorrection = require('../vcpLoop/protocolCorrection');
const { gateBusyAt } = require('../vcpLoop/breakpointCompaction');

const {
  extractReasoningText,
  removeReasoningFields,
  normalizeReasoningTag,
  shouldConvertReasoningForModel
} = require('../reasoningContentAdapter.js');
const {
  frameResidentProposalTurn,
  openResidentPresentation,
  hasResidentProposalSurface,
  hasResidentProposalIntent,
  isResidentProposalToolCall,
  residentProposalFailureCategory
} = require('../vcpLoop/residentPresentation.js');

const normalNativeStop = /^(?:stop|end_turn|stop_sequence|completed|eos|eos_token)$/i;
function terminalTextAfterLastBatch(data, ToolCallParser, pluginManager) {
  // [DONE] or a closed connection is transport state, not a model verdict.
  if (!data.completed || data.finishReason !== 'stop' || data.sawToolSignal ||
      data.malformedFunctionCall || (data.residentFrame && data.residentFrame.kind !== 'NONE')) return null;
  const text = ToolCallParser.stripReasoningBlocks(data.content);
  const trimmed = text.trimEnd();
  if (!trimmed || /(?:^|\n)[ \t]*<\s*\/?\s*(?:tool_call|function|parameter)$/i.test(trimmed)) return null;
  // A literal example in quoted Markdown is not a tool request.
  const marker = /<<<\s*\[|\[(?:END_)?TOOL_REQUEST\]|seed:\s*tool_call|<\s*\/?\s*(?:tool_call|function|parameter)(?:\s|=|>)/gi;
  const protectedRanges = protocolCorrection.collectProtectedRanges(text);
  for (const match of text.matchAll(marker)) {
    if (!protectedRanges.some(range => range.start <= match.index && match.index + match[0].length <= range.end)) return null;
  }
  const { validCalls, protocolErrors, hasUnclosedBlock } =
    protocolCorrection.inspectTextToolCalls(text, { ToolCallParser, pluginManager });
  return validCalls.length || protocolErrors.length || hasUnclosedBlock ? null : text;
}

async function streamUpstreamErrorAndEnd(sink, nextAiAPIResponse, originalModel, label = 'Tool Loop') {
  let errorBodyText = '';
  try {
    errorBodyText = await nextAiAPIResponse.text();
  } catch (e) {
    errorBodyText = e.message || '';
  }
  const status = nextAiAPIResponse.status;
  sink.onUpstreamError?.({ status, bodyText: errorBodyText, phase: label });
  console.error(`[StreamHandler Upstream Error] (${label}) Upstream returned status ${status}: ${errorBodyText}`);

  if (!sink.isClosed()) {
    let readableError = errorBodyText;
    try {
      const parsed = JSON.parse(errorBodyText);
      if (parsed?.error?.message) {
        readableError = parsed.error.message;
      } else if (parsed?.message) {
        readableError = parsed.message;
      }
    } catch (_) {}

    const errorContent = `\n\n> [!WARNING]\n> **上游API错误 (HTTP ${status})**: ${readableError || nextAiAPIResponse.statusText || '未知错误'}\n`;
    try {
      sink.onProtocolFrame(`data: ${JSON.stringify({
        id: `chatcmpl-VCP-tool-upstream-error-${Date.now()}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: originalModel || 'unknown',
        choices: [{ index: 0, delta: { content: errorContent }, finish_reason: 'stop' }],
      })}\n\n`);
      sink.endStream('data: [DONE]\n\n');
    } catch (writeErr) {
      console.error('[StreamHandler Upstream Error] Failed to write error to stream:', writeErr.message);
      try { sink.endStream(); } catch (e) { }
    }
  }
}

class StreamHandler {
  constructor(context) {
    this.context = context;
    this.config = context; // 兼容旧代码中的解构
  }

  handle(req, res, response) {
    return this.execute(new HttpTurnSink(req, res), response);
  }

  async execute(sink, firstAiAPIResponse) {
    const {
      apiUrl,
      apiKey,
      pluginManager,
      writeDebugLog,
      writeChatLog,
      webSocketServer,
      DEBUG_MODE,
      SHOW_VCP_OUTPUT,
      maxVCPLoopStream,
      apiRetries,
      apiRetryDelay,
      RAGMemoRefresh,
      enableRoleDivider,
      enableRoleDividerInLoop,
      roleDividerIgnoreList,
      roleDividerSwitches,
      roleDividerScanSwitches,
      roleDividerRemoveDisabledTags,
      touchRequestActivity,
      toolExecutor,
      ToolCallParser,
      abortController,
      originalBody,
      clientIp,
      _refreshRagBlocksIfNeeded,
      fetchWithRetry,
      vcpToolUseForbidden,
      apiConnectionTimeoutMs,
      semanticModelFallbackCandidates,
      oneRingResponseMeta,
      budgetGuard,
      shouldProcessMedia,
      shouldProcessMediaPlus,
      isTextOnlyForceTranslateModel,
      requestPreprocessorConfig,
      reasoningToContentEnabled: reasoningToContentGloballyEnabled,
      reasoningToContentTag,
      reasoningToContentModels
    } = this.context;

    const shouldShowVCP = SHOW_VCP_OUTPUT || this.context.forceShowVCP;
    const reasoningToContentEnabled = shouldConvertReasoningForModel(
      originalBody.model,
      reasoningToContentGloballyEnabled,
      reasoningToContentModels
    );
    const reasoningTag = normalizeReasoningTag(reasoningToContentTag);
    const id = originalBody.requestId || originalBody.messageId;
    const residentProposalFramingActive = hasResidentProposalSurface(originalBody.messages);
    const residentPresentationSink = openResidentPresentation(
      sink, residentProposalFramingActive, true, originalBody.model
    );
    let residentProposalExecuted = false;
    const failResidentProposalStream = (code) => {
      sink.disableReplay();
      if (!sink.isClosed()) {
        const payload = {
          id: `chatcmpl-resident-fail-${Date.now()}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: originalBody.model || 'unknown',
          choices: [{ index: 0, delta: { content: `
[AGENTSOSResident ${code}]
` }, finish_reason: 'stop' }]
        };
        try {
          sink.onProtocolFrame(`data: ${JSON.stringify(payload)}

`);
          sink.onProtocolFrame('data: [DONE]\n\n');
          sink.endStream();
        } catch (_) {}
      }
    };

    const waitForHandoff = async () => {
      console.log(`[Handoff] WAITING: requestId=${id}. 工具回执已发送；因 ready 暂缓下一轮上游 AI 请求，等待 Interrupt 或 cancel（最多2秒），尚未向 AI 派发。`);
      try {
        await this.context.handoffGate.wait();
      } catch (error) {
        if (error.name === 'AbortError') {
          console.log(`[Handoff] STOPPED before dispatch: requestId=${id}. ready 等待期间收到中止信号，本轮工具结果未触发下一次上游 AI 请求。`);
        }
        throw error;
      }
      if (!abortController.signal.aborted && !sink.isClosed()) {
        console.log(`[Handoff] RESUMING: requestId=${id}. 预约已取消或等待超时，恢复下一轮上游 AI 请求派发。`);
      }
    };

    const requiresTerminal = residentProposalFramingActive || require('../requestExecutionContext').isCoreTurn();
    let currentMessagesForLoop = originalBody.messages ? JSON.parse(JSON.stringify(originalBody.messages)) : [];
    let recursionDepth = 0;
    const maxRecursion = maxVCPLoopStream || 5;
    const maxCorrectionRetries = protocolCorrection.getMaxCorrectionRetries(this.context.maxProtocolCorrectionRetries);
    let correctionRetries = 0;
    let enteredToolExecution = false;
    let currentAIContentForLoop = '';
    let chatLogs = [];
    let oneRingAssistantTurnParts = [];
    let validUpstreamTurns = true;
    let prevValidUpstreamTurns = true;
    let completed = false;
    let finalContent;
    let upstreamIdleTimedOut = false;

    const containsImageUrlPart = (content) => Array.isArray(content) &&
      content.some(part => part?.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string');

    const maybeTranslateToolPayloadMedia = async (content) => {
      if (!containsImageUrlPart(content)) return content;

      const shouldTranslateToolMedia = shouldProcessMedia || isTextOnlyForceTranslateModel;
      if (!shouldTranslateToolMedia) return content;

      const processorName = pluginManager.messagePreprocessors.has('MultiModalProcessor')
        ? 'MultiModalProcessor'
        : 'ImageProcessor';
      if (!pluginManager.messagePreprocessors.has(processorName)) {
        if (DEBUG_MODE) console.warn(`[VCP Stream Loop] Tool payload contains image_url, but ${processorName} is unavailable. Forwarding original payload.`);
        return content;
      }

      const originalImageParts = content.filter(part => part?.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string');
      const payloadMessage = { role: 'user', content: JSON.parse(JSON.stringify(content)) };

      if (DEBUG_MODE) {
        console.log(`[VCP Stream Loop] Translating tool-returned image_url content via ${processorName}. textOnly=${!!isTextOnlyForceTranslateModel}, plus=${!!shouldProcessMediaPlus}`);
      }

      let translatedMessages;
      try {
        translatedMessages = await pluginManager.executeMessagePreprocessor(
          processorName,
          [payloadMessage],
          requestPreprocessorConfig || {}
        );
      } catch (pluginError) {
        console.error(`[VCP Stream Loop] Error translating tool-returned media via ${processorName}:`, pluginError);
        return content;
      }

      const translatedContent = translatedMessages?.[0]?.content;
      if (!Array.isArray(translatedContent)) return content;

      if (shouldProcessMediaPlus && !isTextOnlyForceTranslateModel) {
        const translatedWithoutImages = translatedContent.filter(part => part?.type !== 'image_url');
        return [
          ...translatedWithoutImages,
          ...JSON.parse(JSON.stringify(originalImageParts))
        ];
      }

      return translatedContent;
    };

    // 辅助函数：处理 AI 响应流 (优化版：直通转发 + 后台解析 + chunk 空闲超时保护)
    const readAIResponseStream = async (aiResponse, isInitialCall, terminalOnly) => {
      const aborted = () => abortController?.signal.aborted === true;
      return new Promise((resolve, reject) => {
        const decoder = new StringDecoder('utf8');
        let collectedContentThisTurn = '';
        let sseLineBuffer = '';
        let streamAborted = false;
        let keepAliveTimer = null;
        let chunkIdleTimer = null;
        let toolTailTimer = null;
        let streamSettled = false;
        const TOOL_TAIL_TIMEOUT_MS = 15000;
        const configuredIdleTimeout = Number(process.env.STREAM_CHUNK_IDLE_TIMEOUT_MS);
        const CHUNK_IDLE_TIMEOUT = Number.isFinite(configuredIdleTimeout) && configuredIdleTimeout > 0 ? configuredIdleTimeout : 90000; // 默认 90 秒（可通过 STREAM_CHUNK_IDLE_TIMEOUT_MS 配置）
        let message = { content: '', reasoning_content: '' };
        let clientReasoningBlockOpen = false;
        let clientReasoningEndsWithNewline = false;

        let deferredClientWrites = [];
        const writeProviderClientChunk = (chunk, parsedData, { textDelta = '', reasoningDelta = '' } = {}) => {
          const frame = { rawLine: chunk, parsedData, textDelta, reasoningDelta, displayDelta: parsedData?.choices?.[0]?.delta?.content };
          const keepalive = typeof chunk === 'string' && chunk.startsWith(': vcp-keepalive');
          if (!residentProposalFramingActive || keepalive) {
            return sink.onDelta(frame);
          }
          deferredClientWrites.push(frame);
          return true;
        };
        const flushDeferredClientWrites = () => {
          for (const item of deferredClientWrites) {
            if (sink.isClosed()) break;
            sink.onDelta(item);
          }
          deferredClientWrites = [];
        };
        const discardDeferredClientWrites = () => {
          deferredClientWrites = [];
        };
        const invalidResidentFrame = Object.freeze({
          clientContent: '',
          kind: 'INVALID',
          loopContent: '',
          toolCalls: Object.freeze([])
        });
        const incompleteStreamResult = () => {
          if (residentProposalFramingActive) {
            sink.disableReplay();
            discardDeferredClientWrites();
            return { content: '', message, residentFrame: invalidResidentFrame, completed: false };
          }
          return { ...result(), completed: false };
        };
        const writeResidentClientPrefix = (content) => {
          if (!content || sink.isClosed()) return;
          const payload = {
            id: `chatcmpl-resident-client-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: originalBody.model || 'unknown',
            choices: [{ index: 0, delta: { content }, finish_reason: null }]
          };
          sink.onDelta({ rawLine: `data: ${JSON.stringify(payload)}\n\n`, parsedData: payload, textDelta: content, reasoningDelta: '', displayDelta: content });
        };

        let finishReason = null;
        let nativeFinishReason = null;
        let malformedFunctionCall = false;
        let sawDone = false;
        let invalidPayload = false;
        let hasPayloadError = false;
        let upstreamEnded = false;
        let sawNativeToolCall = false;
        let nativeToolCallCommitted = false;
        let ownedNativeTurn = null;
        let invalidOwnedNativeTurn = false;
        let unframedProposal = false;
        let nativeRejection = null;
        const nativeToolFrames = [];
        const MAX_NATIVE_TOOL_BYTES = 4 * 1024 * 1024;
        let nativeToolBytes = 0;
        let nativeToolOverflow = false;

        const result = () => {
          const firstSettle = !streamSettled;
          streamSettled = true;
          if (toolTailTimer) clearTimeout(toolTailTimer);
          if (firstSettle && !streamAborted && !sawNativeToolCall && collectedContentThisTurn.trim().length === 0) {
            console.warn(
              `[VCP Stream Empty] requestId=${id || 'unknown'} model=${originalBody?.model || 'unknown'} ` +
              `status=${aiResponse?.status ?? 'unknown'} finishReason=${finishReason || 'none'} ` +
              `nativeFinishReason=${nativeFinishReason || 'none'} sawDone=${sawDone} ` +
              `reasoningChars=${message.reasoning_content.length} invalidPayload=${invalidPayload} malformedFC=${malformedFunctionCall}`
            );
          }
          const hasNativeToolCompletion = nativeToolCallCommitted || ownedNativeTurn !== null;
          return {
            content: collectedContentThisTurn, message, malformedFunctionCall,
            streamAborted, hasPayloadError, sawNativeToolCall: nativeToolCallCommitted,
            ownedNativeTurn, invalidOwnedNativeTurn, nativeRejection,
            finishReason, nativeFinishReason, sawToolSignal: sawNativeToolCall,
            completed: !streamAborted && !invalidPayload && aiResponse.ok && (
              (collectedContentThisTurn.trim().length > 0 &&
                (finishReason === 'stop' || (!finishReason && sawDone))) ||
              hasNativeToolCompletion
            )
          };
        };
        const observePayload = (parsedData) => {
          streamChunk(aiResponse, parsedData);
          // 首个上游调用的 usage 就是「最终上下文」快照那份请求体的真实计数。
          if (isInitialCall && parsedData?.usage) finalContextStore.recordUpstreamUsage(id, parsedData.usage);
          // 每一轮的真实用量都用来校准下一轮的预算估算。
          if (parsedData?.usage) budgetGuard?.noteUsage(parsedData.usage, aiResponse?.vcpAttemptModel);
          // 断点压缩按每轮的实际用量判断有没有过线。
          this.context.loopCompaction?.noteUsage(parsedData?.usage);
          if (parsedData?.error) {
            invalidPayload = true;
            hasPayloadError = true;
          }
          const choice = parsedData?.choices?.[0];
          if (isMalformedFunctionCall(choice)) {
            malformedFunctionCall = true;
            invalidPayload = true;
          }
          const delta = choice?.delta;
          const msg = choice?.message;
          if (terminalOnly && choice) {
            const reason = choice.finish_reason;
            const nativeReason = choice.native_finish_reason;
            const hasText = [delta, msg].some(part => part?.content != null && part.content !== '');
            const invalidPart = ['delta', 'message'].some(key =>
              Object.hasOwn(choice, key) && (!choice[key] || typeof choice[key] !== 'object' || Array.isArray(choice[key])));
            // A later gateway stop cannot repair a truncated, non-text, or
            // out-of-order terminal payload.
            if (invalidPart || (sawDone && (hasText || reason != null || nativeReason != null)) ||
                (finishReason && (hasText || (reason != null && reason !== finishReason))) ||
                (reason != null && typeof reason !== 'string') ||
                (nativeReason != null && (typeof nativeReason !== 'string' || !normalNativeStop.test(nativeReason))) ||
                [delta, msg].some(part =>
                  (part?.content != null && typeof part.content !== 'string') ||
                  (part?.role != null && part.role !== 'assistant') ||
                  (part?.tool_calls != null && !Array.isArray(part.tool_calls)))) invalidPayload = true;
          }
          if (
            (this.context.ownsNativeVcpTools && [delta, msg].some(p => p?.tool_calls != null && !Array.isArray(p.tool_calls))) ||
            (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) ||
            delta?.function_call ||
            (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) ||
            msg?.function_call ||
            ['tool_calls', 'function_call'].includes(choice?.finish_reason)
          ) {
            sawNativeToolCall = true;
          }
          const reason = parsedData?.choices?.[0]?.finish_reason;
          if (reason) finishReason = reason;
          const nativeReason = parsedData?.choices?.[0]?.native_finish_reason;
          if (nativeReason) nativeFinishReason = nativeReason;
        };

        const appendDelta = (delta) => {
          if (delta && delta.content) {
            collectedContentThisTurn += delta.content;
            message.content += delta.content;
            sink.observeAssistantText?.(delta.content);
          }

          const reasoningText = extractReasoningText(delta);
          if (reasoningText) {
            // 推理内容只保留在日志字段中，绝不混入 collectedContentThisTurn。
            // 客户端展示转换在独立副本上进行，避免进入 VCP Loop、OneRing 和日记。
            message.reasoning_content += reasoningText;
          }
          if (delta?.content || reasoningText) refreshToolTailTimer();
        };

        const transformParsedDataForClient = (parsedData) => {
          if (!parsedData || typeof parsedData !== 'object') return parsedData;

          if (!reasoningToContentEnabled) return parsedData;
          const transformed = JSON.parse(JSON.stringify(parsedData));
          const choice = transformed.choices?.[0];
          const delta = choice?.delta;
          if (!delta || typeof delta !== 'object') return transformed;

          const reasoningText = extractReasoningText(delta);
          const visibleContent = typeof delta.content === 'string' ? delta.content : '';
          let clientContent = '';

          if (reasoningText) {
            if (!clientReasoningBlockOpen) {
              clientContent += `<${reasoningTag}>\n`;
              clientReasoningBlockOpen = true;
            }
            clientContent += reasoningText;
            clientReasoningEndsWithNewline = /(?:\r\n|\r|\n)$/.test(reasoningText);
          }

          // 正文与推理同 chunk 出现时，先规范闭合思考块，再输出正文。
          if (visibleContent && clientReasoningBlockOpen) {
            clientContent += `${clientReasoningEndsWithNewline ? '' : '\n'}</${reasoningTag}>\n`;
            clientReasoningBlockOpen = false;
            clientReasoningEndsWithNewline = false;
          }
          clientContent += visibleContent;

          // 上游明确结束但没有正文时，也必须规范补齐闭合标签。
          if (choice.finish_reason && clientReasoningBlockOpen) {
            clientContent += `${clientReasoningEndsWithNewline ? '' : '\n'}</${reasoningTag}>\n`;
            clientReasoningBlockOpen = false;
            clientReasoningEndsWithNewline = false;
          }

          removeReasoningFields(delta);
          if (clientContent) {
            delta.content = clientContent;
          } else if (Object.prototype.hasOwnProperty.call(delta, 'content')) {
            delete delta.content;
          }

          return transformed;
        };

        const forwardVisiblePacket = (packet, source) => {
          const delta = source?.choices?.[0]?.delta;
          const choice = packet.choices?.[0];
          // The loop emits the final stop after it has settled any server-owned tools.
          if (choice && (terminalOnly || choice.finish_reason === 'stop')) choice.finish_reason = null;
          writeProviderClientChunk(`data: ${JSON.stringify(packet)}\n`, packet, {
            textDelta: typeof delta?.content === 'string' ? delta.content : '',
            reasoningDelta: extractReasoningText(delta)
          });
        };
        // Defer only FC data and its terminal choice; visible text still streams immediately.
        const forwardClientPayload = (parsedData) => {
          if (!hasPayloadError && !sawNativeToolCall &&
              parsedData?.choices?.[0]?.finish_reason === 'content_filter' &&
              !collectedContentThisTurn.trim() && !message.reasoning_content &&
              /hydrogen/i.test(aiResponse?.vcpAttemptModel || originalBody?.model || '')) {
            console.warn(`[VCP Stream Recovery] requestId=${id || 'unknown'} Hydrogen 空 content_filter，按上游 MALFORMED_FUNCTION_CALL 映射处理。`);
            malformedFunctionCall = true;
            invalidPayload = true;
            return;
          }
          const transformed = transformParsedDataForClient(parsedData);
          if (!Array.isArray(transformed?.choices) || !sawNativeToolCall) {
            forwardVisiblePacket(transformed, parsedData);
            return;
          }

          const immediate = [];
          const pending = [];
          for (const choice of transformed.choices) {
            const fc = { index: choice.index };
            const visible = { ...choice };
            for (const key of ['delta', 'message']) {
              const payload = choice[key];
              if (!payload || typeof payload !== 'object') continue;
              const { tool_calls, function_call, ...rest } = payload;
              if (tool_calls !== undefined || function_call !== undefined) {
                fc[key] = {
                  ...(tool_calls !== undefined ? { tool_calls } : {}),
                  ...(function_call !== undefined ? { function_call } : {})
                };
                visible[key] = rest;
              }
            }

            if (choice.finish_reason && ['tool_calls', 'function_call', 'stop'].includes(choice.finish_reason)) {
              fc.finish_reason = choice.finish_reason;
              visible.finish_reason = null;
              if (visible.native_finish_reason != null) {
                fc.native_finish_reason = visible.native_finish_reason;
                delete visible.native_finish_reason;
              }
            }
            if (Object.keys(fc).length > 1) {
              fc.delta ??= {};
              fc.finish_reason ??= null;
              pending.push(fc);
              if (Object.keys(visible.delta || visible.message || {}).length > 0) immediate.push(visible);
            } else {
              immediate.push(visible);
            }
          }

          if (pending.length && !nativeToolOverflow) {
            const frame = `data: ${JSON.stringify({ ...transformed, usage: undefined, choices: pending })}\n\n`;
            nativeToolBytes += Buffer.byteLength(frame);
            if (nativeToolBytes > MAX_NATIVE_TOOL_BYTES) {
              nativeToolOverflow = true;
              invalidPayload = true;
              nativeToolFrames.length = 0;
            } else {
              nativeToolFrames.push(frame);
            }
          }
          if (immediate.length || !pending.length || transformed.usage) {
            forwardVisiblePacket({ ...transformed, choices: immediate }, parsedData);
          }
        };

        const commitNativeToolFrames = () => {
          if (terminalOnly || !nativeToolFrames.length || !sawNativeToolCall || invalidPayload || streamAborted ||
              abortController?.signal.aborted || !aiResponse.ok || sink.isClosed() ||
              !(['tool_calls', 'function_call', 'stop'].includes(finishReason) || (!finishReason && sawDone))) return;
          const entries = collectStreamToolCalls(nativeToolFrames);
          const batch = (residentProposalFramingActive || this.context.ownsNativeVcpTools)
            ? admitNativeCalls(entries, name => (!this.context.ownsNativeVcpTools && name === 'AGENTSOSResident') || !!pluginManager?.getPlugin?.(name))
            : null;
          if (batch?.normalized.some(hasResidentProposalIntent)) {
            unframedProposal = true;
            return;
          }
          if (this.context.ownsNativeVcpTools) {
            const { calls, normalized } = batch;
            const notice = rejectionNotice(batch, originalBody);
            const canPotentiallyRetryAllRejected =
              !calls.length &&
              batch.rejected.length > 0 &&
              !vcpToolUseForbidden &&
              typeof fetchWithRetry === 'function' &&
              !enteredToolExecution && correctionRetries < maxCorrectionRetries &&
              !ToolCallParser.endsWithCompleteToolRequest?.(collectedContentThisTurn);
            if (notice && !canPotentiallyRetryAllRejected) sink.onProtocolFrame(`data: ${JSON.stringify({ object:'chat.completion.chunk', model:originalBody.model, choices:[{ index:0, delta:{content:notice}, finish_reason:null }] })}\n\n`);
            if (batch.rejected.length > 0) {
              nativeRejection = {
                notice,
                noticeEmitted: Boolean(notice && !canPotentiallyRetryAllRejected),
                rejected: batch.rejected,
                acceptedCount: calls.length,
                diagnostics: protocolCorrection.diagnoseNativeBatch(entries, batch, pluginManager)
              };
            }
            if (!calls.length) {
              invalidOwnedNativeTurn = !ToolCallParser.endsWithCompleteToolRequest?.(collectedContentThisTurn);
              invalidPayload = invalidOwnedNativeTurn;
              return;
            }
            ownedNativeTurn = { calls, normalized };
            if (process.env.VCP_FC_FORWARD_TO_CLIENT === 'true') {
              writeProviderClientChunk(`data: ${JSON.stringify({
                object: 'chat.completion.chunk',
                model: originalBody.model,
                choices: [{ index: 0, delta: {
                  tool_calls: calls.map((call, index) => ({ ...call, index })),
                }, finish_reason: null }],
              })}\n\n`);
            }
            return;
          }
          for (const frame of nativeToolFrames) writeProviderClientChunk(frame);
          nativeToolCallCommitted = true;
        };
        const writeClientReasoningCloseChunk = () => {
          if (!reasoningToContentEnabled || !clientReasoningBlockOpen || sink.isClosed()) {
            return;
          }

          const closePrefix = clientReasoningEndsWithNewline ? '' : '\n';
          clientReasoningBlockOpen = false;
          clientReasoningEndsWithNewline = false;
          const closePayload = {
            id: `chatcmpl-VCP-reasoning-close-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: originalBody.model || 'unknown',
            choices: [{
              index: 0,
              delta: { content: `${closePrefix}</${reasoningTag}>\n` },
              finish_reason: null
            }]
          };
          writeProviderClientChunk(`data: ${JSON.stringify(closePayload)}\n\n`, closePayload);
        };
        const canTakeToolTail = () =>
          !terminalOnly && !requiresTerminal && !streamSettled && !streamAborted && !hasPayloadError && aiResponse.ok &&
          !vcpToolUseForbidden && !abortController?.signal.aborted &&
          !sink.isClosed() &&
          (!finishReason || ['stop', 'tool_calls', 'function_call'].includes(finishReason) || malformedFunctionCall) &&
          !sseLineBuffer.trim() &&
          ToolCallParser.endsWithCompleteToolRequest?.(collectedContentThisTurn) === true;

        const takeToolTail = (reason) => {
          if (!canTakeToolTail()) return false;
          streamSettled = true;
          if (toolTailTimer) clearTimeout(toolTailTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          abortController?.signal.removeEventListener('abort', abortHandler);
          writeClientReasoningCloseChunk();
          console.warn(`[VCP Stream ToolTail] requestId=${id || 'unknown'} reason=${reason}；完整工具尾部接管，关闭旧上游流并继续 ToolLoop。`);
          aiResponse.body?.destroy();
          resolve({ ...result(), malformedFunctionCall: false, completed: true });
          return true;
        };

        const refreshToolTailTimer = () => {
          if (toolTailTimer) clearTimeout(toolTailTimer);
          toolTailTimer = null;
          if (!streamSettled && !vcpToolUseForbidden &&
              ToolCallParser.endsWithCompleteToolRequest?.(collectedContentThisTurn) === true) {
            toolTailTimer = setTimeout(() => takeToolTail('tool_tail_idle_15s'), TOOL_TAIL_TIMEOUT_MS);
          }
        };

        // 🌟 核心修复：注入 SSE 幽灵心跳保活，防止上游卡顿时浏览器假死
        keepAliveTimer = setInterval(() => {
          if (!sink.isClosed()) {
            try {
              writeProviderClientChunk(': vcp-keepalive\n\n');
            } catch (e) {
              // Ignore errors
            }
          }
        }, 5000); // 5秒发一次心跳

        // 🌟 新增：chunk 级空闲超时保护
        // 如果连续 CHUNK_IDLE_TIMEOUT 毫秒未收到任何上游 data chunk，
        // 则判定上游流已冻结，主动中止并 resolve，防止无限挂起
        const resetChunkIdleTimer = () => {
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          chunkIdleTimer = setTimeout(() => {
            if (streamSettled || streamAborted) return;
            if (takeToolTail('upstream_idle')) return;
            console.warn(`[Stream IdleTimeout] No upstream chunk received for ${CHUNK_IDLE_TIMEOUT / 1000}s. Assuming stream stalled. Forcing end.`);
            upstreamIdleTimedOut = true;
            streamAborted = true;
            const outcome = result();
            if (keepAliveTimer) clearInterval(keepAliveTimer);
            abortController?.signal.removeEventListener('abort', abortHandler);
            if (aiResponse.body && !aiResponse.body.destroyed) {
              aiResponse.body.destroy();
            }
            resolve(outcome);
          }, CHUNK_IDLE_TIMEOUT);
        };
        resetChunkIdleTimer(); // 启动首次空闲计时

        const abortHandler = () => {
          if (streamSettled) return;
          streamAborted = true;
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (DEBUG_MODE) console.log('[Stream Abort] Abort signal received, stopping stream processing.');
          if (abortController?.signal) abortController.signal.removeEventListener('abort', abortHandler);
          if (aiResponse.body && !aiResponse.body.destroyed) aiResponse.body.destroy();
          resolve(result());
        };

        if (abortController?.signal) {
          abortController.signal.addEventListener('abort', abortHandler);
          if (abortController.signal.aborted) abortHandler();
        }

        aiResponse.body.on('close', () => {
          if (streamSettled || upstreamEnded) return;
          if (takeToolTail('upstream_close')) return;
          streamAborted = true;
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (abortController?.signal) abortController.signal.removeEventListener('abort', abortHandler);
          resolve(result());
        });

        aiResponse.body.on('data', chunk => {
          if (streamSettled || streamAborted) return;
          resetChunkIdleTimer(); // 每收到一个 chunk 就重置空闲计时器
          touchRequestActivity?.();

          const chunkString = decoder.write(chunk);
          sseLineBuffer += chunkString;

          // 按行处理：既保证了转发的实时性，又解决了 [DONE] 跨包截断的问题
          // 使用更健壮的正则拆分，处理 \r\n, \n, \r (SSE 规范允许这三种换行符)
          let lines = sseLineBuffer.split(/\r\n|\r|\n/);
          sseLineBuffer = lines.pop(); // 最后一项可能是截断的，留到下一轮

          for (const line of lines) {
            const trimmedLine = line.trim();
            const isDoneLine = trimmedLine === 'data: [DONE]' || trimmedLine === 'data:[DONE]';
            if (isDoneLine) sawDone = true;
            let parsedData = null;

            if (trimmedLine.startsWith('data:')) {
              const jsonData = trimmedLine.substring(5).trim();
              if (jsonData && jsonData !== '[DONE]') {
                try {
                  parsedData = JSON.parse(jsonData);
                  observePayload(parsedData);
                  // 后台始终收集未经展示转换的原始 delta。
                  appendDelta(parsedData.choices?.[0]?.delta);
                } catch (e) { invalidPayload = true; hasPayloadError = true; }
              }
            }

            // Failed terminal payloads must not end the frontend listener before recovery.
            if (malformedFunctionCall) continue;
            // 转发时才将 reasoning 字段改写成标签化正文；内部处理仍使用原始 parsedData。
            if (!sink.isClosed()) {
              try {
                if (isDoneLine) {
                  writeClientReasoningCloseChunk();
                } else if (parsedData) {
                  forwardClientPayload(parsedData);
                } else {
                  // 保留空行，因为 SSE 依靠空行分隔消息块。
                  writeProviderClientChunk(line + '\n');
                }
              } catch (writeError) {
                streamAborted = true;
              }
            }
          }
        });

        aiResponse.body.on('end', () => {
          if (streamSettled) return;
          upstreamEnded = true;
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          const remainingString = decoder.end();
          if (remainingString) {
            sseLineBuffer += remainingString;
          }

          // 处理最后剩余的 buffer并转发
          if (sseLineBuffer.length > 0) {
            const trimmedLine = sseLineBuffer.trim();
            const isDoneLine = trimmedLine === 'data: [DONE]' || trimmedLine === 'data:[DONE]';
            if (isDoneLine) sawDone = true;
            let parsedData = null;

            if (trimmedLine.startsWith('data:')) {
              const jsonData = trimmedLine.substring(5).trim();
              if (jsonData && jsonData !== '[DONE]') {
                try {
                  parsedData = JSON.parse(jsonData);
                  observePayload(parsedData);
                  appendDelta(parsedData.choices?.[0]?.delta);
                } catch (e) { invalidPayload = true; hasPayloadError = true; }
              }
            }

            if (!sink.isClosed()) {
              try {
                if (isDoneLine) {
                  writeClientReasoningCloseChunk();
                } else if (parsedData && !malformedFunctionCall) {
                  forwardClientPayload(parsedData);
                  writeProviderClientChunk('\n');
                } else {
                  if (!malformedFunctionCall) writeProviderClientChunk(sseLineBuffer + '\n');
                }
              } catch (e) { }
            }
          }

          sseLineBuffer = '';
          if (!finishReason && !sawDone && takeToolTail('upstream_end_without_terminal')) return;
          writeClientReasoningCloseChunk();
          try {
            commitNativeToolFrames();
          } catch {
            streamAborted = true;
          }
          if (abortController?.signal) abortController.signal.removeEventListener('abort', abortHandler);
          let residentFrame = null;
          let finalLoopContent = collectedContentThisTurn;
          if (residentProposalFramingActive || unframedProposal) {
            sink.disableReplay();
            residentFrame = frameResidentProposalTurn(collectedContentThisTurn, ToolCallParser);
            if (unframedProposal || (sawNativeToolCall && residentFrame.kind !== 'NONE')) residentFrame = invalidResidentFrame;
            if (residentFrame.kind === 'NONE') {
              flushDeferredClientWrites();
            } else if (residentFrame.kind === 'RESIDENT_PROPOSAL') {
              discardDeferredClientWrites();
              writeResidentClientPrefix(residentFrame.clientContent);
              finalLoopContent = residentFrame.loopContent;
            } else {
              discardDeferredClientWrites();
              finalLoopContent = '';
            }
          }
          resolve({ ...result(), content: finalLoopContent, residentFrame });
        });

        aiResponse.body.on('error', streamError => {
          if (streamSettled) return;
          if (takeToolTail('upstream_error')) return;
          if (toolTailTimer) clearTimeout(toolTailTimer);
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (abortController?.signal) abortController.signal.removeEventListener('abort', abortHandler);
          if (streamAborted || streamError.name === 'AbortError' || streamError.type === 'aborted') {
            streamAborted = true;
            resolve(result());
            return;
          }
          console.error('Error reading AI response stream:', streamError);
          if (!sink.hasEnded()) {
            try {
              writeProviderClientChunk(`data: ${JSON.stringify({ error: 'STREAM_READ_ERROR', message: streamError.message })}\n\n`);
              sink.endStream();
            } catch (e) { }
          }
          streamSettled = true;
          reject(streamError);
        });
      }).then(result => {
        endStream(aiResponse, result.completed ? null : 'UPSTREAM_STREAM_INCOMPLETE', aborted());
        return result;
      }, error => {
        endStream(aiResponse, 'UPSTREAM_STREAM_READ_FAILED', aborted());
        throw error;
      });
    };

    // Only normal body content is eligible; never recover tools from reasoning or error diagnostics.
    const acceptMalformedToolTurn = (data) => {
      if (requiresTerminal || !data.malformedFunctionCall || data.streamAborted || data.hasPayloadError ||
          vcpToolUseForbidden || abortController?.signal.aborted || sink.isClosed()) return null;
      const calls = ToolCallParser.parse(data.content);
      if (calls.length === 0) return null;
      console.warn(`[VCP Stream Recovery] requestId=${id || 'unknown'} MALFORMED_FUNCTION_CALL，但正文含 ${calls.length} 个可解析 VCP 工具请求；保留正文交由 ToolLoop 执行，不重生成、不执行原生 FC。`);
      return { ...data, completed: true };
    };

    const noteLoopRequest = (body) => {
      budgetGuard?.noteRequest(body);
      return body;
    };

    /**
     * 工具循环每次再发上游之前的预算检查。返回要发送的请求体；返回 null 表示已超预算、
     * 已向客户端说明并结束响应，调用方应退出循环。
     * 超预算时先把本轮之前的工具结果压缩成摘要（当前轮不动），仍然超才停止。
     */
    // 断点压缩（modules/vcpLoop/breakpointCompaction.js）：工具结果之后、派发下一轮之前是一个断点。
    // 过了压缩线就在旁边发存档；存档回来了，把切点之前的消息换成存档（原地改），本轮保护起点随之前移。
    const loopBreakpoint = async (roundStartIndex) => {
      const loopCompaction = this.context.loopCompaction;
      if (!loopCompaction) return roundStartIndex;
      loopCompaction.atBreakpoint({ kind: 'tool', gateBusy: gateBusyAt(this.context), messages: currentMessagesForLoop });
      const spliced = await loopCompaction.spliceAt(currentMessagesForLoop);
      return spliced ? roundStartIndex - (spliced.replaced - (currentMessagesForLoop.length - spliced.kept)) : roundStartIndex;
    };
    // 记下每一轮实际发出的请求：存档用同一份请求体加一句指令发出，命中缓存。
    const noteLoopSend = (body, round) => this.context.loopCompaction?.noteSent({
      round, sentCount: body.messages?.length ?? 0, loopCount: currentMessagesForLoop.length, body,
    });

    const prepareLoopRequest = (roundStartIndex) => {
      const build = () => projectToolBatchForUpstream({ ...originalBody, messages: currentMessagesForLoop, stream: true });
      let body = build();
      if (!budgetGuard?.active) return body;
      let check = budgetGuard.check(body, 'tool_loop', { silent: budgetGuard.enforcing });
      if (check.over && budgetGuard.enforcing) {
        const slimmed = contextBudget.slimToFit(currentMessagesForLoop, roundStartIndex, () => budgetGuard.check(build(), 'tool_loop', { silent: true }).over);
        if (slimmed > 0) {
          body = build();
          const before = check.estimated;
          check = budgetGuard.check(body, 'tool_loop', { silent: true });
          console.warn(`[ContextBudget] 工具循环超预算，已压缩 ${slimmed} 条较早的工具结果: requestId=${id || 'none'} ${before} -> ${check.estimated} / ${check.limit}`);
        }
      }
      if (check.over && budgetGuard.enforcing) {
        console.warn(`[ContextBudget] 工具循环已停止: requestId=${id || 'none'} estimated=${check.estimated} limit=${check.limit}`);
        if (!sink.isClosed()) {
          try {
            sink.onProtocolFrame(`data: ${JSON.stringify({
              id: `chatcmpl-VCP-context-budget-${Date.now()}`,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: originalBody.model || 'unknown',
              vcp_incomplete: true,
              vcp_context_budget: { stage: 'tool_loop', estimated: check.estimated, limit: check.limit },
              choices: [{ index: 0, delta: {
                content: `\n\n> [!WARNING]\n> ${contextBudget.exceededMessage(check, 'tool_loop', budgetGuard.breakdown(body))}\n`
              }, finish_reason: 'stop' }],
            })}\n\n`);
            sink.endStream('data: [DONE]\n\n');
          } catch (e) {
            try { sink.endStream(); } catch (_) { }
          }
        }
        return null;
      }
      return noteLoopRequest(body);
    };

    // Semantic recovery is per upstream turn, separate from transport retries and tool execution.
    const processAIResponseStreamHelper = async (aiResponse, isInitialCall, terminalOnly = false) => {
      let data = await readAIResponseStream(aiResponse, isInitialCall, terminalOnly);
      // There is no protocol-correction request after the final allowed batch.
      if (terminalOnly) return data;
      if (data.streamAborted || data.hasPayloadError) return { ...data, content: '', completed: false };

      if (!data.malformedFunctionCall) return data;
      if (abortController?.signal.aborted || data.streamAborted || sink.isClosed()) return data;

      const accepted = acceptMalformedToolTurn(data);
      if (accepted) return accepted;

      // Never replay visible body; only complete parsed body tools can survive malformed FC.
      if (!data.content.trim() && !data.message.reasoning_content) {
        // Internal ToolLoop continuation only: reuse processed messages; never re-enter handle/preprocessors.
        currentMessagesForLoop.push({
          role: 'user',
          content: '[系统提示]你的上一个回复在思维链里输出了call导致报错，不要在思维链里输出call啦，正常回复用户的回复吧！'
        });
        const heartbeat = setInterval(() => {
          if (!sink.isClosed()) {
            try { sink.onProtocolFrame(': vcp-recovery-keepalive\n\n'); } catch (_) {}
          }
        }, 5000);
        heartbeat.unref?.();
        let response;
        try {
          console.warn(`[VCP Stream Recovery] requestId=${id || 'unknown'} 上游 HTTP ${aiResponse.status} 返回 MALFORMED_FUNCTION_CALL；正在 ToolLoop 内追加 user 纠偏消息并直接补发上游（第 1/1 次，不经过预消息处理管线，不结束前端 SSE）。`);
          response = await fetchWithRetry(`${apiUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
              Accept: 'text/event-stream'
            },
            body: JSON.stringify(noteLoopRequest(projectToolBatchForUpstream({
              ...originalBody, messages: currentMessagesForLoop, stream: true
            }))),
            signal: abortController.signal
          }, {
            retries: 1, delay: apiRetryDelay, debugMode: DEBUG_MODE,
            connectionTimeout: apiConnectionTimeoutMs
          });
        } finally {
          clearInterval(heartbeat);
        }
        if (abortController.signal.aborted || sink.isClosed()) {
          return { ...data, content: '', completed: false };
        }
        if (!response.ok) {
          await streamUpstreamErrorAndEnd(sink, response, originalBody.model, 'Malformed FC Recovery');
          return { ...data, content: '', completed: false };
        }
        data = await readAIResponseStream(response, false);
        if (data.streamAborted || data.hasPayloadError) return { ...data, content: '', completed: false };
        if (!data.malformedFunctionCall) return data;
        const acceptedRecovery = acceptMalformedToolTurn(data);
        if (acceptedRecovery) return acceptedRecovery;
      }

      if (!abortController.signal.aborted && !sink.isClosed()) {
        sink.onProtocolFrame(`data: ${JSON.stringify({
          object: 'chat.completion.chunk', model: originalBody.model,
          choices: [{ index: 0, delta: {
            content: '\n[ERROR] 上游生成失败：MALFORMED_FUNCTION_CALL。恢复未成功或已有输出；本轮工具未执行。\n'
          }, finish_reason: null }]
        })}\n\n`);
      }
      // Let the outer handler own the single final stop/DONE; invalid tool text stays out of ToolLoop.
      return { ...data, content: '', completed: false };
    };

    // --- 初始 AI 调用 ---
    if (DEBUG_MODE) console.log('[VCP Stream Loop] Processing initial AI call.');
    let initialAIResponseData = await processAIResponseStreamHelper(firstAiAPIResponse, true);
    let lastAIResponseData = initialAIResponseData;
    let lastTurnFinishReason = initialAIResponseData.finishReason || null;
    let lastTurnSawNativeToolCall = Boolean(initialAIResponseData.sawNativeToolCall);
    let currentResidentFrame = initialAIResponseData.residentFrame || null;
    if (currentResidentFrame?.kind === 'INVALID') {
      failResidentProposalStream('PROPOSAL_SEQUENCE_REJECTED');
      return;
    }
    validUpstreamTurns = initialAIResponseData.completed;
    currentAIContentForLoop = initialAIResponseData.content;
    if (writeChatLog) chatLogs.push({ request: originalBody, response: initialAIResponseData.message });
    if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
      oneRingAssistantTurnParts.push(currentAIContentForLoop);
    }

    // --- VCP 循环 ---
    while (!upstreamIdleTimedOut && recursionDepth < maxRecursion) {
      // A truncated/invalid provider turn is display data, never an execution
      // acceptance point. Do not dispatch even a syntactically complete prefix.
      const rejectedBeforeExecution = !enteredToolExecution && lastAIResponseData.invalidOwnedNativeTurn &&
        lastAIResponseData.nativeRejection?.acceptedCount === 0 && !lastAIResponseData.hasPayloadError &&
        !lastAIResponseData.streamAborted && !lastAIResponseData.malformedFunctionCall;
      if (!validUpstreamTurns && !rejectedBeforeExecution) {
        sink.disableReplay();
        if (!sink.isClosed() && !abortController?.signal.aborted) {
          try {
            sink.onProtocolFrame(`data: ${JSON.stringify({
              model: originalBody.model, object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: '\n[STREAM_INCOMPLETE: 工具执行已停止，上游响应不完整]\n' }, finish_reason: 'stop' }]
            })}\n\n`);
            sink.onProtocolFrame('data: [DONE]\n\n');
            sink.endStream();
          } catch (_) {}
        }
        break;
      }
      if (sink.isClosed()) break;
      // 检查中止信号
      if (abortController && abortController.signal.aborted) {
        if (DEBUG_MODE) console.log('[VCP Stream Loop] Abort detected, exiting loop.');
        break;
      }

      const roundStartIndex = currentMessagesForLoop.length;
      const nativeTurn = lastAIResponseData.ownedNativeTurn;
      const nativeReasoning = lastAIResponseData.message?.reasoning_content;
      const canRetryRejectedNative = Boolean(
        rejectedBeforeExecution &&
        !vcpToolUseForbidden &&
        typeof fetchWithRetry === 'function' &&
        !enteredToolExecution && correctionRetries < maxCorrectionRetries &&
        !abortController?.signal.aborted &&
        !sink.isClosed()
      );

      if (canRetryRejectedNative) {
        correctionRetries += 1;
        const assistantBody = (currentAIContentForLoop && currentAIContentForLoop.trim())
          ? currentAIContentForLoop
          : '（上一轮发起了格式无效的原生工具调用）';
        let partialAssistant = [{ role: 'assistant', content: assistantBody }];
        if (enableRoleDivider && enableRoleDividerInLoop) {
          partialAssistant = roleDivider.process(partialAssistant, {
            ignoreList: roleDividerIgnoreList,
            switches: roleDividerSwitches,
            scanSwitches: roleDividerScanSwitches,
            removeDisabledTags: roleDividerRemoveDisabledTags,
            skipCount: 0
          });
        }
        currentMessagesForLoop.push(...partialAssistant);
        currentMessagesForLoop.push({
          role: 'user',
          content: protocolCorrection.buildNativeCorrectionPrompt(lastAIResponseData.nativeRejection.diagnostics)
        });
        console.warn(`[VCP Protocol Correction] requestId=${id || 'unknown'} 原生 FC 整批被拒，正在内存纠偏重试（第 ${correctionRetries}/${maxCorrectionRetries} 次）`);
        if (currentAIContentForLoop && currentAIContentForLoop.trim() && !sink.isClosed()) {
          try {
            sink.onProtocolFrame(`data: ${JSON.stringify({
              id: `chatcmpl-VCP-separator-${Date.now()}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: '\n' }, finish_reason: null }],
            })}\n\n`);
          } catch (_) {}
        }
        const retryKeepAlive = setInterval(() => {
          touchRequestActivity?.();
          if (!sink.isClosed()) {
            try { sink.onProtocolFrame(': vcp-correction-keepalive\n\n'); } catch (_) {}
          }
        }, 5000);
        retryKeepAlive.unref?.();
        let retryAiResponse;
        try {
          if (this.context.handoffGate?.isReady()) await waitForHandoff();
          if (abortController.signal.aborted || sink.isClosed()) break;
          const retryBody = prepareLoopRequest(roundStartIndex);
          if (!retryBody) { completed = false; break; }
          retryAiResponse = await fetchWithRetry(
            `${apiUrl}/v1/chat/completions`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
                Accept: 'text/event-stream',
              },
              body: JSON.stringify(retryBody),
              signal: abortController.signal,
            },
            { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates }
          );
        } finally {
          clearInterval(retryKeepAlive);
        }
        if (!retryAiResponse.ok) {
          sink.onUpstreamError?.({ status: retryAiResponse.status, phase: 'Native Protocol Correction' });
          completed = false;
          break;
        }
        const retryAIResponseData = await processAIResponseStreamHelper(retryAiResponse, false);
        lastAIResponseData = retryAIResponseData;
        lastTurnSawNativeToolCall = Boolean(retryAIResponseData.sawNativeToolCall);
        lastTurnFinishReason = retryAIResponseData.finishReason || null;
        validUpstreamTurns = prevValidUpstreamTurns && retryAIResponseData.completed;
        currentAIContentForLoop = retryAIResponseData.content;
        if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
          oneRingAssistantTurnParts.push(currentAIContentForLoop);
        }
        if (writeChatLog) {
          chatLogs.push({ request: { messages: currentMessagesForLoop }, response: retryAIResponseData.message });
        }
        continue;
      }

      let assistantMessages = [nativeTurn ? {
        role: 'assistant',
        content: currentAIContentForLoop || null,
        ...(nativeReasoning ? { reasoning_content: nativeReasoning } : {}),
        tool_calls: nativeTurn.calls
      } : { role: 'assistant', content: currentAIContentForLoop }];
      if (enableRoleDivider && enableRoleDividerInLoop) {
        assistantMessages = roleDivider.process(assistantMessages, {
          ignoreList: roleDividerIgnoreList,
          switches: roleDividerSwitches,
          scanSwitches: roleDividerScanSwitches,
          removeDisabledTags: roleDividerRemoveDisabledTags,
          skipCount: 0
        });
      }
      currentMessagesForLoop.push(...assistantMessages);

      let textProtocolErrors = [];
      let toolCalls;
      if (vcpToolUseForbidden || lastTurnSawNativeToolCall || lastAIResponseData.invalidOwnedNativeTurn) {
        toolCalls = [];
      } else if (nativeTurn) {
        toolCalls = nativeTurn.normalized;
      } else {
        const textInspection = protocolCorrection.inspectTextToolCalls(currentAIContentForLoop, {
          ToolCallParser,
          pluginManager
        });
        toolCalls = textInspection.validCalls;
        textProtocolErrors = textInspection.protocolErrors;
      }

      if (toolCalls.length === 0 && textProtocolErrors.length > 0) {
        const isLengthTruncated = lastTurnFinishReason === 'length' || lastAIResponseData?.nativeFinishReason === 'length';
        const canRetryText =
          !isLengthTruncated &&
          typeof fetchWithRetry === 'function' &&
          !enteredToolExecution && correctionRetries < maxCorrectionRetries &&
          !abortController?.signal.aborted &&
          !sink.isClosed();
        if (canRetryText) {
          correctionRetries += 1;
          currentMessagesForLoop.push({
            role: 'user',
            content: protocolCorrection.buildTextCorrectionPrompt(textProtocolErrors)
          });
          console.warn(`[VCP Protocol Correction] requestId=${id || 'unknown'} 文本工具协议校验失败 (${textProtocolErrors.map(e => e.errorCode).join(', ')})，正在内存纠偏重试（第 ${correctionRetries}/${maxCorrectionRetries} 次）`);
          if (!sink.isClosed()) {
            try {
              sink.onProtocolFrame(`data: ${JSON.stringify({
                id: `chatcmpl-VCP-separator-${Date.now()}`,
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { content: '\n' }, finish_reason: null }],
              })}\n\n`);
            } catch (_) {}
          }
          const retryKeepAlive = setInterval(() => {
            touchRequestActivity?.();
            if (!sink.isClosed()) {
              try { sink.onProtocolFrame(': vcp-correction-keepalive\n\n'); } catch (_) {}
            }
          }, 5000);
          retryKeepAlive.unref?.();
          let retryAiResponse;
          try {
            if (this.context.handoffGate?.isReady()) await waitForHandoff();
            if (abortController.signal.aborted || sink.isClosed()) break;
            const retryBody = prepareLoopRequest(roundStartIndex);
            if (!retryBody) { completed = false; break; }
            retryAiResponse = await fetchWithRetry(
              `${apiUrl}/v1/chat/completions`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${apiKey}`,
                  Accept: 'text/event-stream',
                },
                body: JSON.stringify(retryBody),
                signal: abortController.signal,
              },
              { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates }
            );
          } finally {
            clearInterval(retryKeepAlive);
          }
          if (!retryAiResponse.ok) {
            sink.onUpstreamError?.({ status: retryAiResponse.status, phase: 'Text Protocol Correction' });
            completed = false;
            break;
          }
          const retryAIResponseData = await processAIResponseStreamHelper(retryAiResponse, false);
          lastAIResponseData = retryAIResponseData;
          lastTurnSawNativeToolCall = Boolean(retryAIResponseData.sawNativeToolCall);
          lastTurnFinishReason = retryAIResponseData.finishReason || null;
          validUpstreamTurns = prevValidUpstreamTurns && retryAIResponseData.completed;
          currentAIContentForLoop = retryAIResponseData.content;
          if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
            oneRingAssistantTurnParts.push(currentAIContentForLoop);
          }
          if (writeChatLog) {
            chatLogs.push({ request: { messages: currentMessagesForLoop }, response: retryAIResponseData.message });
          }
          continue;
        }
        if (!sink.isClosed()) {
          const errSummary = textProtocolErrors.map(e => `${e.errorCode}: ${e.message}`).join('；');
          sink.onProtocolFrame(`data: ${JSON.stringify({
            object: 'chat.completion.chunk', model: originalBody.model, vcp_incomplete: true,
            choices: [{ index: 0, delta: { content: `\n[VCP 工具协议校验未通过，本轮工具未执行：${errSummary}]\n` }, finish_reason: null }]
          })}\n\n`);
        }
      }

      if (lastAIResponseData.invalidOwnedNativeTurn && !sink.isClosed()) {
        if (lastAIResponseData.nativeRejection?.notice && !lastAIResponseData.nativeRejection?.noticeEmitted) {
          sink.onProtocolFrame(`data: ${JSON.stringify({ object:'chat.completion.chunk', model:originalBody.model, choices:[{ index:0, delta:{content:lastAIResponseData.nativeRejection.notice}, finish_reason:null }] })}\n\n`);
        }
        sink.onProtocolFrame(`data: ${JSON.stringify({
          object: 'chat.completion.chunk', model: originalBody.model, vcp_incomplete: true,
          choices: [{ index: 0, delta: { content: '\n[VCP 原生工具调用格式无效，本批未执行。]\n' }, finish_reason: null }]
        })}\n\n`);
      }
      require('../requestExecutionContext').assertToolBatch(toolCalls);
      const residentProposalCalls = toolCalls.filter(isResidentProposalToolCall);
      if (
        currentResidentFrame?.kind === 'RESIDENT_PROPOSAL'
        && (residentProposalCalls.length !== 1 || residentProposalExecuted)
      ) {
        failResidentProposalStream('PROPOSAL_SEQUENCE_REJECTED');
        return;
      }
      if (toolCalls.length === 0) {
        if (lastTurnSawNativeToolCall) {
          // The client owns this batch. Its terminal frame was forwarded with the calls.
          if (!sink.hasEnded()) sink.endStream('data: [DONE]\n\n');
          completed = !require('../requestExecutionContext').isCoreTurn();
          break;
        }
        if (DEBUG_MODE) console.log('[VCP Stream Loop] No tool calls found. Exiting loop.');

        if (!sink.hasEnded()) {
          const finalChunkPayload = {
            id: `chatcmpl-VCP-final-stop-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: originalBody.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          };
          try {
            sink.onProtocolFrame(`data: ${JSON.stringify(finalChunkPayload)}\n\n`);
            sink.endStream('data: [DONE]\n\n');
          } catch (writeError) {
            console.error('[VCP Stream Loop] Failed to write final chunk:', writeError.message);
            if (!sink.isClosed()) try { sink.endStream(); } catch (e) { }
          }
        }
        finalContent = currentAIContentForLoop;
        completed = validUpstreamTurns;
        break;
      }

      const expandedCalls = await (toolExecutor.expandCalls?.(toolCalls) ?? toolCalls);
      require('../requestExecutionContext').assertToolBatch(expandedCalls);
      if (expandedCalls.some(hasResidentProposalIntent) && currentResidentFrame?.kind !== 'RESIDENT_PROPOSAL') {
        failResidentProposalStream('PROPOSAL_SEQUENCE_REJECTED');
        return;
      }
      if (abortController?.signal.aborted || sink.isClosed()) break;
      const { normal: normalCalls, archery: archeryCalls } = ToolCallParser.separate(expandedCalls);
      const archeryReceiptGroups = [];
      const archeryStatusSummaryItems = [];
      const visibleToolResults = [];
      const emitToolBatch = () => {
        if (sink.isClosed() || abortController?.signal.aborted) return;
        const content = formatToolResultBatch(visibleToolResults, enableRoleDivider);
        if (!content) return;
        this.context.loopCompaction?.noteBatch(content);
        sink.onToolBatchDisplay(content, `data: ${JSON.stringify({
          id: `chatcmpl-vcp-batch-${Date.now()}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: originalBody.model,
          choices: [{ index: 0, delta: { content }, finish_reason: null }]
        })}\n\n`);
      };

      // 执行 Archery 调用
      const archeryLogs = await Promise.all(archeryCalls.map(async (toolCall, index) => {
        try {
          enteredToolExecution = true;
          const result = await toolExecutor.execute(toolCall, clientIp, currentMessagesForLoop);
          const isError = !result.success || (result.raw && this.context.isToolResultError(result.raw));

          if (isError) {
            archeryStatusSummaryItems.push(`${toolCall.name} 调用失败${result.recordId ? ` (记录ID: ${result.recordId})` : ''}`);
            archeryReceiptGroups[index] = { name: toolCall.name, callId: toolCall[NATIVE_CALL_ID], parts: [{
              type: 'text',
              text: `[异步工具 "${toolCall.name}" 返回了错误，请注意]:\n${result.content[0].text}`
            }] };
          } else if (result.approvalFeedbackContent?.length) {
            // 用户明确输入的审核留言优先于 archery 静默；只回灌留言，不回灌成功业务输出。
            archeryReceiptGroups[index] = { name: toolCall.name, callId: toolCall[NATIVE_CALL_ID], parts: result.approvalFeedbackContent };
          }

          const forceThisOne = !shouldShowVCP && toolCall.markHistory;
          if ((shouldShowVCP || forceThisOne) && !sink.hasEnded() && (isError || forceThisOne)) {
            const text = vcpInfoHandler.streamVcpInfo(null, originalBody.model, toolCall.name, result.success ? 'success' : 'error', result.raw || result.error, abortController);
            if (text) visibleToolResults.push(text);
          }
          return { tool: toolCall, result: result.content };
        } catch (e) {
          console.error(`[VCP Stream Loop Archery Error] ${toolCall.name}:`, e);
          return { tool: toolCall, result: [{ type: 'text', text: String(e.message) }] };
        }
      }));
      if (sink.isClosed() || abortController?.signal.aborted) break;
      const archeryGroups = archeryReceiptGroups.filter(Boolean);
      const archeryErrorContents = archeryGroups.flatMap(group => group.parts);
      const textProtocolErrorGroups = !nativeTurn
        ? textProtocolErrors.map(err => protocolCorrection.createTextProtocolErrorResult(err))
        : [];

        const combinedArcheryGroups = [...archeryGroups, ...textProtocolErrorGroups];
      // 处理纯 Archery 的错误或用户审核留言；成功留言不改变工具成功状态。
      if (normalCalls.length === 0 && combinedArcheryGroups.length > 0) {
        if (nativeTurn) currentMessagesForLoop.push(...await prepareNativeToolMessages(nativeTurn.calls, archeryGroups, maybeTranslateToolPayloadMedia));
        else currentMessagesForLoop.push(await buildToolPayloadMessage(combinedArcheryGroups));

        if (!sink.isClosed()) {
          try {
            if (archeryStatusSummaryItems.length > 0) {
              visibleToolResults.push(`\n[本轮工具调用摘要:]\n${archeryStatusSummaryItems.join('；')}。\n[本轮工具调用摘要结束]\n`);
            }
            emitToolBatch();
            sink.onProtocolFrame(`data: ${JSON.stringify({
              id: `chatcmpl-VCP-separator-${Date.now()}`,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: originalBody.model,
              choices: [{ index: 0, delta: { content: '\n' }, finish_reason: null }],
            })}\n\n`);
          } catch (e) { }
        }

        if (this.context.handoffGate?.isReady()) await waitForHandoff();
        if (abortController.signal.aborted || sink.isClosed()) break;
        const archeryRoundStart = await loopBreakpoint(roundStartIndex);
        if (abortController.signal.aborted || sink.isClosed()) break;
        const archeryLoopBody = prepareLoopRequest(archeryRoundStart);
        if (!archeryLoopBody) { completed = false; break; }
        const nextAiAPIResponse = await fetchWithRetry(
          `${apiUrl}/v1/chat/completions`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
              Accept: 'text/event-stream',
            },
            body: JSON.stringify(archeryLoopBody),
            signal: abortController.signal,
          },
          { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates,
            noteLoopDispatch: noteLoopSend(archeryLoopBody, recursionDepth + 2) }
        );

        if (nextAiAPIResponse.ok) {
          let nextAIResponseData = await processAIResponseStreamHelper(nextAiAPIResponse, false, recursionDepth + 1 >= maxRecursion);
          currentResidentFrame = nextAIResponseData.residentFrame || null;
          if (currentResidentFrame?.kind === 'INVALID') {
            failResidentProposalStream('PROPOSAL_SEQUENCE_REJECTED');
            return;
          }
          lastAIResponseData = nextAIResponseData;
          lastTurnSawNativeToolCall = Boolean(nextAIResponseData.sawNativeToolCall);
          lastTurnFinishReason = nextAIResponseData.finishReason || null;
          prevValidUpstreamTurns = validUpstreamTurns;
          validUpstreamTurns = validUpstreamTurns && nextAIResponseData.completed;
          currentAIContentForLoop = nextAIResponseData.content;
          if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
            oneRingAssistantTurnParts.push(currentAIContentForLoop);
          }
          if (writeChatLog) {
            chatLogs.push({
              request: { messages: currentMessagesForLoop },
              toolCalls: archeryLogs,
              response: nextAIResponseData.message,
            });
          }
          recursionDepth++;
          continue;
        }
        if (!nextAiAPIResponse.ok) {
          await streamUpstreamErrorAndEnd(sink, nextAiAPIResponse, originalBody?.model, 'Async Tool Loop');
          completed = false;
          break; // 异步工具错误后的上游失败，不得当作正常工具终结轮。
        }
      }

      if (normalCalls.length === 0) {
        emitToolBatch();
        completed = validUpstreamTurns && archeryErrorContents.length === 0;
        if (!sink.isClosed()) {

          try {
            sink.onProtocolFrame(`data: ${JSON.stringify({
              id: `chatcmpl-VCP-final-stop-${Date.now()}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`);
            sink.endStream('data: [DONE]\n\n');
          } catch (e) { }
        }
        break;
      }

      // 执行普通调用
      if (residentProposalCalls.length > 0) residentProposalExecuted = true;
      touchRequestActivity?.();
      enteredToolExecution = true;
      const toolResults = await toolExecutor.executeAll(
        normalCalls,
        clientIp,
        currentMessagesForLoop,
        { residentPresentationSink }
      );
      if (sink.isClosed() || abortController?.signal.aborted) break;
      if (residentProposalCalls.length === 1) {
        const proposalIndex = normalCalls.findIndex(isResidentProposalToolCall);
        const proposalFailure = proposalIndex >= 0
          ? residentProposalFailureCategory(toolResults[proposalIndex])
          : 'PROPOSAL_DISPATCH_FAILED';
        if (proposalFailure) {
          failResidentProposalStream(proposalFailure);
          return;
        }
      }

      const normalCallLogs = (() => {
        let logs = [];
        if (writeChatLog) {
          for (let i = 0; i < normalCalls.length; i++) {
            logs.push({ tool: normalCalls[i], result: toolResults[i]?.content });
          }
        }
        return logs;
      })();

      // VCP 信息展示 - 批量包裹为单个 USER 角色
      const toolStatusSummaryItems = [...archeryStatusSummaryItems];
      for (let i = 0; i < normalCalls.length; i++) {
        const toolCall = normalCalls[i];
        const result = toolResults[i];
        const forceThisOne = !shouldShowVCP && toolCall.markHistory;
        const isError = !result?.success || (result?.raw && this.context.isToolResultError(result.raw));
        const rawObject = result?.raw && typeof result.raw === 'object' ? result.raw : null;
        const errorText = isError ? [
          result?.error,
          result?.raw,
          ...(Array.isArray(result?.content) ? result.content.map(item => item?.text) : [])
        ].filter(Boolean).map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('\n') : '';

        // 摘要状态顺序：先由 isError/结构化 success 确定成败；只有失败时才进一步细分“拒绝”，最后再判超时。
        const isRejected = isError && (
          rawObject?.rejected_by_user === true ||
          rawObject?.error_type === 'approval_rejected' ||
          /manual\s*approval\s*was\s*rejected|rejected\s*by\s*user|approval\s*rejected|用户拒绝|人工审核.*拒绝/i.test(errorText)
        );
        const isTimeout = isError && !isRejected && /超时|timeout|timed\s*out|DIRECT_TOOL_TIMEOUT|TIMEOUT/i.test(errorText);
        const statusText = isRejected ? '调用拒绝' : (isTimeout ? '调用超时' : (isError ? '调用失败' : '调用成功'));
        toolStatusSummaryItems.push(`${toolCall.name} ${statusText}${result?.recordId ? ` (记录ID: ${result.recordId})` : ''}`);

        if ((shouldShowVCP || forceThisOne) && !sink.isClosed()) {
          const text = vcpInfoHandler.streamVcpInfo(null, originalBody.model, toolCall.name, result.success ? 'success' : 'error', result.raw || result.error, abortController);
          if (text) visibleToolResults.push(text);
        }
      }

      if (toolStatusSummaryItems.length > 0) {
        visibleToolResults.push(`\n[本轮工具调用摘要:]\n${toolStatusSummaryItems.join('；')}。\n[本轮工具调用摘要结束]\n`);
      }
      if (!sink.isClosed()) {
        try { emitToolBatch(); } catch (e) {}
      }

      // RAG 保留原表示，与发给模型的内容块分开。
      if (RAGMemoRefresh) {
        const toolResultsTextForRAG = JSON.stringify([
          ...toolResults.flatMap(result => result.content), ...archeryErrorContents
        ], (k, v) =>
          (k === 'url' || k === 'image_url') && typeof v === 'string' && v.startsWith('data:') ? "[Omitted]" : v
        );
        currentMessagesForLoop = await _refreshRagBlocksIfNeeded(currentMessagesForLoop, {
          lastAiMessage: currentAIContentForLoop,
          toolResultsText: toolResultsTextForRAG
        }, pluginManager, DEBUG_MODE);
      }

      const modelResultGroups = [
        ...toolResults.map((result, index) => ({
          name: normalCalls[index]?.name,
          callId: normalCalls[index]?.[NATIVE_CALL_ID],
          parts: result.contentForAI ?? result.content
        })),
        ...archeryGroups,
        ...textProtocolErrorGroups
      ];
      if (nativeTurn) currentMessagesForLoop.push(...await prepareNativeToolMessages(nativeTurn.calls, modelResultGroups, maybeTranslateToolPayloadMedia));
      else currentMessagesForLoop.push(await buildToolPayloadMessage(modelResultGroups, maybeTranslateToolPayloadMedia));

      if (!sink.isClosed()) {
        try {
          sink.onProtocolFrame(`data: ${JSON.stringify({
            id: `chatcmpl-VCP-separator-${Date.now()}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: '\n' }, finish_reason: null }],
          })}\n\n`);
        } catch (e) { }
      }

      if (sink.isClosed() || abortController?.signal.aborted) break;
      if (this.context.handoffGate?.isReady()) await waitForHandoff();
      if (sink.isClosed() || abortController?.signal.aborted) break;
      const loopRoundStart = await loopBreakpoint(roundStartIndex);
      if (sink.isClosed() || abortController?.signal.aborted) break;
      const loopBody = prepareLoopRequest(loopRoundStart);
      if (!loopBody) break;
      const nextAiAPIResponse = await fetchWithRetry(
        `${apiUrl}/v1/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            Accept: 'text/event-stream',
          },
          body: JSON.stringify(loopBody),
          signal: abortController.signal,
        },
        { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates,
          noteLoopDispatch: noteLoopSend(loopBody, recursionDepth + 2) }
      );

      if (!nextAiAPIResponse.ok) {
        await streamUpstreamErrorAndEnd(sink, nextAiAPIResponse, originalBody?.model, 'Normal Tool Loop');
        completed = false;
        break;
      }

      const nextAIResponseData = await processAIResponseStreamHelper(nextAiAPIResponse, false, recursionDepth + 1 >= maxRecursion);
      lastAIResponseData = nextAIResponseData;
      lastTurnSawNativeToolCall = Boolean(nextAIResponseData.sawNativeToolCall);
      currentResidentFrame = nextAIResponseData.residentFrame || null;
      if (currentResidentFrame?.kind === 'INVALID') {
        failResidentProposalStream('PROPOSAL_SEQUENCE_REJECTED');
        return;
      }
      lastTurnFinishReason = nextAIResponseData.finishReason || null;
      prevValidUpstreamTurns = validUpstreamTurns;
      validUpstreamTurns = validUpstreamTurns && nextAIResponseData.completed;
      currentAIContentForLoop = nextAIResponseData.content;
      if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
        oneRingAssistantTurnParts.push(currentAIContentForLoop);
      }
      if (writeChatLog) {
        chatLogs.push({
          request: { messages: currentMessagesForLoop },
          toolCalls: [ ...archeryLogs, ...normalCallLogs ],
          response: nextAIResponseData.message,
        });
      }

      recursionDepth++;
    } // toolcall loop end

    if (writeChatLog) writeChatLog(originalBody, chatLogs);
    // OneRing 由主流程在整轮完成且响应发送完成后提交。

    if (upstreamIdleTimedOut) {
      // 空闲超时与普通 stop / 轮数上限互斥；这里只写一次下游终态。
      if (!sink.isClosed()) {
        try {
          const stallPayload = {
            id: `chatcmpl-VCP-stall-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: originalBody.model || 'unknown',
            vcp_incomplete: true,
            choices: [{ index: 0, delta: { content: '\n[上游响应超时，流已中断]' }, finish_reason: 'stop' }],
          };
          sink.onProtocolFrame(`data: ${JSON.stringify(stallPayload)}\n\n`);
          sink.onProtocolFrame('data: [DONE]\n\n');
          sink.endStream();
        } catch (writeError) {
          console.error('[Stream IdleTimeout] Failed to write final chunk:', writeError.message);
          if (!sink.isClosed()) {
            try { sink.endStream(); } catch { /* The failed response may no longer be writable. */ }
          }
        }
      }
    } else if (recursionDepth >= maxRecursion && !sink.isClosed()) {
      // The final provider call has already streamed its deltas. Settle only
      // verified terminal prose; do not emit it again or dispatch new tools.
      const terminal = validUpstreamTurns && !abortController?.signal.aborted
        ? terminalTextAfterLastBatch(lastAIResponseData, ToolCallParser, pluginManager) : null;
      if (terminal !== null) {
        finalContent = terminal;
        if (oneRingAssistantTurnParts.at(-1) === currentAIContentForLoop) oneRingAssistantTurnParts.pop();
        oneRingAssistantTurnParts.push(terminal);
        completed = true;
      } else {
        sink.disableReplay();
      }
      const finishReason = completed ? 'stop' : 'length';
      try {
        sink.onProtocolFrame(`data: ${JSON.stringify({
          id: `chatcmpl-VCP-final-${finishReason}-${Date.now()}`,
          object: 'chat.completion.chunk',
          ...(!completed && { vcp_incomplete: true }),
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        })}\n\n`);
        sink.endStream('data: [DONE]\n\n');
      } catch (e) { }
    }
    return {
      completed: completed && !abortController?.signal.aborted && !sink.isDestroyed(),
      content: finalContent,
      aiText: oneRingAssistantTurnParts.join('\n')
    };
  }
}

module.exports = StreamHandler;
