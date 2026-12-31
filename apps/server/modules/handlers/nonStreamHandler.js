const HttpTurnSink = require('./httpTurnSink');
// modules/handlers/nonStreamHandler.js
const vcpInfoHandler = require('../../vcpInfoHandler.js');
const contextBudget = require('../contextBudget.js');
const providerFailure = require('../providerFailure');
const finalContextStore = require('../finalContextStore.js');
const { endNonStream } = require('../nativeModelTrajectory');
const roleDivider = require('../roleDivider.js');
const { formatToolResultBatch, projectToolBatchForUpstream, buildToolPayloadMessage } = require('../toolResultBatch.js');
const {
  frameResidentProposalTurn,
  openResidentPresentation,
  hasResidentProposalSurface,
  hasResidentProposalIntent,
  isResidentProposalToolCall,
  residentProposalFailureCategory
} = require('../vcpLoop/residentPresentation.js');
const { NATIVE_CALL_ID, isMalformedFunctionCall, entriesOf, admitNativeCalls, rejectionNotice, prepareNativeToolMessages } = require('../nativeToolLoop');
const protocolCorrection = require('../vcpLoop/protocolCorrection');
const DefaultToolCallParser = require('../vcpLoop/toolCallParser');
const { gateBusyAt } = require('../vcpLoop/breakpointCompaction');

const {
  buildClientVisibleContent,
  removeReasoningFields,
  normalizeReasoningTag,
  shouldConvertReasoningForModel
} = require('../reasoningContentAdapter.js');

function hasVisibleContent(content) {
  if (typeof content === 'string') return content.trim().length > 0;
  if (Array.isArray(content)) {
    return content.some(part => {
      if (typeof part === 'string') return part.trim().length > 0;
      if (part?.type === 'text' && typeof part.text === 'string') return part.text.trim().length > 0;
      return false;
    });
  }
  return content !== undefined && content !== null && String(content).trim().length > 0;
}

function hasReasoningOnlySignal(message, choice) {
  const reasoningKeys = [
    'reasoning_content',
    'reasoning',
    'reasoning_details',
    'thoughts',
    'thinking',
    'reasoning_text'
  ];

  const hasReasoningField = (obj) => obj && typeof obj === 'object' && reasoningKeys.some(key => hasVisibleContent(obj[key]));
  return hasReasoningField(message) || hasReasoningField(choice) || hasReasoningField(choice?.delta);
}

function hasToolOrRefusalPayload(message) {
  return (
    (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) ||
    (message?.function_call && typeof message.function_call === 'object') ||
    hasVisibleContent(message?.refusal)
  );
}

function parseNonStreamResponse(rawResponseText) {
  try {
    const parsedJson = JSON.parse(rawResponseText);
    return {
      parsedJson,
      parsedOK: true,
      message: parsedJson?.choices?.[0]?.message || null,
      choice: parsedJson?.choices?.[0] || null
    };
  } catch (e) {
    return { parsedJson: null, parsedOK: false, message: null, choice: null };
  }
}

function hasNativeToolCallPayload(message) {
  return (
    (message?.tool_calls != null && (Array.isArray(message.tool_calls) ? message.tool_calls.length > 0 : typeof message.tool_calls === 'object')) ||
    Boolean(message?.function_call && typeof message.function_call === 'object')
  );
}

function isCompleteNonStreamResponse(readResult) {
  const { parsedJson, message, choice } = parseNonStreamResponse(readResult.text);
  if (!readResult.response.ok || readResult.semanticRetryExhausted || readResult.providerTerminated || !parsedJson || parsedJson.error || !message || isMalformedFunctionCall(choice)) {
    return false;
  }
  if (hasNativeToolCallPayload(message) &&
      ['tool_calls', 'function_call', 'stop'].includes(choice?.finish_reason)) {
    return true;
  }
  return hasVisibleContent(message.content) && choice?.finish_reason === 'stop';
}

function signedResultIssue(text,response,elapsedMs) {
  const terminal = providerFailure.termination(text,response,elapsedMs);
  if (terminal) return terminal;
  const { parsedOK, parsedJson, message, choice } = parseNonStreamResponse(text);
  const category = !text.trim() ? 'upstream_empty_body'
    : !parsedOK ? 'upstream_invalid_reply'
    : !parsedJson || parsedJson.error || !message || typeof message !== 'object' || Array.isArray(message) ||
      (message.content != null && typeof message.content !== 'string' && !Array.isArray(message.content)) ||
      [message.tool_calls,message.function_call].some(value=>value!=null && typeof value!=='object') ||
      isMalformedFunctionCall(choice) ? 'upstream_invalid_envelope'
    : !hasVisibleContent(message.content) && !hasNativeToolCallPayload(message) && !hasToolOrRefusalPayload(message)
      ? hasReasoningOnlySignal(message,choice) ? 'upstream_reasoning_only' : 'upstream_empty_reply'
      : null;
  return category ? providerFailure.unusable(category,response,elapsedMs) : null;
}

function isReasoningOnlyNonStreamResponse(rawResponseText) {
  const { parsedJson, message, choice } = parseNonStreamResponse(rawResponseText);
  if (!parsedJson || !message || hasToolOrRefusalPayload(message)) return false;
  return !hasVisibleContent(message.content) && hasReasoningOnlySignal(message, choice);
}

function readScopedText(rawResponseText) {
  return readScopedResponse(parseNonStreamResponse(rawResponseText));
}

function readScopedResponse({ parsedJson, message, choice }) {
  if (!parsedJson) return { completed: false, errorCode: 'UPSTREAM_NONSTREAM_INVALID_JSON' };
  if (parsedJson.error || !message || isMalformedFunctionCall(choice) || hasNativeToolCallPayload(message)) {
    return { completed: false, errorCode: 'UPSTREAM_NONSTREAM_INVALID_MESSAGE' };
  }
  if (choice.finish_reason === 'length' || choice.native_finish_reason === 'length') {
    return { completed: false, errorCode: 'UPSTREAM_NONSTREAM_TRUNCATED' };
  }
  const content = Array.isArray(message.content)
    ? message.content.map(part => typeof part === 'string' ? part
      : part?.type === 'text' && typeof part.text === 'string' ? part.text : '').join('')
    : message.content;
  if (content != null && typeof content !== 'string') {
    return { completed: false, errorCode: 'UPSTREAM_NONSTREAM_INVALID_MESSAGE' };
  }
  if (!content?.trim()) {
    const errorCode = hasReasoningOnlySignal(message, choice)
      ? 'UPSTREAM_NONSTREAM_REASONING_ONLY' : 'UPSTREAM_NONSTREAM_EMPTY_CONTENT';
    return { completed: false, errorCode };
  }
  if (choice.finish_reason !== 'stop') {
    return { completed: false, errorCode: 'UPSTREAM_NONSTREAM_NOT_STOPPED' };
  }
  return { completed: true, content, aiText: content };
}

function terminalTextAfterLastBatch(response, ToolCallParser, pluginManager) {
  const { message, choice } = response;
  const terminal = readScopedResponse(response);
  if (!terminal.completed || entriesOf(message).length ||
      (message.role != null && message.role !== 'assistant') ||
      (choice.native_finish_reason != null &&
        (typeof choice.native_finish_reason !== 'string' ||
          !/^(?:stop|end_turn|stop_sequence|completed|eos|eos_token)$/i.test(choice.native_finish_reason))) ||
      (Array.isArray(message.content) && message.content.some(part =>
        typeof part !== 'string' && !(part?.type === 'text' && typeof part.text === 'string')))) return null;

  return protocolCorrection.terminalProse(terminal.content, ToolCallParser || DefaultToolCallParser, pluginManager);
}

async function readNonStreamResponseWithSemanticRetry({
  initialResponse = null,
  fetchResponse,
  retries = 3,
  delay = 1000,
  debugMode = false,
  label = 'non_stream', toolLimit = false,
  timelineTrace,
  onProviderFailure,
  onProviderBody, signal
}) {
  const maxAttempts = Math.max(Number.isFinite(Number(retries)) && Number(retries) > 0 ? Math.floor(Number(retries)) : 1, 1);
  let response = initialResponse;
  let responseText = '';
  let lastReasoningOnlyText = '';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!response) {
      // An earlier reply symptom does not diagnose a later transport attempt
      // that never returned a body. This clears metadata, not the retry.
      onProviderBody?.();
      response = await fetchResponse(attempt);
    }

    if (!response.ok && onProviderFailure) {
      // The signed turn already captured the categorical HTTP response from
      // a bounded peek. Do not wait again on a non-terminating error body.
      response.body?.destroy();
      return { response, text: '' };
    }
    const upstreamAttempt = timelineTrace?.responses.get(response);
    timelineTrace?.emit('upstream_body_read_started', { attempt: upstreamAttempt });
    let arrayBuffer;
    const started = performance.now();
    try {
      arrayBuffer = await response.arrayBuffer();
      timelineTrace?.emit('upstream_body_read_finished', { attempt: upstreamAttempt });
    } catch (error) {
      const code = error?.code;
      const errorCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
      timelineTrace?.emit('upstream_body_read_failed', { attempt: upstreamAttempt, errorCode });
      endNonStream(response, null, 'UPSTREAM_BODY_READ_FAILED', error?.name === 'AbortError');
      if (onProviderFailure && !signal?.aborted) {
        onProviderFailure(providerFailure.bodyRead(error,response,performance.now()-started));
        throw Object.assign(new Error('CORE_PROVIDER_OUTCOME_UNKNOWN'),{ code: 'CORE_PROVIDER_OUTCOME_UNKNOWN' });
      }
      throw error;
    }
    responseText = Buffer.from(arrayBuffer).toString('utf-8');
    endNonStream(response, responseText, null, false, toolLimit);
    onProviderBody?.(response.status, responseText);
    const terminalIssue=onProviderFailure && !signal?.aborted && signedResultIssue(responseText,response,performance.now()-started);
    if (terminalIssue) {
      onProviderFailure(terminalIssue);
      return { response, text:responseText, providerTerminated:true };
    }

    if (!response.ok || !isReasoningOnlyNonStreamResponse(responseText)) {
      return {
        response,
        text: responseText,
        semanticRetryTriggered: attempt > 0,
        semanticRetryExhausted: false
      };
    }

    lastReasoningOnlyText = responseText;
    if (attempt >= maxAttempts - 1) {
      if (debugMode) {
        console.warn(`[NonStream Semantic Retry] ${label}: reasoning-only response detected, but semantic retries are exhausted. Returning last response.`);
      }
      return {
        response,
        text: lastReasoningOnlyText,
        semanticRetryTriggered: true,
        semanticRetryExhausted: true
      };
    }

    const currentDelay = delay * (attempt + 1);
    if (debugMode) {
      console.warn(`[NonStream Semantic Retry] ${label}: upstream returned reasoning-only response without visible content. Retrying in ${currentDelay}ms... (${attempt + 1}/${maxAttempts})`);
    }
    await new Promise(resolve => setTimeout(resolve, currentDelay));
    response = null;
  }

  return {
    response,
    text: responseText || lastReasoningOnlyText,
    semanticRetryTriggered: true,
    semanticRetryExhausted: true
  };
}

class NonStreamHandler {
  constructor(context) {
    this.context = context;
    this.config = context;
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
      DEBUG_MODE,
      SHOW_VCP_OUTPUT,
      maxVCPLoopNonStream,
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
      budgetGuard,
      agentDelegation,
      timelineTrace,
      vcpToolUseForbidden,
      apiConnectionTimeoutMs,
      semanticModelFallbackCandidates,
      oneRingResponseMeta,
      shouldProcessMedia,
      shouldProcessMediaPlus,
      isTextOnlyForceTranslateModel,
      requestPreprocessorConfig,
      reasoningToContentEnabled: reasoningToContentGloballyEnabled,
      reasoningToContentTag,
      reasoningToContentModels
    } = this.context;

    const shouldShowVCP = SHOW_VCP_OUTPUT || this.context.forceShowVCP;
    const residentProposalFramingActive = hasResidentProposalSurface(originalBody.messages);
    const residentPresentationSink = openResidentPresentation(
      sink, residentProposalFramingActive, false, originalBody.model
    );
    let residentProposalExecuted = false;
    const reasoningToContentEnabled = shouldConvertReasoningForModel(
      originalBody.model,
      reasoningToContentGloballyEnabled,
      reasoningToContentModels
    );
    const reasoningTag = normalizeReasoningTag(reasoningToContentTag);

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
        if (DEBUG_MODE) console.warn(`[VCP NonStream Loop] Tool payload contains image_url, but ${processorName} is unavailable. Forwarding original payload.`);
        return content;
      }

      const originalImageParts = content.filter(part => part?.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string');
      const payloadMessage = { role: 'user', content: JSON.parse(JSON.stringify(content)) };

      if (DEBUG_MODE) {
        console.log(`[VCP NonStream Loop] Translating tool-returned image_url content via ${processorName}. textOnly=${!!isTextOnlyForceTranslateModel}, plus=${!!shouldProcessMediaPlus}`);
      }

      let translatedMessages;
      try {
        translatedMessages = await pluginManager.executeMessagePreprocessor(
          processorName,
          [payloadMessage],
          requestPreprocessorConfig || {}
        );
      } catch (pluginError) {
        console.error(`[VCP NonStream Loop] Error translating tool-returned media via ${processorName}:`, pluginError);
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

    // round：工具循环的轮次，给断点压缩记下这一轮实际发出的请求（存档用同一份请求体，命中缓存）。
    const fetchNonStreamCompletion = (body, label, round = null) => {
      const projected = projectToolBatchForUpstream(body);
      const noteLoopDispatch = round ? this.context.loopCompaction?.noteSent({
        round, sentCount: projected.messages?.length ?? 0, loopCount: body.messages?.length ?? 0, body: projected,
      }) : null;
      return fetchWithRetry(
        `${apiUrl}/v1/chat/completions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          ...(require('../requestExecutionContext').currentResearch() && {redirect:'error'}),
          body: JSON.stringify(projected),
          signal: abortController.signal,
        },
        { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates, timelineTrace,
          noteLoopDispatch, onProviderFailure: sink.onProviderFailure }
      );
    };

    if (this.context.delegatedText || this.context.studioCoordination || this.context.recoveryAdvice) {
      // This authorized text-only turn has no tool loop or semantic retry.
      // Use the original response once and retain only a categorical failure.
      let text;
      const started = performance.now();
      try {
        text = await firstAiAPIResponse.text();
      } catch (error) {
        endNonStream(firstAiAPIResponse, null, 'UPSTREAM_BODY_READ_FAILED', error?.name === 'AbortError');
        if (abortController?.signal.aborted) throw error;
        if (firstAiAPIResponse.ok) sink.onProviderFailure?.(providerFailure.bodyRead(error,firstAiAPIResponse,performance.now()-started));
        return { completed: false, errorCode: 'UPSTREAM_NONSTREAM_BODY_READ_FAILED' };
      }
      endNonStream(firstAiAPIResponse, text);
      const issue=sink.onProviderFailure && !abortController?.signal.aborted &&
        signedResultIssue(text,firstAiAPIResponse,performance.now()-started);
      if(issue){
        sink.onProviderFailure(issue);
        return { completed: false, errorCode: ['upstream_context_limit','upstream_output_limit','upstream_length_limit'].includes(issue.category)
          ? 'UPSTREAM_NONSTREAM_TRUNCATED' : 'UPSTREAM_NONSTREAM_INVALID_MESSAGE' };
      }
      return readScopedText(text);
    }

    const firstReadResult = await readNonStreamResponseWithSemanticRetry({
      initialResponse: firstAiAPIResponse,
      fetchResponse: () => fetchNonStreamCompletion(originalBody, 'initial'),
      retries: apiRetries,
      delay: apiRetryDelay,
      debugMode: DEBUG_MODE,
      label: 'initial',
      timelineTrace, onProviderBody: sink.onProviderBody, onProviderFailure: sink.onProviderFailure, signal: abortController?.signal
    });
    firstAiAPIResponse = firstReadResult.response;
    const aiResponseText = firstReadResult.text;
    const noteUpstreamUsage = (responseText, isInitial = false) => {
      try {
        const usage = JSON.parse(responseText)?.usage;
        if (isInitial) finalContextStore.recordUpstreamUsage(originalBody.requestId || originalBody.messageId, usage);
        budgetGuard?.noteUsage(usage, isInitial ? firstAiAPIResponse?.vcpAttemptModel : undefined);
        this.context.loopCompaction?.noteUsage(usage); // 断点压缩按每轮的实际用量判断有没有过线
      } catch (_) { /* 非 JSON 响应没有 usage，面板保留本地估算 */ }
    };
    noteUpstreamUsage(aiResponseText, true);

    /**
     * 工具循环每次再发上游之前的预算检查。超预算时先压缩本轮之前的工具结果，
     * 仍然超则返回说明文字（调用方把它交给客户端并退出循环）；可以发送时返回 null。
     */
    let delegationBudgetStop;
    const makeLoopRequest = (messages, terminalOnly) => protocolCorrection.terminalRequest(
      { ...originalBody, messages, stream: false }, terminalOnly, this.context.ownsNativeVcpTools);
    const checkLoopBudget = (messages, terminalOnly = false) => {
      if (!budgetGuard?.active) return null;
      const build = () => projectToolBatchForUpstream(makeLoopRequest(messages, terminalOnly));
      let body = build();
      let check = budgetGuard.check(body, 'tool_loop', { silent: budgetGuard.enforcing });
      if (check.over && budgetGuard.enforcing) {
        let roundStartIndex = messages.length;
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i]?.role === 'assistant') { roundStartIndex = i; break; }
        }
        const slimmed = contextBudget.slimToFit(messages, roundStartIndex, () => budgetGuard.check(build(), 'tool_loop', { silent: true }).over);
        if (slimmed > 0) {
          body = build();
          const before = check.estimated;
          check = budgetGuard.check(body, 'tool_loop', { silent: true });
          console.warn(`[ContextBudget] 工具循环超预算，已压缩 ${slimmed} 条较早的工具结果: ${before} -> ${check.estimated} / ${check.limit}`);
        }
      }
      if (check.over && budgetGuard.enforcing) {
        console.warn(`[ContextBudget] 工具循环已停止: estimated=${check.estimated} limit=${check.limit}`);
        sink.onProviderFailure?.(providerFailure.localBudget({ observedTokens:check.estimated, limitTokens:check.limit }));
        if (agentDelegation) delegationBudgetStop = { stage: 'tool_loop', estimated: check.estimated, limit: check.limit };
        return `\n\n> [!WARNING]\n> ${contextBudget.exceededMessage(check, 'tool_loop', budgetGuard.breakdown(body))}\n`;
      }
      budgetGuard.noteRequest(body);
      return null;
    };
    let chatLogs = [];
    let oneRingAssistantTurnParts = [];
    let validUpstreamTurns = isCompleteNonStreamResponse(firstReadResult);
    if (!firstAiAPIResponse.ok) sink.onUpstreamError?.({ status: firstAiAPIResponse.status, bodyText: aiResponseText, phase: 'initial' });
    let completed = false;

    let fullContentFromAI = '';
    let currentAIContentForClient = '';
    const extractedResponse = (rawResponseText) => parseNonStreamResponse(rawResponseText);
    const extractVisibleContent = (message, fallbackText = '') => {
      if (!message) return fallbackText;
      // OneRing 入库和 VCP 循环始终只使用正文 content。
      return message.content || '';
    };
    const extractClientContent = (message, fallbackText = '', choice = null) => {
      if (!message) return fallbackText;
      return buildClientVisibleContent(
        message,
        reasoningToContentEnabled,
        reasoningTag,
        choice,
        choice?.delta
      );
    };

    const initParsedResponse = extractedResponse(aiResponseText);
    const initMessage = initParsedResponse.message;
    if (initMessage) {
      fullContentFromAI = extractVisibleContent(initMessage);
      currentAIContentForClient = extractClientContent(initMessage, '', initParsedResponse.choice);
    } else {
      fullContentFromAI = aiResponseText;
      currentAIContentForClient = aiResponseText;
    }
    if (writeChatLog) chatLogs.push({ request: originalBody, response: initMessage || fullContentFromAI});
    if (fullContentFromAI && fullContentFromAI.trim()) {
      oneRingAssistantTurnParts.push(fullContentFromAI);
    }

    let recursionDepth = 0;
    const maxRecursion = maxVCPLoopNonStream || 5;
    const maxCorrectionRetries = protocolCorrection.getMaxCorrectionRetries(this.context.maxProtocolCorrectionRetries);
    let correctionRetries = 0;
    let correctionBlockedByDispatch = false;
    let conversationHistoryForClient = [];
    let currentAIContentForLoop = fullContentFromAI;
    let currentParsedResponse = initParsedResponse;
    let nativeTerminalResponse = null;
    let currentMessagesForNonStreamLoop = originalBody.messages ? JSON.parse(JSON.stringify(originalBody.messages)) : [];
    // 断点压缩（modules/vcpLoop/breakpointCompaction.js）：工具结果之后、派发下一轮之前是一个断点。
    // 过了压缩线就在旁边发存档；存档回来了，把切点之前的消息换成存档（原地改）。
    const loopBreakpoint = async () => {
      const loopCompaction = this.context.loopCompaction;
      if (!loopCompaction) return;
      loopCompaction.atBreakpoint({ kind: 'tool', gateBusy: gateBusyAt(this.context), messages: currentMessagesForNonStreamLoop });
      await loopCompaction.spliceAt(currentMessagesForNonStreamLoop);
    };
    // 这一批的时间戳是这一轮存档的契约点（Chat 原样存进历史，下一句按它接续）。
    const noteToolBatch = content => {
      if (content) this.context.loopCompaction?.noteBatch(content);
      return content;
    };

    do {
      if (!validUpstreamTurns) {
        sink.disableReplay();
        conversationHistoryForClient.push(currentAIContentForClient,
          '\n[UPSTREAM_INCOMPLETE: 工具执行已停止，上游响应不完整]\n');
        break;
      }
      if (sink.isClosed()) break;
      // 检查中止信号
      if (abortController && abortController.signal.aborted) {
        if (DEBUG_MODE) console.log('[VCP NonStream Loop] Abort detected, exiting loop.');
        break;
      }
      touchRequestActivity?.();

      let anyToolProcessedInCurrentIteration = false;
      const residentFrame = residentProposalFramingActive
        ? frameResidentProposalTurn(currentAIContentForLoop, ToolCallParser)
        : { kind: 'NONE', clientContent: currentAIContentForClient, loopContent: currentAIContentForLoop };
      const nativeMessage = currentParsedResponse.message;
      const hasNativeCall = hasNativeToolCallPayload(nativeMessage);
      const batch = hasNativeCall && (residentProposalFramingActive || this.context.ownsNativeVcpTools)
        ? admitNativeCalls(entriesOf(nativeMessage), name => (!this.context.ownsNativeVcpTools && name === 'AGENTSOSResident') || !!pluginManager?.getPlugin?.(name))
        : null;
      const unframedProposal = batch?.normalized.some(hasResidentProposalIntent)
        || (hasNativeCall && residentFrame.kind !== 'NONE');
      if (residentFrame.kind !== 'NONE' || unframedProposal) sink.disableReplay();
      if (
        unframedProposal || residentFrame.kind === 'INVALID'
        || (residentFrame.kind === 'RESIDENT_PROPOSAL' && residentProposalExecuted)
      ) {
        if (!unframedProposal && residentFrame.clientContent) conversationHistoryForClient.push(residentFrame.clientContent);
        conversationHistoryForClient.push('\n[AGENTSOSResident PROPOSAL_SEQUENCE_REJECTED]\n');
        break;
      }
      if (residentFrame.kind === 'RESIDENT_PROPOSAL') {
        currentAIContentForLoop = residentFrame.loopContent;
        currentAIContentForClient = residentFrame.clientContent;
      }
      conversationHistoryForClient.push(currentAIContentForClient);

      const nativeChoice = currentParsedResponse.choice;
      let nativeCalls = null;
      let ownedCalls = null;
      if (validUpstreamTurns && hasNativeCall) {
        if (!this.context.ownsNativeVcpTools) {
          nativeTerminalResponse = currentParsedResponse.parsedJson;
          completed = !require('../requestExecutionContext').isCoreTurn();
          break;
        }
        const rawEntries = entriesOf(nativeMessage);
        const notice = rejectionNotice(batch, originalBody);
        const canRetryRejectedNative = Boolean(
          !vcpToolUseForbidden &&
          !batch.calls.length &&
          batch.rejected.length > 0 &&
          typeof fetchWithRetry === 'function' &&
          !correctionBlockedByDispatch && correctionRetries < maxCorrectionRetries &&
          !ToolCallParser.endsWithCompleteToolRequest?.(currentAIContentForLoop)
        );
        if (notice && !canRetryRejectedNative) conversationHistoryForClient.push(notice);
        if (!vcpToolUseForbidden && batch.calls.length) {
          nativeCalls = batch.calls;
          ownedCalls = batch.normalized;
        } else if (canRetryRejectedNative) {
          require('../toolQueryDiagnostics').count('correction');
          correctionRetries += 1;
          const diagnostics = protocolCorrection.diagnoseNativeBatch(rawEntries, batch, pluginManager);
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
          currentMessagesForNonStreamLoop.push(...partialAssistant);
          currentMessagesForNonStreamLoop.push({
            role: 'user',
            content: protocolCorrection.buildNativeCorrectionPrompt(diagnostics)
          });
          console.warn(`[VCP NonStream Protocol Correction] requestId=${originalBody?.requestId || originalBody?.messageId || 'unknown'} 原生 FC 整批被拒，正在内存纠偏重试（第 ${correctionRetries}/${maxCorrectionRetries} 次）`);
          const retryBudgetNotice = checkLoopBudget(currentMessagesForNonStreamLoop);
          if (retryBudgetNotice) {
            conversationHistoryForClient.push(retryBudgetNotice);
            break;
          }
          const retryBody = { ...originalBody, messages: currentMessagesForNonStreamLoop, stream: false };
          const retryReadResult = await readNonStreamResponseWithSemanticRetry({
            fetchResponse: () => fetchNonStreamCompletion(retryBody, `native_correction_${correctionRetries}`),
            retries: apiRetries,
            delay: apiRetryDelay,
            debugMode: DEBUG_MODE,
            label: `native_correction_${correctionRetries}`,
            timelineTrace, onProviderBody: sink.onProviderBody, onProviderFailure: sink.onProviderFailure, signal: abortController?.signal
          });
          if (!retryReadResult.response.ok) break;
          validUpstreamTurns = validUpstreamTurns && isCompleteNonStreamResponse(retryReadResult);
          const retryText = retryReadResult.text;
          noteUpstreamUsage(retryText);
          const retryParsedResponse = extractedResponse(retryText);
          currentParsedResponse = retryParsedResponse;
          const retryMessage = retryParsedResponse.message;
          const clientLinePrefix = conversationHistoryForClient.some(s => s && s.length > 0) ? '\n' : '';
          if (retryMessage) {
            currentAIContentForLoop = '\n' + extractVisibleContent(retryMessage);
            currentAIContentForClient = clientLinePrefix + extractClientContent(retryMessage, '', retryParsedResponse.choice);
          } else {
            currentAIContentForLoop = '\n' + retryText;
            currentAIContentForClient = clientLinePrefix + retryText;
          }
          if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
            oneRingAssistantTurnParts.push(currentAIContentForLoop);
          }
          if (writeChatLog) {
            chatLogs.push({ request: currentMessagesForNonStreamLoop, response: retryMessage || retryText });
          }
          continue;
        } else if (vcpToolUseForbidden || !ToolCallParser.endsWithCompleteToolRequest?.(currentAIContentForLoop)) {
          completed = false;
          break;
        }
      }

      const research = require('../requestExecutionContext').currentResearch();
      const delegated = require('../requestExecutionContext').currentDelegation();
      let textProtocolErrors = [];
      let toolCalls;
      if (vcpToolUseForbidden) {
        toolCalls = [];
      } else if (ownedCalls) {
        toolCalls = ownedCalls;
      } else {
        const textInspection = protocolCorrection.inspectTextToolCalls(
          research ? research.normalize(currentAIContentForLoop) : currentAIContentForLoop, {
          ToolCallParser,
          pluginManager
        });
        toolCalls = textInspection.validCalls;
        textProtocolErrors = textInspection.protocolErrors;
        if (toolCalls.length) require('../toolQueryDiagnostics').count('text_seen');
        if (textProtocolErrors.length) require('../toolQueryDiagnostics').count('text_invalid');
        if (!toolCalls.length && !textProtocolErrors.length && (research || delegated) &&
            protocolCorrection.hasUnquotedMarker(currentAIContentForLoop))
          textProtocolErrors = [{errorCode:'R3_UNFINISHED_REQUEST',message:'Incomplete request'}];
      }

      const makeAssistantMessage = () => {
        if (!ownedCalls) return { role: 'assistant', content: currentAIContentForLoop };
        const { content, reasoning_content, reasoning_details } = nativeMessage;
        return {
          role: 'assistant',
          content: content ?? null,
          tool_calls: nativeCalls,
          ...(reasoning_content != null ? { reasoning_content } : {}),
          ...(reasoning_details != null ? { reasoning_details } : {})
        };
      };
      if (toolCalls.length && research?.rejectCorrection?.(toolCalls)) {
        toolCalls = [];
        textProtocolErrors = [{errorCode:'R3_CORRECTION_TARGET_CHANGED',message:'纠错目标发生变化，未执行。'}];
      }
      require('../requestExecutionContext').assertToolEnvelope(toolCalls);
      const residentProposalCalls = toolCalls.filter(isResidentProposalToolCall);

      if (toolCalls.length === 0 && textProtocolErrors.length > 0) {
        const isLengthTruncated = nativeChoice?.finish_reason === 'length' || nativeChoice?.native_finish_reason === 'length';
        const canRetryText = !isLengthTruncated && correctionRetries < maxCorrectionRetries &&
          typeof fetchWithRetry === 'function' && !abortController?.signal.aborted && !sink.isClosed();
        // One native retry counter. A scoped turn can add receipt or target constraints,
        // but cannot override a disabled retry policy or a truncated response.
        const correction = canRetryText && (research ? research.correction(textProtocolErrors, currentAIContentForLoop) :
          delegated ? (delegated.access==='read' || !correctionRetries) && '只补缺少的验证，已有回执的操作不要重复。' :
          !correctionBlockedByDispatch);
        if (correction) {
          require('../toolQueryDiagnostics').count('correction');
          correctionRetries += 1;
          let assistantMessages = [makeAssistantMessage()];
          if (enableRoleDivider && enableRoleDividerInLoop) {
            assistantMessages = roleDivider.process(assistantMessages, {
              ignoreList: roleDividerIgnoreList,
              switches: roleDividerSwitches,
              scanSwitches: roleDividerScanSwitches,
              removeDisabledTags: roleDividerRemoveDisabledTags,
              skipCount: 0
            });
          }
          currentMessagesForNonStreamLoop.push(...assistantMessages);
          currentMessagesForNonStreamLoop.push({
            role: 'user',
            content: research?.decisionOnly ? correction : [protocolCorrection.buildTextCorrectionPrompt(textProtocolErrors),
              typeof correction === 'string' && correction].filter(Boolean).join('\n')
          });
          console.warn(`[VCP NonStream Protocol Correction] requestId=${originalBody?.requestId || originalBody?.messageId || 'unknown'} 文本工具协议校验失败 (${textProtocolErrors.map(e => e.errorCode).join(', ')})，正在内存纠偏重试（第 ${correctionRetries}/${maxCorrectionRetries} 次）`);
          const retryBudgetNotice = checkLoopBudget(currentMessagesForNonStreamLoop);
          if (retryBudgetNotice) {
            conversationHistoryForClient.push(retryBudgetNotice);
            break;
          }
          const retryBody = { ...originalBody, messages: currentMessagesForNonStreamLoop, stream: false };
          const retryReadResult = await readNonStreamResponseWithSemanticRetry({
            fetchResponse: () => fetchNonStreamCompletion(retryBody, `text_correction_${correctionRetries}`),
            retries: apiRetries,
            delay: apiRetryDelay,
            debugMode: DEBUG_MODE,
            label: `text_correction_${correctionRetries}`,
            timelineTrace, onProviderBody: sink.onProviderBody, onProviderFailure: sink.onProviderFailure, signal: abortController?.signal
          });
          if (!retryReadResult.response.ok) break;
          validUpstreamTurns = validUpstreamTurns && isCompleteNonStreamResponse(retryReadResult);
          const retryText = retryReadResult.text;
          noteUpstreamUsage(retryText);
          const retryParsedResponse = extractedResponse(retryText);
          currentParsedResponse = retryParsedResponse;
          const retryMessage = retryParsedResponse.message;
          const clientLinePrefix = conversationHistoryForClient.some(s => s && s.length > 0) ? '\n' : '';
          if (retryMessage) {
            currentAIContentForLoop = '\n' + extractVisibleContent(retryMessage);
            currentAIContentForClient = clientLinePrefix + extractClientContent(retryMessage, '', retryParsedResponse.choice);
          } else {
            currentAIContentForLoop = '\n' + retryText;
            currentAIContentForClient = clientLinePrefix + retryText;
          }
          if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
            oneRingAssistantTurnParts.push(currentAIContentForLoop);
          }
          if (writeChatLog) {
            chatLogs.push({ request: currentMessagesForNonStreamLoop, response: retryMessage || retryText });
          }
          continue;
        }
        if (research || delegated) return {completed:false,errorCode:'R3_INCOMPLETE_TOOL_TURN'};
        const errSummary = textProtocolErrors.map(e => `${e.errorCode}: ${e.message}`).join('；');
        conversationHistoryForClient.push(`\n[VCP 工具协议校验未通过，本轮工具未执行：${errSummary}]\n`);
      }

      if (toolCalls.length > 0) {
        const expandedCalls = await (toolExecutor.expandCalls?.(toolCalls) ?? toolCalls);
        if (abortController?.signal.aborted || sink.isClosed()) break;
        // expandCalls returns the original array for direct calls. executeAll
        // still checks live authority at dispatch, including after any await.
        if (expandedCalls !== toolCalls) require('../requestExecutionContext').assertToolEnvelope(expandedCalls);
        if (expandedCalls.some(hasResidentProposalIntent) && residentFrame.kind !== 'RESIDENT_PROPOSAL') {
          sink.disableReplay();
          conversationHistoryForClient.push('\n[AGENTSOSResident PROPOSAL_SEQUENCE_REJECTED]\n');
          break;
        }
        anyToolProcessedInCurrentIteration = true;
        const { normal: normalCalls, archery: archeryCalls } = ToolCallParser.separate(expandedCalls);
        const archeryReceiptGroups = [];
        const archeryStatusSummaryItems = [];
        const visibleToolResults = [];

        // 执行 Archery 调用
        const archeryLogs = await Promise.all(archeryCalls.map(async (toolCall, index) => {
          try {
            correctionBlockedByDispatch = true;
          const result = await toolExecutor.execute(toolCall, clientIp, currentMessagesForNonStreamLoop);
            const isError = !result.success || (result.raw && this.context.isToolResultError(result.raw));

            if (isError) {
              archeryStatusSummaryItems.push(`${toolCall.name} 调用失败${result.recordId ? ` (记录ID: ${result.recordId})` : ''}`);
              archeryReceiptGroups[index] = { name: toolCall.name, callId: toolCall[NATIVE_CALL_ID], parts: [{
                type: 'text',
                text: `[异步工具 "${toolCall.name}" 返回了错误，请注意]:\n${result.content[0].text}`
              }] };
              const forceThisOne = !shouldShowVCP && toolCall.markHistory;
              if ((shouldShowVCP || forceThisOne) && (isError || forceThisOne)) {
                const vcpText = vcpInfoHandler.streamVcpInfo(null, originalBody.model, toolCall.name, result.success ? 'success' : 'error', result.raw || result.error, abortController);
                if (vcpText) visibleToolResults.push(vcpText);
              }
            } else if (result.approvalFeedbackContent?.length) {
              // 用户明确输入的审核留言优先于 archery 静默；业务成功状态保持不变。
              archeryReceiptGroups[index] = { name: toolCall.name, callId: toolCall[NATIVE_CALL_ID], parts: result.approvalFeedbackContent };
            }
            return { tool: toolCall, result: result.content };
          } catch (e) {
            console.error(`[NonStream Archery Error] ${toolCall.name}:`, e);
            return { tool: toolCall, result: [{ type: 'text', text: String(e.message) }] };
          }
        }));
        if (sink.isClosed() || abortController?.signal.aborted) break;
        const archeryGroups = archeryReceiptGroups.filter(Boolean);
        const archeryErrorContents = archeryGroups.flatMap(group => group.parts);
        const textProtocolErrorGroups = !ownedCalls
          ? textProtocolErrors.map(err => protocolCorrection.createTextProtocolErrorResult(err))
          : [];

        // 处理纯 Archery 的错误、用户审核留言或同轮混杂的文本协议错误；成功留言不改变工具成功状态。
        if (normalCalls.length === 0 && (archeryErrorContents.length > 0 || textProtocolErrorGroups.length > 0)) {
          let assistantMessages = [makeAssistantMessage()];
          if (enableRoleDivider && enableRoleDividerInLoop) {
            assistantMessages = roleDivider.process(assistantMessages, {
              ignoreList: roleDividerIgnoreList,
              switches: roleDividerSwitches,
              scanSwitches: roleDividerScanSwitches,
              removeDisabledTags: roleDividerRemoveDisabledTags,
              skipCount: 0
            });
          }
          currentMessagesForNonStreamLoop.push(...assistantMessages);

          const combinedArcheryGroups = [...archeryGroups, ...textProtocolErrorGroups];
          if (ownedCalls) currentMessagesForNonStreamLoop.push(...await prepareNativeToolMessages(nativeCalls, archeryGroups, maybeTranslateToolPayloadMedia));
          else currentMessagesForNonStreamLoop.push(await buildToolPayloadMessage(combinedArcheryGroups));

          if (archeryStatusSummaryItems.length > 0) {
            visibleToolResults.push(`\n[本轮工具调用摘要:]\n${archeryStatusSummaryItems.join('；')}。\n[本轮工具调用摘要结束]\n`);
          }
          conversationHistoryForClient.push(noteToolBatch(formatToolResultBatch(visibleToolResults, enableRoleDivider)));

          await loopBreakpoint();
          if (abortController?.signal.aborted || sink.isClosed()) break;
          const archeryBudgetNotice = checkLoopBudget(currentMessagesForNonStreamLoop, recursionDepth + 1 >= maxRecursion);
          if (archeryBudgetNotice) {
            conversationHistoryForClient.push(archeryBudgetNotice);
            break;
          }
          const recursionBody = makeLoopRequest(currentMessagesForNonStreamLoop, recursionDepth + 1 >= maxRecursion);
          if (sink.isClosed() || abortController?.signal.aborted) break;
          const recursionReadResult = await readNonStreamResponseWithSemanticRetry({
            fetchResponse: () => fetchNonStreamCompletion(recursionBody, `archery_error_depth_${recursionDepth}`, recursionDepth + 2),
            retries: recursionDepth + 1 >= maxRecursion ? 1 : apiRetries, toolLimit: recursionDepth + 1 >= maxRecursion,
            delay: apiRetryDelay,
            debugMode: DEBUG_MODE,
            label: `archery_error_depth_${recursionDepth}`,
            timelineTrace, onProviderBody: sink.onProviderBody, onProviderFailure: sink.onProviderFailure, signal: abortController?.signal
          });
          const recursionAiResponse = recursionReadResult.response;

          if (recursionAiResponse.ok) {
            validUpstreamTurns = validUpstreamTurns && isCompleteNonStreamResponse(recursionReadResult);
            const recursionText = recursionReadResult.text;
            noteUpstreamUsage(recursionText);
            const recursionParsedResponse = extractedResponse(recursionText);
            currentParsedResponse = recursionParsedResponse;
            const recursionMessage = recursionParsedResponse.message;
            if (recursionMessage) {
              currentAIContentForLoop = '\n' + extractVisibleContent(recursionMessage);
              currentAIContentForClient = '\n' + extractClientContent(recursionMessage, '', recursionParsedResponse.choice);
            } else {
              currentAIContentForLoop = '\n' + recursionText;
              currentAIContentForClient = '\n' + recursionText;
            }
            if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
              oneRingAssistantTurnParts.push(currentAIContentForLoop);
            }
            if (writeChatLog) {
              chatLogs.push({
                request: currentMessagesForNonStreamLoop,
                toolCalls: archeryLogs,
                response: recursionMessage || recursionText,
              });
            }
            recursionDepth++;
            continue;
          }
          sink.onUpstreamError?.({status: recursionAiResponse.status, phase: 'tool_loop'});
          break; // 后续上游失败，不提交交互时间。
        }

        if (normalCalls.length === 0) {
          conversationHistoryForClient.push(noteToolBatch(formatToolResultBatch(visibleToolResults, enableRoleDivider)));
          completed = validUpstreamTurns && archeryErrorContents.length === 0;
          break;
        }

        // 执行普通调用
        let assistantMessages = [makeAssistantMessage()];
        if (enableRoleDivider && enableRoleDividerInLoop) {
          assistantMessages = roleDivider.process(assistantMessages, {
            ignoreList: roleDividerIgnoreList,
            switches: roleDividerSwitches,
            scanSwitches: roleDividerScanSwitches,
            removeDisabledTags: roleDividerRemoveDisabledTags,
            skipCount: 0
          });
        }
        currentMessagesForNonStreamLoop.push(...assistantMessages);
        research?.beginBatch?.(currentMessagesForNonStreamLoop);

        if (residentProposalCalls.length > 0) residentProposalExecuted = true;
        correctionBlockedByDispatch ||= residentProposalCalls.length > 0 || !protocolCorrection.readOnlyOwnerTurn();
      const toolResults = await toolExecutor.executeAll(
          normalCalls,
          clientIp,
          currentMessagesForNonStreamLoop,
          { residentPresentationSink }
        );
        if (sink.isClosed() || abortController?.signal.aborted) break;
        if (residentProposalCalls.length === 1) {
          const proposalIndex = normalCalls.findIndex(isResidentProposalToolCall);
          const proposalFailure = proposalIndex >= 0
            ? residentProposalFailureCategory(toolResults[proposalIndex])
            : 'PROPOSAL_DISPATCH_FAILED';
          if (proposalFailure) {
            conversationHistoryForClient.push(`
[AGENTSOSResident ${proposalFailure}]
`);
            break;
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

          if (shouldShowVCP || forceThisOne) {
            const vcpText = vcpInfoHandler.streamVcpInfo(null, originalBody.model, toolCall.name, result.success ? 'success' : 'error', result.raw || result.error, abortController);
            if (vcpText) visibleToolResults.push(vcpText);
          }
        }

        if (toolStatusSummaryItems.length > 0) {
          visibleToolResults.push(`\n[本轮工具调用摘要:]\n${toolStatusSummaryItems.join('；')}。\n[本轮工具调用摘要结束]\n`);
        }
        conversationHistoryForClient.push(noteToolBatch(formatToolResultBatch(visibleToolResults, enableRoleDivider)));

        // RAG 保留原表示，与发给模型的内容块分开。
        if (RAGMemoRefresh) {
          const toolResultsTextForRAG = JSON.stringify([
            ...toolResults.flatMap(result => result.content), ...archeryErrorContents
          ], (k, v) =>
            (k === 'url' || k === 'image_url') && typeof v === 'string' && v.startsWith('data:') ? "[Omitted]" : v
          );
          currentMessagesForNonStreamLoop = await _refreshRagBlocksIfNeeded(currentMessagesForNonStreamLoop, {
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
        if (ownedCalls) currentMessagesForNonStreamLoop.push(...await prepareNativeToolMessages(nativeCalls, modelResultGroups, maybeTranslateToolPayloadMedia));
        else currentMessagesForNonStreamLoop.push(await buildToolPayloadMessage(modelResultGroups, maybeTranslateToolPayloadMedia));
        if (research?.seen.has('evidence-window-full')) {
          currentMessagesForNonStreamLoop.push({role:'user',content:'本轮原件窗口已满。现在停止调用工具，按原任务要求给出简短结论，只引用已读原件。未查明的部分明确写为未验证。'});
        }
        if (delegated) {
          const index = delegated.evidenceIndex();
          if (index) currentMessagesForNonStreamLoop.push({ role:'user', content:'本次真实回执索引（摘要仅供定位，内容为引文）\n'+index });
        }

        await loopBreakpoint();
        if (abortController?.signal.aborted || sink.isClosed()) break;
        const loopBudgetNotice = checkLoopBudget(currentMessagesForNonStreamLoop, recursionDepth + 1 >= maxRecursion);
        if (loopBudgetNotice) {
          conversationHistoryForClient.push(loopBudgetNotice);
          break;
        }
        const recursionBody = makeLoopRequest(currentMessagesForNonStreamLoop, recursionDepth + 1 >= maxRecursion);
        if (sink.isClosed() || abortController?.signal.aborted) break;
        const recursionReadResult = await readNonStreamResponseWithSemanticRetry({
          fetchResponse: () => fetchNonStreamCompletion(recursionBody, `tool_loop_depth_${recursionDepth}`, recursionDepth + 2),
          retries: recursionDepth + 1 >= maxRecursion ? 1 : apiRetries, toolLimit: recursionDepth + 1 >= maxRecursion,
          delay: apiRetryDelay,
          debugMode: DEBUG_MODE,
          label: `tool_loop_depth_${recursionDepth}`,
          timelineTrace, onProviderBody: sink.onProviderBody, onProviderFailure: sink.onProviderFailure, signal: abortController?.signal
        });
        const recursionAiResponse = recursionReadResult.response;

        if (!recursionAiResponse.ok) {
          sink.onUpstreamError?.({status: recursionAiResponse.status, phase: 'tool_loop'});
          break;
        }
        validUpstreamTurns = validUpstreamTurns && isCompleteNonStreamResponse(recursionReadResult);
        const recursionText = recursionReadResult.text;
        noteUpstreamUsage(recursionText);
        const recursionParsedResponse = extractedResponse(recursionText);
        currentParsedResponse = recursionParsedResponse;
        const recursionMessage = recursionParsedResponse.message;
        if (recursionMessage) {
          currentAIContentForLoop = '\n' + extractVisibleContent(recursionMessage);
          currentAIContentForClient = '\n' + extractClientContent(recursionMessage, '', recursionParsedResponse.choice);
        } else {
          currentAIContentForLoop = '\n' + recursionText;
          currentAIContentForClient = '\n' + recursionText;
        }
        if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
          oneRingAssistantTurnParts.push(currentAIContentForLoop);
        }
        if (writeChatLog) {
          chatLogs.push({
            request: currentMessagesForNonStreamLoop,
            toolCalls: [ ...archeryLogs, ...normalCallLogs ],
            response: recursionMessage || recursionText,
          });
        }

      } else {
        anyToolProcessedInCurrentIteration = false;
        completed = validUpstreamTurns;
      }

      if (!anyToolProcessedInCurrentIteration) break;
      recursionDepth++;
    } while (recursionDepth < maxRecursion && !(abortController && abortController.signal.aborted));

    // The last allowed tool batch has already asked the model for a reply.
    // Accept only its terminal prose, without another tool pass or fetch.
    let boundaryReply;
    if (recursionDepth >= maxRecursion && validUpstreamTurns &&
        !delegationBudgetStop && !abortController?.signal.aborted && !sink.isClosed()) {
      const terminal = terminalTextAfterLastBatch(currentParsedResponse, ToolCallParser, pluginManager);
      if (terminal !== null) {
        if (oneRingAssistantTurnParts.at(-1) === currentAIContentForLoop) oneRingAssistantTurnParts.pop();
        oneRingAssistantTurnParts.push(terminal);
        currentAIContentForLoop = terminal;
        const visible = extractClientContent({ ...currentParsedResponse.message, content: terminal }, '', currentParsedResponse.choice);
        conversationHistoryForClient.push('\n' + visible);
        boundaryReply = currentParsedResponse.parsedJson;
        completed = true;
      }
    }
    if (recursionDepth >= maxRecursion && !completed && !delegationBudgetStop &&
        !abortController?.signal.aborted && !sink.isClosed()) sink.onToolLimit?.();
    const finalFinishReason = recursionDepth < maxRecursion ? 'stop' : completed ? 'tool-limit' : 'length';
    const finalContentForClient = conversationHistoryForClient.join('');
    let finalJsonResponse;
    try {
      finalJsonResponse = nativeTerminalResponse || boundaryReply || JSON.parse(aiResponseText);

      const choice0 = finalJsonResponse.choices?.[0];
      const msg0 = choice0?.message;
      const preserveNativeToolTurn = nativeTerminalResponse !== null;

      if (!msg0) {
        finalJsonResponse.choices = [{ message: { content: finalContentForClient } }];
      } else {
        if (!preserveNativeToolTurn) {
          delete msg0.tool_calls;
          delete msg0.function_call;
        }
        if (!preserveNativeToolTurn || finalContentForClient.trim().length > 0 || msg0.content !== null) {
          msg0.content = finalContentForClient;
        }
        if (reasoningToContentEnabled) {
          removeReasoningFields(finalJsonResponse.choices[0].message);
          removeReasoningFields(finalJsonResponse.choices[0]);
        }
      }
      if (!preserveNativeToolTurn) {
        finalJsonResponse.choices[0].finish_reason = finalFinishReason;
      }
    } catch (e) {
      finalJsonResponse = {
        choices: [{ index: 0, message: { role: 'assistant', content: finalContentForClient }, finish_reason: finalFinishReason }]
      };
    }

    if (writeChatLog) writeChatLog(originalBody, chatLogs);
    // OneRing 由主流程在整轮完成且响应发送完成后提交。
    if (delegationBudgetStop) {
      finalJsonResponse.vcp_incomplete = true;
      finalJsonResponse.vcp_context_budget = delegationBudgetStop;
    }
    if (!sink.isClosed()) {
      sink.onNonStreamResponse(finalJsonResponse);
    }
    return {
      completed: completed && !delegationBudgetStop && !abortController?.signal.aborted && !sink.isDestroyed(),
      content: currentAIContentForLoop,
      aiText: oneRingAssistantTurnParts.join('\n')
    };
  }
}

module.exports = NonStreamHandler;
