/** 主题核对失败必须交付可审阅的原因，不能只留下通用错误标题。 */
import { beforeEach, expect, it, vi } from "vitest"
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
import { streamChat } from "./llm-client"
import { selectIngestPageTarget } from "./ingest-page-reuse"
import { useWikiStore } from "@/stores/wiki-store"

const candidates = [{ path: "wiki/concepts/a.md", content: "# 既有主题" }]
let output: string
beforeEach(() => {
  output = ""
  vi.clearAllMocks()
  vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
    callbacks.onToken(output)
    callbacks.onDone()
  })
})

it.each([128_000, 524_288, 1_000_000])("上下文 %i 的核对输出随实际输入变化，不受候选数量公式限制", async (maxContextSize) => {
  const pages = [{ path: "wiki/concepts/既有页.md", content: "旧正文" }]
  output = JSON.stringify({ decisions: pages.map(({ path }) => ({ path, verdict: "different" })) })
  const config = { ...useWikiStore.getState().llmConfig, maxContextSize }
  let previous = Infinity
  for (const incoming of ["# 新主题", "# 新主题\n" + "正文".repeat(5_000)]) {
    await selectIngestPageTarget(config, incoming, pages, "核对主题")
    const call = vi.mocked(streamChat).mock.lastCall!
    const inputChars = call[1].reduce((sum, message) => sum + String(message.content).length, 0)
      + (call[4]?.structuredOutput?.promptSuffix?.length ?? 0)
    const tokens = call[4]!.max_tokens!
    expect(tokens).toBe(Math.min(65_536, Math.floor((maxContextSize - inputChars - 1024) / 4)))
    expect(tokens).toBeLessThanOrEqual(previous)
    expect(call[4]!.reasoning).toEqual({ mode: "off" })
    previous = tokens
  }
})

it("容量不足属于执行失败，不调用模型或伪装为主题不确定", async () => {
  vi.mocked(streamChat).mockClear()
  await expect(selectIngestPageTarget(
    { ...useWikiStore.getState().llmConfig, maxContextSize: 4096 }, "正文".repeat(3000), candidates, "核对主题",
  )).rejects.toThrow("Insufficient context capacity")
  expect(streamChat).not.toHaveBeenCalled()
})

it.each([
  ["非 JSON", "模型未按约定输出", "原始响应：\n模型未按约定输出"],
  ["空响应", "", "（空响应）"],
  ["缺少数组", '{"sameTopic":true}', "缺少 decisions 数组"],
  ["无效判断", '{"decisions":[{"path":"wiki/concepts/a.md","verdict":"yes"}]}', "无效判断：wiki/concepts/a.md = yes"],
  ["重复候选", '{"decisions":[{"path":"wiki/concepts/a.md","verdict":"same"},{"path":"wiki/concepts/a.md","verdict":"same"}]}', "重复候选：wiki/concepts/a.md"],
  ["未知候选", '{"decisions":[{"path":"wiki/concepts/unknown.md","verdict":"same"}]}', "未知候选：wiki/concepts/unknown.md"],
  ["遗漏候选", '{"decisions":[]}', "遗漏候选：wiki/concepts/a.md"],
  ["不确定主题", '{"decisions":[{"path":"wiki/concepts/a.md","verdict":"uncertain","reason":"新页讲持久化，旧页讲缓存，适用边界未明确"}]}', "新页讲持久化，旧页讲缓存，适用边界未明确"],
])("%s时保留具体诊断与候选路径", async (_mode, response, expected) => {
  output = response
  const error = await selectIngestPageTarget(
    { ...useWikiStore.getState().llmConfig, maxContextSize: 128000 }, "# 新主题", candidates, "核对主题",
  ).catch((failure: Error & { details?: string }) => failure)
  expect(error).toBeInstanceOf(Error)
  expect(error).toHaveProperty("details", expect.stringContaining(expected))
  expect(error).toHaveProperty("details", expect.stringContaining(candidates[0].path))
})

it("遗漏候选时反馈具体路径并重试同一批材料", async () => {
  output = '{"decisions":[{"id":"c1","verdict":"same"}]}'
  vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
    callbacks.onToken('{"decisions":[]}')
    callbacks.onDone()
  })
  await expect(selectIngestPageTarget(useWikiStore.getState().llmConfig, "# 新主题", candidates, "核对主题"))
    .resolves.toBe(candidates[0].path)
  expect(streamChat).toHaveBeenCalledTimes(2)
  expect(JSON.parse(String(vi.mocked(streamChat).mock.lastCall![1][1].content))).toMatchObject({
    incoming: "# 新主题", candidates, retry: { error: "遗漏候选：wiki/concepts/a.md" },
  })
})

it.each([
  ["Connection lost during streaming. Try again.", false],
  ["HTTP 400: 此渠道不支持使用硬限额预算", true],
] as const)("缓冲响应遇到 %s 时仅重试当前核对", async (message, budgetRejected) => {
  output = '{"decisions":[{"id":"c1","verdict":"same"}]}'
  vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
    callbacks.onToken('{"decisions":[')
    callbacks.onError(new Error(message))
  })
  await expect(selectIngestPageTarget(useWikiStore.getState().llmConfig, "# 新主题", candidates, "核对主题"))
    .resolves.toBe(candidates[0].path)
  const [first, retry] = vi.mocked(streamChat).mock.calls
  expect(streamChat).toHaveBeenCalledTimes(2)
  expect(retry[1]).toEqual(first[1])
  if (budgetRejected) expect(retry[4]!.max_tokens).toBeLessThan(first[4]!.max_tokens!)
  else expect(retry[4]).toEqual(first[4])
})

it("旧模板多个同主题目标缺少优选时等待重新核对", async () => {
  const pages = [...candidates, { path: "wiki/concepts/b.md", content: "# 另一候选" }]
  output = JSON.stringify({ decisions: pages.map(({ path }) => ({ path, verdict: "same", reason: "主题与主要用途一致" })) })
  await expect(selectIngestPageTarget(
    { ...useWikiStore.getState().llmConfig, maxContextSize: 128000 }, "# 新主题", pages, "核对主题",
  )).rejects.toMatchObject({ details: expect.stringContaining("wiki/concepts/b.md：same") })
})


it("多个同主题候选由模型选择主要用途最匹配的一页", async () => {
  const pages = [...candidates, { path: "wiki/concepts/b.md", content: "# 缓存清理步骤" }]
  output = JSON.stringify({ selectedPath: pages[1].path, reason: "主要用途都是操作步骤", decisions: pages.map(({ path }) => ({ path, verdict: "same", reason: "同一主题" })) })
  await expect(selectIngestPageTarget({ ...useWikiStore.getState().llmConfig, maxContextSize: 128000 }, "# 缓存清理补充", pages, "核对主题")).resolves.toBe(pages[1].path)
})

it("选中的目标不能越过逐一同主题判断", async () => {
  output = JSON.stringify({ selectedPath: candidates[0].path, decisions: [{ path: candidates[0].path, verdict: "different" }] })
  await expect(selectIngestPageTarget(useWikiStore.getState().llmConfig, "不同用途", candidates, "核对主题")).rejects.toThrow("未通过同主题判断")
})

it.each(["different", "same", "uncertain"])("总览页正文链接到新稿时，复核独立用途：%s", async (verdict) => {
  const overview = { path: "wiki/modules/总览.md", content: "# 总览\n详见 [[表结构]]。" }
  const incoming = "# 表结构\n列出每张表的主键和关系。"
  const response = (decision: string) => JSON.stringify({
    selectedId: decision === "same" ? "c1" : null,
    decisions: [{ id: "c1", verdict: decision }],
  })
  vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
    callbacks.onToken(response("same"))
    callbacks.onDone()
  })
  vi.mocked(streamChat).mockImplementationOnce(async (_config, messages, callbacks) => {
    expect(messages[0].content).toContain("已有页的正文中有一条指向新稿标题的内链")
    callbacks.onToken(response(verdict))
    callbacks.onDone()
  })
  const selection = selectIngestPageTarget(useWikiStore.getState().llmConfig, incoming, [overview], "核对主题")
  if (verdict === "uncertain") await expect(selection).rejects.toThrow("无法合理确定承载页")
  else await expect(selection).resolves.toBe(verdict === "same" ? overview.path : undefined)
  expect(streamChat).toHaveBeenCalledTimes(2)
})


it.each([null, "null"])("候选全部明确不适用时可独立建页，空选择值 %s", async (selectedId) => {
  output = JSON.stringify({ selectedId, decisions: [{ path: candidates[0].path, verdict: "different" }] })
  await expect(selectIngestPageTarget(useWikiStore.getState().llmConfig, "不同用途", candidates, "核对主题")).resolves.toBeUndefined()
})


it("上下文不足以一次核对时，分批传入所有候选的完整正文", async () => {
  const pages = [0, 1, 2].map((i) => ({ path: `wiki/concepts/${i}.md`, content: String(i).repeat(4_000) }))
  const visited: typeof pages = []
  vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
    const input = JSON.parse(String(messages[1].content))
    visited.push(...input.candidates)
    callbacks.onToken(JSON.stringify({ decisions: input.candidates.map(({ path }: { path: string }) => ({
      path, verdict: path === pages[1].path ? "same" : "different",
    })) }))
    callbacks.onDone()
  })
  const config = { ...useWikiStore.getState().llmConfig, maxContextSize: 10_000 }
  await expect(selectIngestPageTarget(config, "当前正文", pages, "核对主题")).resolves.toBe(pages[1].path)
  expect(streamChat).toHaveBeenCalledTimes(3)
  expect(visited).toEqual(pages)
})


it("按请求内的简短编号定位候选，避免模型抄写路径出错", async () => {
  output = JSON.stringify({ selectedId: "c1", decisions: [{ id: "c1", verdict: "same" }] })
  await expect(selectIngestPageTarget(useWikiStore.getState().llmConfig, "当前正文", candidates, "核对主题")).resolves.toBe(candidates[0].path)
})

it("归属核对截断后仅细分未完成的一批，并重新比较完整候选", async () => {
  const pages = [...candidates, { path: "wiki/concepts/b.md", content: "# 不同主题" }]
  vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
    const { candidates: group } = JSON.parse(String(messages[1].content)) as { candidates: typeof pages }
    if (group.length > 1) {
      callbacks.onToken('{"decisions":[')
      callbacks.onDone({ truncated: true, finishReason: "length" })
      return
    }
    const same = group[0].path === pages[0].path
    callbacks.onToken(JSON.stringify({ selectedId: same ? "c1" : null, decisions: [{ id: "c1", verdict: same ? "same" : "different" }] }))
    callbacks.onDone()
  })
  await expect(selectIngestPageTarget(useWikiStore.getState().llmConfig, "新正文", pages, "核对主题")).resolves.toBe(pages[0].path)
  expect(vi.mocked(streamChat).mock.calls.map(([, messages]) => JSON.parse(String(messages[1].content)).candidates)).toEqual([pages, [pages[0]], [pages[1]]])
})
