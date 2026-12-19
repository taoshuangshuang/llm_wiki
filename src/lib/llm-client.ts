import type { LlmConfig } from "@/stores/wiki-store"
import { isAzureOpenAiEndpoint } from "@/lib/azure-openai"
import { getProviderConfig, supportsStrictJsonSchema, type ChatMessage, type RequestOverrides } from "./llm-providers"
import { getHttpFetch, isFetchNetworkError } from "./tauri-fetch"
import { countReasoningCharsInLine, extractReasoningTextFromLine } from "./reasoning-detector"
import { beginLlmObservation, type LlmObservation } from "./llm-observer"
import { isStructuredOutputUnsupported, StructuredOutputUnsupportedError } from "./llm-json"

export type { ChatMessage, ContentBlock, RequestOverrides } from "./llm-providers"
export { isFetchNetworkError } from "./tauri-fetch"

/** 传输中断及临时网关故障在交付正文前最多重试一次。 */
const TRANSPORT_RETRY_LIMIT = 1
const TRANSPORT_RETRY_DELAY_MS = 1000

export interface StreamCallbacks {
  onToken: (token: string) => void
  onReasoningToken?: (token: string) => void
  onDone: (completion?: StreamCompletion) => void
  onError: (error: Error) => void
}

export interface StreamCompletion {
  finishReason?: string
  truncated: boolean
}

function bufferedStreamCallbacks(callbacks: StreamCallbacks): StreamCallbacks {
  let content = ""
  let reasoning = ""
  return {
    onToken: (token) => { content += token },
    onReasoningToken: (token) => { reasoning += token },
    onDone: (completion) => {
      if (reasoning) callbacks.onReasoningToken?.(reasoning)
      if (content) callbacks.onToken(content)
      callbacks.onDone(completion)
    },
    onError: callbacks.onError,
  }
}

function streamFinishReason(record: string, usesResponses: boolean): string | undefined {
  const payload = record.startsWith("data:") ? record.slice(5).trim() : record.trim()
  if (!payload.startsWith("{")) return undefined
  try {
    const value = JSON.parse(payload) as {
      choices?: Array<{ finish_reason?: string | null }>
      delta?: { stop_reason?: string | null }
      stop_reason?: string | null
      candidates?: Array<{ finishReason?: string | null }>
      type?: string
      response?: { incomplete_details?: { reason?: string } | null }
    }
    if (usesResponses) {
      if (value.type === "response.completed") return "completed"
      if (value.type === "response.incomplete") return value.response?.incomplete_details?.reason ?? "incomplete"
      return undefined
    }
    return value.choices?.[0]?.finish_reason
      ?? value.delta?.stop_reason
      ?? value.stop_reason
      ?? value.candidates?.[0]?.finishReason
      ?? undefined
  } catch {
    return undefined
  }
}

function responseFinishReason(payload: unknown, usesResponses: boolean): string | undefined {
  if (!payload || typeof payload !== "object") return undefined
  const value = payload as {
    choices?: Array<{ finish_reason?: string | null }>
    stop_reason?: string | null
    candidates?: Array<{ finishReason?: string | null }>
    status?: string
    incomplete_details?: { reason?: string } | null
  }
  if (usesResponses) {
    return value.status === "incomplete" ? value.incomplete_details?.reason ?? "incomplete" : value.status
  }
  return value.choices?.[0]?.finish_reason
    ?? value.stop_reason
    ?? value.candidates?.[0]?.finishReason
    ?? undefined
}

function isTokenLimitFinishReason(reason: string | undefined): boolean {
  return Boolean(reason && /^(length|max_tokens|max_output_tokens)$/i.test(reason))
}

// Lazy import keeps the Tauri event/invoke bindings out of bundles that
// never touch the subprocess provider (e.g. vitest with a fetch mock).
async function streamViaClaudeCodeCli(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
) {
  const mod = await import("./claude-cli-transport")
  return mod.streamClaudeCodeCli(config, messages, callbacks, signal, requestOverrides)
}

async function streamViaCodexCli(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
) {
  const mod = await import("./codex-cli-transport")
  return mod.streamCodexCli(config, messages, callbacks, signal, requestOverrides)
}

function parseLines(
  decoder: TextDecoder,
  chunk: Uint8Array,
  buffer: string,
): [string[], string] {
  const text = buffer + decoder.decode(chunk, { stream: true })
  const lines = text.split("\n")
  const remaining = lines.pop() ?? ""
  return [lines, remaining]
}

interface EndpointErrorDetail {
  code?: string | number
  type?: string
  message?: string
  param?: string
}

interface EndpointErrorEnvelope {
  error?: EndpointErrorDetail | string
}

interface StreamEndpointError {
  error: Error
  detail?: EndpointErrorDetail
}

function parseEndpointErrorEnvelope(record: string): StreamEndpointError | null {
  const payload = record.startsWith("data:")
    ? record.slice(5).trim()
    : record

  if (!payload.startsWith("{")) return null

  try {
    const parsed = JSON.parse(payload) as EndpointErrorEnvelope & {
      type?: string
      response?: { error?: EndpointErrorDetail | null }
    }
    if (parsed.type === "response.failed") {
      const detail = parsed.response?.error ?? undefined
      return { error: new Error(detail?.message ?? "OpenAI Responses request failed"), detail }
    }
    if (parsed.type === "response.refusal.delta" || parsed.type === "response.refusal.done") {
      return { error: new Error("OpenAI Responses request was refused") }
    }
    const message = typeof parsed.error === "string"
      ? parsed.error
      : parsed.error?.message
    if (!message) return null

    const code = typeof parsed.error === "object" && parsed.error?.code !== undefined
      ? ` ${parsed.error.code}`
      : ""
    const detail = typeof parsed.error === "object" ? parsed.error : undefined
    return { error: new Error(`LLM endpoint error${code}: ${message}`), detail }
  } catch {
    return null
  }
}

function splitFinalStreamRecords(text: string): string[] {
  // Some local transports expose a fully buffered SSE body with escaped
  // record separators. Only split after a complete JSON SSE record; a model
  // response can legitimately contain the text "\n\ndata:", and splitting
  // that sequence while it is still inside a JSON string would corrupt it.
  if (/[\r\n]/.test(text) || !/^\s*data:/.test(text)) {
    return text.split(/\r?\n/)
  }

  const records: string[] = []
  const separator = /(?:\\r)?\\n(?:\\r)?\\n(?=data:)/g
  let recordStart = 0
  let match: RegExpExecArray | null

  while ((match = separator.exec(text)) !== null) {
    const candidate = text.slice(recordStart, match.index).trim()
    const payload = candidate.startsWith("data:")
      ? candidate.slice(5).trim()
      : ""
    let complete = payload === "[DONE]"
    if (!complete && payload.startsWith("{")) {
      try {
        JSON.parse(payload)
        complete = true
      } catch {
        // The separator-like text is inside an incomplete JSON string.
      }
    }
    if (complete) {
      records.push(candidate)
      recordStart = match.index + match[0].length
    }
  }

  records.push(text.slice(recordStart))
  return records
}

function isRequestCancelledError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /^request cancel(?:l)?ed$/i.test(message.trim())
}

export function isReasoningOnlyResponseError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /^Model produced [\d,]+ characters of reasoning \/ chain-of-thought, but no actual response content\./.test(message)
}

function shouldRetryWithoutTemperature(
  config: LlmConfig,
  status: number,
  errorDetail: string,
  requestOverrides?: RequestOverrides,
): boolean {
  if (config.provider !== "custom" || requestOverrides?.temperature === undefined) return false
  if (status !== 400 && status !== 422) return false
  const detail = errorDetail.toLowerCase()
  return detail.includes("temperature") && (
    detail.includes("unsupported") ||
    detail.includes("not support") ||
    detail.includes("unknown") ||
    detail.includes("not allowed") ||
    detail.includes("only") ||
    detail.includes("invalid")
  )
}

export async function streamChat(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
): Promise<void> {
  const observation = beginLlmObservation(config, messages, requestOverrides)
  if (!observation) return streamChatImpl(config, messages, callbacks, signal, requestOverrides)
  try {
    await streamChatImpl(config, messages, {
      ...callbacks,
      onToken: (text) => { observation.token(text); callbacks.onToken(text) },
      onDone: (completion) => { observation.done(completion); callbacks.onDone(completion) },
      onError: (error) => { observation.error(error); callbacks.onError(error) },
    }, signal, requestOverrides, observation)
  } catch (error) {
    observation.error(error)
    throw error
  } finally {
    await observation.finish(signal?.aborted === true)
  }
}

interface RequestOutcome {
  retryTransport: boolean
  schemaRejection?: string
}

function withStructuredOutputPrompt(config: LlmConfig, messages: ChatMessage[], overrides?: RequestOverrides) {
  const suffix = overrides?.structuredOutput?.promptSuffix
  if (!suffix || !supportsStrictJsonSchema(config)) return messages
  const systemIndex = messages.findIndex((message) => message.role === "system" && typeof message.content === "string")
  const index = systemIndex === -1
    ? messages.findIndex((message) => message.role === "user" && typeof message.content === "string")
    : systemIndex
  return messages.map((message, position) => position === index ? { ...message, content: message.content + suffix } : message)
}

async function streamChatImpl(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
  observation?: LlmObservation,
): Promise<void> {
  let attempt = 0
  for (;;) {
    const outcome: RequestOutcome = { retryTransport: false }
    await streamChatOnce(config, messages, callbacks, signal, requestOverrides, observation, attempt, outcome)
    if (outcome.schemaRejection && requestOverrides?.structuredOutput) {
      if (signal?.aborted) { callbacks.onDone(); return }
      const { structuredOutput, ...remainingOverrides } = requestOverrides
      if (observation?.structuredOutputFallback) observation.structuredOutputFallback(structuredOutput.name, outcome.schemaRejection)
      else console.warn("[LLM] Retrying without JSON Schema:", structuredOutput.name, outcome.schemaRejection)
      requestOverrides = remainingOverrides
      continue
    }
    if (!outcome.retryTransport) return
    attempt++
    await new Promise((resolve) => setTimeout(resolve, TRANSPORT_RETRY_DELAY_MS))
    if (signal?.aborted) { callbacks.onDone(); return }
  }
}

async function streamChatOnce(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  /**
   * Wire-agnostic sampling knobs. The provider's buildBody() translates
   * these into its native schema — OpenAI-style wires accept them at
   * the top level ({temperature: 0.1}), Gemini nests them under
   * generationConfig with renamed keys ({generationConfig: {temperature: 0.1}}).
   * Previously we spread them onto the body here, which broke Gemini
   * with "Unknown name 'temperature': Cannot find field." HTTP 400.
   */
  requestOverrides?: RequestOverrides,
  observation?: LlmObservation,
  transportAttempt = 0,
  outcome: RequestOutcome = { retryTransport: false },
): Promise<void> {
  const { onToken, onDone, onError } = callbacks
  // 瞬时传输故障（连接中途断开、响应体解码失败）只在尚未向调用方交付任何
  // 内容时重试；已经交付过片段的流不能重放，否则调用方会收到重复内容。
  const requestTransportRetry = (): boolean => {
    if (transportAttempt >= TRANSPORT_RETRY_LIMIT || signal?.aborted) return false
    outcome.retryTransport = true
    return true
  }

  // Claude Code CLI uses a subprocess transport (stdin/stdout), not
  // HTTP. Dispatch before getProviderConfig — that function throws for
  // this provider because it has no URL/headers.
  if (config.provider === "claude-code") {
    return streamViaClaudeCodeCli(
      config,
      messages,
      config.streamingEnabled === false ? bufferedStreamCallbacks(callbacks) : callbacks,
      signal,
      requestOverrides,
    )
  }

  if (config.provider === "codex-cli") {
    return streamViaCodexCli(
      config,
      messages,
      config.streamingEnabled === false ? bufferedStreamCallbacks(callbacks) : callbacks,
      signal,
      requestOverrides,
    )
  }

  const providerConfig = getProviderConfig(config)
  const usesResponses = config.provider === "custom" && config.apiMode === "openai_responses"
  const sendsSchema = requestOverrides?.structuredOutput !== undefined && supportsStrictJsonSchema(config)
  const rejectSchema = (message: string, reason: string) => {
    if (requestOverrides?.structuredOutput?.fallback === false) onError(new StructuredOutputUnsupportedError(message))
    else outcome.schemaRejection = reason
  }

  // Combined abort: (a) user cancel, (b) our long-horizon timeout.
  // The long timeout is a backstop for truly stuck requests; it's NOT
  // what fires when a user sees "Timeout" after 2 seconds — that is
  // almost always a fast network failure (DNS, TLS, 404, refused) that
  // WebKit surfaces as a generic "Load failed". We track whether the
  // backstop actually fired so we can tell the two apart in the error.
  const timeoutMinutes = Math.max(1, Math.min(1440, config.requestTimeoutMinutes ?? 30))
  const timeoutMs = timeoutMinutes * 60 * 1000
  let combinedSignal = signal
  let timeoutController: AbortController | undefined
  let timeoutFired = false
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined

  if (typeof AbortSignal.timeout === "function") {
    timeoutController = new AbortController()
    timeoutId = setTimeout(() => {
      timeoutFired = true
      timeoutController?.abort()
    }, timeoutMs)

    if (signal) {
      onAbort = () => {
        clearTimeout(timeoutId)
        timeoutController?.abort()
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    }
    combinedSignal = timeoutController.signal
  }

  // 一次请求结束后释放取消监听与超时器，连续批次不会累计监听或残留定时器。
  try {
    let response: Response
    try {
      const body = providerConfig.buildBody(withStructuredOutputPrompt(config, messages, requestOverrides), requestOverrides)
      const httpFetch = await getHttpFetch()
      await observation?.request(providerConfig.url, body)
      response = await httpFetch(providerConfig.url, {
        method: "POST",
        headers: providerConfig.headers,
        body: JSON.stringify(body),
        signal: combinedSignal,
      })
    } catch (err) {
      if (signal?.aborted) {
        onDone()
        return
      }
      if ((err instanceof Error && err.name === "AbortError") || isRequestCancelledError(err)) {
        // Backstop timeout aborted the request (we tracked this via
        // timeoutFired); treat it as a real timeout rather than a cancel.
        if (timeoutFired) {
          onError(new Error(`Request timed out after ${Math.round(timeoutMs / 60000)} min. Try a faster model or a smaller context.`))
          return
        }
        onDone()
        return
      }
      // 原生 IPC 在连接失败时可能以字符串拒绝，统一后再识别传输故障。
      const failure = err instanceof Error ? err : new Error(String(err))
      if (isFetchNetworkError(failure)) {
        observation?.transportError?.(failure, transportAttempt + 1)
        if (timeoutFired) {
          onError(new Error(`Request timed out after ${Math.round(timeoutMs / 60000)} min. Try a faster model or a smaller context.`))
          return
        }
        if (requestTransportRetry()) return
        // Fast fetch failure: DNS, TLS handshake, connection refused,
        // wrong endpoint, CORS preflight rejection, etc. All webviews
        // collapse this class of failure into an opaque error — point
        // users at the likely cause (endpoint / key / connectivity).
        onError(new Error(`Network error reaching ${providerConfig.url}. Check endpoint URL, API key, and connectivity.`))
        return
      }
      onError(failure)
      return
    }

    observation?.httpStatus(response.status)
    if (!response.ok) {
      if ([502, 503, 504].includes(response.status) && requestTransportRetry()) {
        // 本次响应不会被消费，释放底层读取资源。
        try { await response.body?.cancel() } catch { /* 传输已经关闭 */ }
        return
      }
      let errorDetail = `HTTP ${response.status}: ${response.statusText}`
      try {
        const body = await response.text()
        if (body) errorDetail += ` — ${body}`
      } catch {
        // ignore body read failure
      }
      if (sendsSchema && isStructuredOutputUnsupported(response.status, errorDetail)) {
        rejectSchema(errorDetail, `HTTP ${response.status}: endpoint does not support strict JSON Schema`)
        return
      }
      if (shouldRetryWithoutTemperature(config, response.status, errorDetail, requestOverrides)) {
        const { temperature: _temperature, ...retryOverrides } = requestOverrides ?? {}
        return streamChatImpl(config, messages, callbacks, signal, retryOverrides, observation)
      }
      if (
        response.status === 404 &&
        (config.provider === "azure" ||
          (config.provider === "custom" && isAzureOpenAiEndpoint(config.customEndpoint)))
      ) {
        onError(
          new Error(
            `${errorDetail} — Azure 404 usually means the deployment name is wrong. ` +
              `Set Model to your Azure deployment name (not the model SKU), ` +
              `and Endpoint to https://<resource>.openai.azure.com ` +
              `or .../openai/deployments/<deployment-name>.`,
          ),
        )
        return
      }
      onError(new Error(errorDetail))
      return
    }

    if (!providerConfig.streaming) {
      try {
        const raw = await response.text()
        observation?.rawResponse(raw)
        const payload: unknown = JSON.parse(raw)
        const content = providerConfig.parseResponse(payload)
        const finishReason = responseFinishReason(payload, usesResponses)
        if (usesResponses && !isTokenLimitFinishReason(finishReason) &&
          finishReason !== "completed") {
          onError(new Error("OpenAI Responses request did not complete"))
          return
        }
        if (!content) {
          if (isTokenLimitFinishReason(finishReason)) {
            onDone({ finishReason, truncated: true })
            return
          }
          onError(new Error("Model returned an empty non-streaming response"))
          return
        }
        onToken(content)
        onDone({ finishReason, truncated: isTokenLimitFinishReason(finishReason) })
      } catch (err) {
        if (timeoutFired) {
          onError(new Error(`Request timed out after ${Math.round(timeoutMs / 60000)} min. Try a faster model or a smaller context.`))
          return
        }
        if (
          signal?.aborted ||
          (err instanceof Error && err.name === "AbortError") ||
          isRequestCancelledError(err)
        ) {
          onDone()
          return
        }
        if (isFetchNetworkError(err)) {
          if (requestTransportRetry()) return
          onError(new Error("Connection lost while reading the complete response. Try again."))
          return
        }
        onError(err instanceof Error ? err : new Error(String(err)))
      }
      return
    }

    if (!response.body) {
      onError(new Error("Response body is null"))
      return
    }

    let reader: ReadableStreamDefaultReader<Uint8Array>
    try { reader = response.body.getReader() }
    catch (err) {
      onError(new Error(`Response body is not readable: ${err instanceof Error ? err.message : String(err)}`))
      return
    }
    let bodySettled = false
    // TextDecoder keeps partial multi-byte state, so it must be scoped to this
    // response rather than shared across concurrent research requests.
    const decoder = new TextDecoder()
    let lineBuffer = ""

    // Diagnostic counters. Some OpenAI-compatible endpoints stream
    // chain-of-thought through a `reasoning_content` (DeepSeek-R1,
    // Kimi K2.x) or `reasoning` (Qwen-flavored deployments) field
    // and only put the actual answer in `delta.content` after
    // thinking ends. Misbehaving endpoints sometimes emit kilobytes
    // of reasoning and end the stream with no content at all,
    // leaving the user with a silent empty analysis. We track the
    // two channels separately so the stream-end path can tell the
    // difference between "model said nothing" and "model thought
    // out loud but never produced an answer". See reasoning-
    // detector.ts.
    let contentCharsEmitted = 0
    let reasoningCharsObserved = 0
    let finishReason: string | undefined
    const recordToken = (text: string) => {
      contentCharsEmitted += text.length
      onToken(text)
    }
    const recordReasoning = (line: string) => {
      const reasoningParts = extractReasoningTextFromLine(line)
      for (const part of reasoningParts) {
        callbacks.onReasoningToken?.(part)
      }
    }
    const processRecord = (line: string): StreamEndpointError | null => {
      observation?.rawResponse(`${line}\n`)
      const trimmed = line.trim()
      if (!trimmed) return null

      reasoningCharsObserved += countReasoningCharsInLine(trimmed)
      finishReason = streamFinishReason(trimmed, usesResponses) ?? finishReason
      recordReasoning(trimmed)
      const token = providerConfig.parseStream(trimmed)
      if (token !== null) {
        recordToken(token)
        return null
      }
      return parseEndpointErrorEnvelope(trimmed)
    }
    const stopForEndpointError = async ({ error, detail }: StreamEndpointError) => {
      // An endpoint can emit an error event without closing its SSE response.
      // Cancel the body so that the transport does not keep the connection and
      // its buffers alive after the caller has already received the failure.
      try {
        await reader.cancel()
        bodySettled = true
      } catch {
        // Preserve the endpoint's actionable error if transport cleanup fails.
      }
      // 只有请求级拒绝且流尚未输出时，才可以安全重发。
      if (sendsSchema && detail && contentCharsEmitted === 0 && reasoningCharsObserved === 0) {
        const errorCode = detail.code ?? detail.type
        const status = /^(invalid_request(?:_error)?|unsupported_(?:parameter|value))$/i.test(String(errorCode))
          ? 400
          : Number(errorCode)
        if (isStructuredOutputUnsupported(status, JSON.stringify({ error: detail }))) {
          rejectSchema(error.message, "SSE request error: endpoint does not support strict JSON Schema")
          return
        }
      }
      onError(error)
    }

    try {
      while (true) {
        const { done, value } = await reader.read()

        if (done) {
          bodySettled = true
          const finalText = lineBuffer + decoder.decode()
          for (const line of splitFinalStreamRecords(finalText)) {
            const endpointError = processRecord(line)
            if (endpointError) {
              await stopForEndpointError(endpointError)
              return
            }
          }
          break
        }

        const [lines, remaining] = parseLines(decoder, value, lineBuffer)
        lineBuffer = remaining

        for (const line of lines) {
          const endpointError = processRecord(line)
          if (endpointError) {
            await stopForEndpointError(endpointError)
            return
          }
        }
      }

      if (usesResponses && finishReason !== "completed" && !isTokenLimitFinishReason(finishReason)) {
        onError(new Error("OpenAI Responses stream did not complete"))
        return
      }

      // Stream ended cleanly. If the model produced thinking tokens
      // but no actual answer, surface that as a clear diagnostic
      // instead of letting the caller silently see "" (which usually
      // surfaces several layers up as "analysis not available" with
      // no clue why). Threshold guards against single-stray-byte
      // false positives from spurious empty `reasoning:""` deltas.
      const REASONING_DIAGNOSTIC_THRESHOLD = 200
      if (contentCharsEmitted === 0 && isTokenLimitFinishReason(finishReason)) {
        onDone({ finishReason, truncated: true })
        return
      }
      if (
        contentCharsEmitted === 0 &&
        reasoningCharsObserved >= REASONING_DIAGNOSTIC_THRESHOLD
      ) {
        onError(
          new Error(
            `Model produced ${reasoningCharsObserved.toLocaleString()} characters of reasoning / chain-of-thought, but no actual response content. ` +
            `This usually means the endpoint hit a thinking-token limit, the model didn't transition from thinking to answering, ` +
            `or the endpoint is misbehaving (the official Anthropic / OpenAI APIs don't have this issue). ` +
            `Try a shorter input, increase max_tokens, or switch to a different model in Settings.`,
          ),
        )
        return
      }

      onDone({ finishReason, truncated: isTokenLimitFinishReason(finishReason) })
    } catch (err) {
      // The abort can reach us two ways: a real AbortError, or — when the
      // Tauri HTTP plugin tears down the body stream — a bare *string*
      // "Request cancelled" passed to controller.error(). The latter is not
      // an Error, so the old `err instanceof Error` guard let it fall through
      // to the generic branch and surface verbatim. Recognize both shapes.
      const isAbort =
        signal?.aborted ||
        timeoutFired ||
        (err instanceof Error && err.name === "AbortError") ||
        isRequestCancelledError(err)
      if (isAbort) {
        // Mirror the pre-fetch catch: distinguish our long-horizon backstop
        // (an actionable timeout) from a user-initiated cancel (silent).
        if (timeoutFired) {
          onError(new Error(`Request timed out after ${Math.round(timeoutMs / 60000)} min. Try a faster model or a smaller context.`))
          return
        }
        onDone()
        return
      }
      if (isFetchNetworkError(err)) {
        // Stream reader threw a network error mid-response (connection
        // dropped, server closed early, network blip). Same message
        // regardless of whether the webview is WebKit or Chromium.
        if (contentCharsEmitted === 0 && requestTransportRetry()) return
        onError(new Error("Connection lost during streaming. Try again."))
        return
      }
      onError(err instanceof Error ? err : new Error(String(err)))
    } finally {
      // 此响应只由本次请求消费，不会交给第二个 reader。macOS WebKit 在
      // releaseLock 内分配 TypeError 时可能与 reader 的 GC 标记锁互相等待，
      // 使整个界面停止响应。读完的流直接回收；提前退出则取消底层传输。
      if (!bodySettled) {
        try { await reader.cancel() } catch { /* 保留原始请求结果。 */ }
      }
    }
  } finally {
    clearTimeout(timeoutId)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
}
