import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { getEventListeners } from "node:events"

// Stub getHttpFetch so streamChat hits our in-test responder; keep the
// rest of tauri-fetch (notably isFetchNetworkError) real so the existing
// cross-webview tests below still exercise the genuine classifier.
const mockHttpFetch = vi.fn<(url: string, opts?: RequestInit) => Promise<Response>>()
vi.mock("./tauri-fetch", async () => {
  const actual = await vi.importActual<typeof import("./tauri-fetch")>("./tauri-fetch")
  return { ...actual, getHttpFetch: () => Promise.resolve(mockHttpFetch) }
})

import { isFetchNetworkError, isReasoningOnlyResponseError, streamChat } from "./llm-client"
import type { LlmConfig } from "@/stores/wiki-store"

/**
 * Guards for cross-webview error detection. Tauri renders the frontend
 * with WebKit on macOS/Linux and Edge WebView2 (Chromium) on Windows,
 * and each backend phrases fetch failures differently. These tests pin
 * down that every real-world error shape gets classified as a network
 * error so the user sees a helpful message instead of a raw stack.
 */
describe("isFetchNetworkError — cross-webview fetch failures", () => {
  it("recognises WebKit's 'Load failed' (macOS / Linux GTK)", () => {
    const e = new Error("Load failed")
    expect(isFetchNetworkError(e)).toBe(true)
  })

  it("recognises Chromium/Edge's TypeError: Failed to fetch (Windows)", () => {
    // Real Chromium throws a TypeError with this exact shape.
    const e = new TypeError("Failed to fetch")
    expect(isFetchNetworkError(e)).toBe(true)
  })

  it("recognises any TypeError (Chromium fetch failure class)", () => {
    // Chromium also throws TypeError with messages like "NetworkError
    // when attempting to fetch resource." — the name alone is enough.
    const e = new TypeError("NetworkError when attempting to fetch resource.")
    expect(isFetchNetworkError(e)).toBe(true)
  })

  it("recognises messages containing 'network error' (mid-stream drops)", () => {
    const e = new Error("The network error occurred while reading")
    expect(isFetchNetworkError(e)).toBe(true)
  })

  it("rejects AbortError (user cancelled)", () => {
    const e = new Error("The operation was aborted.")
    e.name = "AbortError"
    expect(isFetchNetworkError(e)).toBe(false)
  })

  it("rejects plain application errors (HTTP 4xx surfaced as Error)", () => {
    const e = new Error("HTTP 401: Unauthorized")
    expect(isFetchNetworkError(e)).toBe(false)
  })

  it("rejects non-Error values (strings, null, objects)", () => {
    expect(isFetchNetworkError("boom")).toBe(false)
    expect(isFetchNetworkError(null)).toBe(false)
    expect(isFetchNetworkError(undefined)).toBe(false)
    expect(isFetchNetworkError({ message: "Load failed" })).toBe(false)
  })

  it("recognises the Tauri HTTP plugin's reqwest body errors (error decoding response body)", () => {
    // tauri-plugin-http routes through Rust reqwest; a connection dropped
    // mid-body rejects the read with reqwest's own wording, not a TypeError.
    expect(isFetchNetworkError(new Error("error decoding response body"))).toBe(true)
    expect(isFetchNetworkError(new Error("error sending request for url (https://x/v1): connection reset"))).toBe(true)
  })
})

describe("streamChat — transient transport retry", () => {
  beforeEach(() => {
    mockHttpFetch.mockReset()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const erroredBody = (message: string, native = false) => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.error(native ? message : new Error(message)) },
  }), { status: 200 })
  const completeBody = (text: string) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`${openAiSseToken(text)}\n\ndata: [DONE]\n\n`))
      controller.close()
    },
  }), { status: 200 })

  it("retries a native IPC connection error before response headers", async () => {
    mockHttpFetch.mockRejectedValueOnce("error sending request for url (https://x/v1/messages)")
      .mockResolvedValueOnce(completeBody("核对完成"))
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    const promise = streamChat(customStreamingCfg, [{ role: "user", content: "核对" }], callbacks)
    await vi.advanceTimersByTimeAsync(1000)
    await promise
    expect(mockHttpFetch).toHaveBeenCalledTimes(2)
    expect(callbacks.onToken).toHaveBeenCalledExactlyOnceWith("核对完成")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).not.toHaveBeenCalled()
  })

  it.each([false, true])("retries once when the body fails before any content was delivered (native string: %s)", async (native) => {
    mockHttpFetch
      .mockResolvedValueOnce(erroredBody("error decoding response body", native))
      .mockResolvedValueOnce(completeBody("合并结果"))
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    const promise = streamChat(customStreamingCfg, [{ role: "user", content: "合并" }], callbacks)
    await vi.advanceTimersByTimeAsync(1000)
    await promise
    expect(mockHttpFetch).toHaveBeenCalledTimes(2)
    expect(callbacks.onError).not.toHaveBeenCalled()
    expect(callbacks.onToken).toHaveBeenCalledWith("合并结果")
    expect(callbacks.onDone).toHaveBeenCalledTimes(1)
  })

  it("reports a connection error after the retry budget is spent", async () => {
    mockHttpFetch
      .mockResolvedValueOnce(erroredBody("error decoding response body"))
      .mockResolvedValueOnce(erroredBody("error decoding response body"))
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    const promise = streamChat(customStreamingCfg, [{ role: "user", content: "合并" }], callbacks)
    await vi.advanceTimersByTimeAsync(1000)
    await promise
    expect(mockHttpFetch).toHaveBeenCalledTimes(2)
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
    expect(callbacks.onError.mock.calls[0][0].message).toMatch(/Connection lost during streaming/)
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("does not replay a stream that already delivered content", async () => {
    const partial = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${openAiSseToken("前半")}\n\n`))
      },
      // 第一块被读走后才断流，模拟已交付部分内容的连接中断。
      pull(controller) { controller.error(new Error("error decoding response body")) },
    }), { status: 200 })
    mockHttpFetch.mockResolvedValueOnce(partial).mockResolvedValueOnce(completeBody("不应出现"))
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    const promise = streamChat(customStreamingCfg, [{ role: "user", content: "合并" }], callbacks)
    await vi.advanceTimersByTimeAsync(1000)
    await promise
    expect(mockHttpFetch).toHaveBeenCalledTimes(1)
    expect(callbacks.onToken).toHaveBeenCalledWith("前半")
    expect(callbacks.onError).toHaveBeenCalledTimes(1)
  })
})

describe("isReasoningOnlyResponseError", () => {
  it("recognises the reasoning-only stream diagnostic", () => {
    expect(isReasoningOnlyResponseError(
      new Error("Model produced 2,176 characters of reasoning / chain-of-thought, but no actual response content. Try again."),
    )).toBe(true)
    expect(isReasoningOnlyResponseError(new Error("plain provider error"))).toBe(false)
  })
})

/**
 * The streaming-path abort handling. When the 30-min backstop fires
 * mid-stream the Tauri HTTP plugin tears the body stream down with a
 * BARE STRING "Request cancelled" (controller.error(string)), not an
 * Error. The old guard only matched `err instanceof Error`, so that
 * string fell through to the generic branch and surfaced verbatim —
 * exactly the cryptic "request cancelled" the dedup scan showed. These
 * pin down that the string is now recognized as an abort and mapped to
 * the actionable timeout message (or a silent cancel when no backstop).
 */
const cfg: LlmConfig = {
  provider: "ollama",
  apiKey: "",
  model: "qwen3:8b",
  ollamaUrl: "http://localhost:11434",
  customEndpoint: "",
  apiMode: "chat_completions",
  maxContextSize: 8192,
}

const customStreamingCfg: LlmConfig = {
  ...cfg,
  provider: "custom",
  model: "local-openai-model",
  customEndpoint: "http://127.0.0.1:13305/v1",
}

function openAiSseToken(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`
}

describe("连续审阅请求的取消资源释放", () => {
  afterEach(() => vi.useRealTimers())

  it.each(["success", "fetch-error", "http-error"])("同一取消信号连续执行 16 次 %s 后，不残留监听或超时器", async (mode) => {
    vi.useFakeTimers()
    mockHttpFetch.mockReset()
    mockHttpFetch.mockImplementation(async () => {
      if (mode === "fetch-error") throw new TypeError("Failed to fetch")
      return new Response(JSON.stringify(mode === "http-error" ? { error: "unavailable" } : { choices: [{ message: { content: "完成" } }] }), { status: mode === "http-error" ? 503 : 200, headers: { "Content-Type": "application/json" } })
    })
    const controller = new AbortController()
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    for (let index = 0; index < 16; index++) {
      const call = streamChat({ ...cfg, streamingEnabled: false }, [{ role: "user", content: "检查事实。" }], callbacks, controller.signal)
      await vi.advanceTimersByTimeAsync(1000)
      await call
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
    }
    expect(mockHttpFetch).toHaveBeenCalledTimes(mode === "success" ? 16 : 32)
    if (mode === "success") expect(callbacks.onDone).toHaveBeenCalledTimes(16)
    else expect(callbacks.onError).toHaveBeenCalledTimes(16)
  })
})

describe("streamChat — buffered streaming responses", () => {
  beforeEach(() => mockHttpFetch.mockReset())

  it.each(["complete", "endpoint-error", "transport-error"])("私有响应流在 %s 后结束请求，不进入 WebKit 的读锁释放死锁路径", async (mode) => {
    // 真实桌面采样显示 releaseLock 持有 reader 锁时触发 GC，GC 线程又等待同一锁。
    // Node 无法重现 WebKit 的线程互锁；这里用失败哨兵确保生产传输不再进入该路径。
    const release = vi.spyOn(ReadableStreamDefaultReader.prototype, "releaseLock")
      .mockImplementation(() => { throw new Error("WebKit releaseLock/GC deadlock sentinel") })
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (mode === "transport-error") controller.error(new TypeError("Load failed"))
        else {
          controller.enqueue(new TextEncoder().encode(mode === "complete"
            ? `${openAiSseToken("完成")}\n\ndata: [DONE]\n\n`
            : 'data: {"error":{"message":"stream failed"}}\n\n'))
          if (mode === "complete") controller.close()
        }
      },
      cancel() { cancelled = true },
    })
    mockHttpFetch.mockResolvedValue(new Response(body, { status: 200 }))
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    try {
      await expect(streamChat(customStreamingCfg, [{ role: "user", content: "检查事实" }], callbacks))
        .resolves.toBeUndefined()
      expect(release).not.toHaveBeenCalled()
      expect(callbacks.onDone).toHaveBeenCalledTimes(mode === "complete" ? 1 : 0)
      expect(callbacks.onError).toHaveBeenCalledTimes(mode === "complete" ? 0 : 1)
      if (mode === "endpoint-error") expect(cancelled).toBe(true)
    } finally {
      release.mockRestore()
    }
  })

  it("surfaces a JSON endpoint error returned inside HTTP 200", async () => {
    mockHttpFetch.mockResolvedValue(new Response(JSON.stringify({
      error: { code: 400, message: "request exceeds available context" },
    }), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(
      customStreamingCfg,
      [{ role: "user", content: "hi" }],
      { onToken, onDone, onError },
    )

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][0].message).toBe(
      "LLM endpoint error 400: request exceeds available context",
    )
    expect(onToken).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
  })

  it("retries a custom endpoint without temperature when the provider rejects it", async () => {
    mockHttpFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: "Unsupported parameter: temperature" },
      }), { status: 400 }))
      .mockResolvedValueOnce(new Response([
        openAiSseToken("retried"),
        "data: [DONE]",
      ].join("\n\n"), { status: 200 }))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(
      customStreamingCfg,
      [{ role: "user", content: "hi" }],
      { onToken, onDone, onError },
      undefined,
      { temperature: 0.1, max_tokens: 512 },
    )

    expect(mockHttpFetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(mockHttpFetch.mock.calls[0][1]?.body))).toMatchObject({
      temperature: 0.1,
      max_tokens: 512,
    })
    const retryBody = JSON.parse(String(mockHttpFetch.mock.calls[1][1]?.body))
    expect(retryBody.temperature).toBeUndefined()
    expect(retryBody.max_tokens).toBe(512)
    expect(onToken).toHaveBeenCalledWith("retried")
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it("cancels a still-open response body after an SSE endpoint error", async () => {
    let bodyCancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"error":{"message":"stream failed"}}\n',
        ))
      },
      cancel() {
        bodyCancelled = true
      },
    })
    mockHttpFetch.mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(
      customStreamingCfg,
      [{ role: "user", content: "hi" }],
      { onToken, onDone, onError },
    )

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][0].message).toBe("LLM endpoint error: stream failed")
    expect(bodyCancelled).toBe(true)
    expect(onToken).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
  })

  it("parses every record from a fully buffered SSE body", async () => {
    const body = [
      openAiSseToken("Hello"),
      "",
      openAiSseToken(" world"),
      "",
      "data: [DONE]",
      "",
    ].join("\n")
    mockHttpFetch.mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(
      customStreamingCfg,
      [{ role: "user", content: "hi" }],
      { onToken, onDone, onError },
    )

    expect(onToken.mock.calls.map(([token]) => token)).toEqual(["Hello", " world"])
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it("reports token-limit stream completion without discarding emitted content", async () => {
    const body = [
      openAiSseToken("partial analysis"),
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] })}`,
      "data: [DONE]",
    ].join("\n\n")
    mockHttpFetch.mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(
      customStreamingCfg,
      [{ role: "user", content: "hi" }],
      { onToken, onDone, onError },
    )

    expect(onToken).toHaveBeenCalledWith("partial analysis")
    expect(onDone).toHaveBeenCalledWith({ finishReason: "length", truncated: true })
    expect(onError).not.toHaveBeenCalled()
  })

  it.each([
    [
      "Anthropic",
      'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}',
      "max_tokens",
    ],
    [
      "Gemini",
      'data: {"candidates":[{"finishReason":"MAX_TOKENS"}]}',
      "MAX_TOKENS",
    ],
  ])("reports %s token-limit completion", async (_provider, terminal, reason) => {
    mockHttpFetch.mockResolvedValue(new Response([
      openAiSseToken("partial"),
      terminal,
    ].join("\n\n"), { status: 200 }))
    const onDone = vi.fn()

    await streamChat(
      customStreamingCfg,
      [{ role: "user", content: "hi" }],
      { onToken: vi.fn(), onDone, onError: vi.fn() },
    )

    expect(onDone).toHaveBeenCalledWith({ finishReason: reason, truncated: true })
  })

  it("reports a normal stop as complete", async () => {
    mockHttpFetch.mockResolvedValue(new Response([
      openAiSseToken("complete"),
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
    ].join("\n\n"), { status: 200 }))
    const onDone = vi.fn()

    await streamChat(
      customStreamingCfg,
      [{ role: "user", content: "hi" }],
      { onToken: vi.fn(), onDone, onError: vi.fn() },
    )

    expect(onDone).toHaveBeenCalledWith({ finishReason: "stop", truncated: false })
  })

  it("reports token-limit completion for a non-streaming response", async () => {
    const config = { ...customStreamingCfg, streamingEnabled: false }
    mockHttpFetch.mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: "partial" }, finish_reason: "length" }],
    }), { status: 200 }))
    const onDone = vi.fn()

    await streamChat(
      config,
      [{ role: "user", content: "hi" }],
      { onToken: vi.fn(), onDone, onError: vi.fn() },
    )

    expect(onDone).toHaveBeenCalledWith({ finishReason: "length", truncated: true })
  })

  it("reports an empty token-limited non-streaming response as truncated", async () => {
    const config = { ...customStreamingCfg, streamingEnabled: false }
    mockHttpFetch.mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: "" }, finish_reason: "length" }],
    }), { status: 200 }))
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(
      config,
      [{ role: "user", content: "hi" }],
      { onToken: vi.fn(), onDone, onError },
    )

    expect(onDone).toHaveBeenCalledWith({ finishReason: "length", truncated: true })
    expect(onError).not.toHaveBeenCalled()
  })

  it("normalizes escaped separators in a buffered SSE body", async () => {
    const body = [
      openAiSseToken("Hello"),
      openAiSseToken(" world"),
      "data: [DONE]",
    ].join("\\n\\n")
    mockHttpFetch.mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(
      customStreamingCfg,
      [{ role: "user", content: "hi" }],
      { onToken, onDone, onError },
    )

    expect(onToken.mock.calls.map(([token]) => token)).toEqual(["Hello", " world"])
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it("does not split separator-like text inside streamed JSON content", async () => {
    const content = "first line\n\ndata: still model output"
    const body = [
      openAiSseToken(content),
      "data: [DONE]",
    ].join("\\n\\n")
    mockHttpFetch.mockResolvedValue(new Response(body, { status: 200 }))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(
      customStreamingCfg,
      [{ role: "user", content: "hi" }],
      { onToken, onDone, onError },
    )

    expect(onToken).toHaveBeenCalledWith(content)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })
})

describe("streamChat — non-streaming HTTP responses", () => {
  beforeEach(() => mockHttpFetch.mockReset())

  it("emits one complete token and completes", async () => {
    mockHttpFetch.mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: "complete answer" } }],
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(
      { ...cfg, streamingEnabled: false },
      [{ role: "user", content: "hi" }],
      { onToken, onDone, onError },
    )

    expect(onToken).toHaveBeenCalledTimes(1)
    expect(onToken).toHaveBeenCalledWith("complete answer")
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
    expect(JSON.parse(String(mockHttpFetch.mock.calls[0][1]?.body))).toMatchObject({ stream: false })
  })

  it("reports an empty complete response instead of silently succeeding", async () => {
    mockHttpFetch.mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: "" } }],
    }), { status: 200 }))
    const onError = vi.fn()

    await streamChat(
      { ...cfg, streamingEnabled: false },
      [{ role: "user", content: "hi" }],
      { onToken: vi.fn(), onDone: vi.fn(), onError },
    )

    expect(onError.mock.calls[0][0].message).toContain("empty non-streaming response")
  })
})

/** A Response whose reader.read() stays pending until we reject it,
 *  letting the test interleave the 30-min backstop before the abort.
 *  `readCalled` resolves once streamChat reaches read(), so the test
 *  can await it instead of guessing how many microtasks to flush. */
function pendingStreamResponse(): {
  response: Response
  getReject: () => (e: unknown) => void
  readCalled: Promise<void>
} {
  let reject!: (e: unknown) => void
  let signalReadCalled!: () => void
  const readCalled = new Promise<void>((res) => { signalReadCalled = res })
  const reader = {
    read: () =>
      new Promise<never>((_resolve, rej) => {
        reject = rej
        signalReadCalled()
      }),
    releaseLock: () => {},
    cancel: () => {},
  }
  const response = {
    ok: true,
    body: { getReader: () => reader },
  } as unknown as Response
  return { response, getReject: () => reject, readCalled }
}

describe("streamChat — mid-stream abort mapping", () => {
  beforeEach(() => {
    mockHttpFetch.mockReset()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("maps the plugin's bare-string abort to the timeout message when the 30-min backstop fired", async () => {
    const { response, getReject, readCalled } = pendingStreamResponse()
    mockHttpFetch.mockResolvedValue(response)

    const onError = vi.fn()
    const onDone = vi.fn()
    const promise = streamChat(
      cfg,
      [{ role: "user", content: "hi" }],
      { onToken: vi.fn(), onDone, onError },
      undefined,
      {},
    )

    // Wait until streamChat is parked in read(), then fire the long-horizon
    // backstop and let the plugin error the stream with its bare string.
    await readCalled
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    getReject()("Request cancelled")
    await promise

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][0].message).toMatch(/timed out after 30 min/)
    expect(onDone).not.toHaveBeenCalled()
  })

  it("uses the provider's configured request timeout", async () => {
    const { response, getReject, readCalled } = pendingStreamResponse()
    mockHttpFetch.mockResolvedValue(response)
    const onError = vi.fn()
    const promise = streamChat(
      { ...cfg, requestTimeoutMinutes: 90 },
      [{ role: "user", content: "hi" }],
      { onToken: vi.fn(), onDone: vi.fn(), onError },
    )
    await readCalled
    await vi.advanceTimersByTimeAsync(90 * 60 * 1000)
    getReject()("Request cancelled")
    await promise
    expect(onError.mock.calls[0][0].message).toMatch(/timed out after 90 min/)
  })

  it("treats a bare-string abort as a silent cancel when the backstop did NOT fire", async () => {
    const { response, getReject, readCalled } = pendingStreamResponse()
    mockHttpFetch.mockResolvedValue(response)

    const onError = vi.fn()
    const onDone = vi.fn()
    const promise = streamChat(
      cfg,
      [{ role: "user", content: "hi" }],
      { onToken: vi.fn(), onDone, onError },
      undefined,
      {},
    )

    await readCalled
    getReject()("Request cancelled")
    await promise

    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it("recognises lowercase and single-l cancelled spellings as silent cancels", async () => {
    for (const message of ["request cancelled", "Request canceled"]) {
      const { response, getReject, readCalled } = pendingStreamResponse()
      mockHttpFetch.mockResolvedValueOnce(response)

      const onError = vi.fn()
      const onDone = vi.fn()
      const promise = streamChat(
        cfg,
        [{ role: "user", content: "hi" }],
        { onToken: vi.fn(), onDone, onError },
        undefined,
        {},
      )

      await readCalled
      getReject()(message)
      await promise

      expect(onDone).toHaveBeenCalledTimes(1)
      expect(onError).not.toHaveBeenCalled()
    }
  })

  it("treats pre-fetch bare-string cancel spellings as silent cancels", async () => {
    for (const message of ["request cancelled", "Request canceled"]) {
      mockHttpFetch.mockReset()
      mockHttpFetch.mockRejectedValueOnce(message)

      const onError = vi.fn()
      const onDone = vi.fn()
      await streamChat(
        cfg,
        [{ role: "user", content: "hi" }],
        { onToken: vi.fn(), onDone, onError },
        undefined,
        {},
      )

      expect(onDone).toHaveBeenCalledTimes(1)
      expect(onError).not.toHaveBeenCalled()
    }
  })
})

describe("OpenAI Responses transport", () => {
  const config: LlmConfig = { ...customStreamingCfg, apiMode: "openai_responses" }
  const messages = [{ role: "user", content: "合并示例" }] as const
  const delta = { type: "response.output_text.delta", delta: "{}" }
  const callbacks = () => ({ onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() })

  function respond(events: unknown[]) {
    mockHttpFetch.mockReset().mockResolvedValueOnce(new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    ))
  }

  it("只交付输出文本增量，并等待完成事件", async () => {
    respond([delta, { type: "response.completed", response: { output_text: "{}" } }])
    const result = callbacks()
    await streamChat(config, [...messages], result)
    expect(result.onToken.mock.calls).toEqual([["{}"]])
    expect(result.onDone).toHaveBeenCalledWith({ finishReason: "completed", truncated: false })
    expect(result.onError).not.toHaveBeenCalled()
  })

  it("映射 Responses 的 token 限额为截断", async () => {
    respond([delta, { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }])
    const result = callbacks()
    await streamChat(config, [...messages], result)
    expect(result.onDone).toHaveBeenCalledWith({ finishReason: "max_output_tokens", truncated: true })
  })

  it.each([
    [],
    [{ type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } }],
    [{ type: "response.failed", response: { error: { message: "failed" } } }],
    [{ type: "response.refusal.done" }],
  ].map((terminal) => ({ terminal })))("终止异常时拒绝将部分正文标记为完成 $terminal", async ({ terminal }) => {
    respond([delta, ...terminal])
    const result = callbacks()
    await streamChat(config, [...messages], result)
    expect(result.onDone).not.toHaveBeenCalled()
    expect(result.onError).toHaveBeenCalledOnce()
  })

  it("非流式从 output 中提取消息，忽略推理和其他输出", async () => {
    mockHttpFetch.mockReset().mockResolvedValueOnce(Response.json({
      status: "completed",
      output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "{}" }] }],
    }))
    const result = callbacks()
    await streamChat({ ...config, streamingEnabled: false }, [...messages], result)
    expect(result.onToken.mock.calls).toEqual([["{}"]])
    expect(result.onDone).toHaveBeenCalledWith(expect.objectContaining({ truncated: false }))
    expect(result.onError).not.toHaveBeenCalled()
  })
})
