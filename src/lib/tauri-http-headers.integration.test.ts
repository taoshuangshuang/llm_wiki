/**
 * 使用真实 HTTP 插件，只模拟桌面 IPC，覆盖“后端响应 → Headers → 响应正文”的完整链路。
 * 网关版本头中的全角括号曾在 Headers 构造时触发 TypeError，使成功请求被误报为网络失败。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createRequire } from "node:module"
import { fetch as tauriFetch } from "@tauri-apps/plugin-http"

const invokeMock = vi.fn()
const commonJsFetch = createRequire(import.meta.url)("@tauri-apps/plugin-http").fetch as typeof tauriFetch

const endpoint = "https://gateway.example.com/v1/chat/completions"

/** 模拟 Rust 已收到的响应；每次读取末尾的一个字节表示插件正文流是否结束。 */
function respondWith(headers: [string, string][], chunks: string[], status = 200) {
  const remaining = [...chunks]
  invokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case "plugin:http|fetch":
        return 1
      case "plugin:http|fetch_send":
        return { status, statusText: status === 200 ? "OK" : "Unauthorized", url: endpoint, headers, rid: 2 }
      case "plugin:http|fetch_read_body": {
        if (remaining.length === 0) return new Uint8Array([1]).buffer
        const bytes = new TextEncoder().encode(remaining.shift() ?? "")
        return new Uint8Array([...bytes, 0]).buffer
      }
      case "plugin:http|fetch_cancel_body":
        return
      default:
        throw new Error(`未预期的 HTTP IPC 调用：${command}`)
    }
  })
}

/** Headers 使用字节字符串；按 UTF-8 解码应能还原网关实际返回的头值。 */
function decodeHeader(value: string | null): string {
  expect(value).not.toBeNull()
  return new TextDecoder().decode(Uint8Array.from(value!, (character) => character.charCodeAt(0)))
}

describe.each([["ESM", tauriFetch], ["CommonJS", commonJsFetch]] as const)("桌面 HTTP 插件响应头兼容：%s", (_format, fetch) => {
  beforeEach(() => {
    invokeMock.mockReset()
    // 保留插件和 Tauri invoke 的真实实现，只替换最终进入 Rust 的桥接边界。
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke: invokeMock } })
  })
  afterEach(() => vi.unstubAllGlobals())

  it.each(["v1.6.8（20261112）", "版本：测试网关", "gateway-🚀"])(
    "含 Unicode 的响应头不应阻断成功请求：%s",
    async (version) => {
      respondWith([["x-new-api-version", version], ["content-type", "application/json"]], ['{"ok":true}'])

      const response = await fetch(endpoint)

      expect(response.status).toBe(200)
      expect(decodeHeader(response.headers.get("x-new-api-version"))).toBe(version)
      expect(await response.json()).toEqual({ ok: true })
    },
  )

  it("正常 ASCII 和 Latin-1 头值保持原样，重复响应头仍可读取", async () => {
    respondWith([
      ["content-type", "text/plain; charset=utf-8"],
      ["x-label", "café"],
      ["x-trace", "first"],
      ["x-trace", "second"],
    ], ["正常正文"])

    const response = await fetch(endpoint)

    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    expect(response.headers.get("x-label")).toBe("café")
    expect(response.headers.get("x-trace")).toBe("first, second")
    expect(await response.text()).toBe("正常正文")
  })

  it("带 Unicode 响应头的流式响应及其克隆都能完整读取", async () => {
    const version = "v1.6.8（20261112）"
    const chunks = ['data: {"choices":[{"delta":{"content":"你好"}}]}\n\n', "data: [DONE]\n\n"]
    respondWith([["x-new-api-version", version], ["content-type", "text/event-stream"]], chunks)

    const response = await fetch(endpoint)
    const cloned = response.clone()

    expect(cloned.url).toBe(endpoint)
    expect(cloned.status).toBe(200)
    expect(decodeHeader(cloned.headers.get("x-new-api-version"))).toBe(version)
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe(chunks[0])
    const second = await reader.read()
    expect(new TextDecoder().decode(second.value)).toBe(chunks[1])
    expect((await reader.read()).done).toBe(true)
    expect(await cloned.text()).toBe(chunks.join(""))
  })

  it("Unicode 响应头不应掩盖真正的 HTTP 鉴权错误及错误正文", async () => {
    respondWith([["x-new-api-version", "v1.6.8（20261112）"]], ['{"error":"invalid token"}'], 401)

    const response = await fetch(endpoint)

    expect(response.ok).toBe(false)
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "invalid token" })
  })
})
