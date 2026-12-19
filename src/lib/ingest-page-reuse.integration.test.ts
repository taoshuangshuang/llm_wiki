vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string, args) => command === "wiki_reference_context" ? referenceContextFromFiles(args) : undefined) }))
import { referenceContextFromFiles } from "@/test-helpers/reference-context"
import { retrieveEvidence } from "./evidence-retrieval"
/** 从自动入库入口验证三种候选来源的统一契约，使用真实临时文件系统，仅模拟模型和向量服务。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, fileExists, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { ingestStage } from "@/test-helpers/ingest-stage"

vi.mock("@/commands/fs", () => ({ ...realFs, compareAndWriteFile: vi.fn(realFs.compareAndWriteFile) }))
import { compareAndWriteFile } from "@/commands/fs"
vi.mock("./evidence-retrieval", () => ({ retrieveEvidence: vi.fn() }))
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
vi.mock("./ingest-acceptance", () => ({
  runIngestAcceptance: vi.fn(async () => ({ report: { status: "clear", rounds: [] }, reviews: [] })),
}))
vi.mock("./embedding", async (original) => ({
  ...await original<typeof import("./embedding")>(),
  fetchEmbedding: vi.fn(async () => [1, 0]),
  vectorSearchChunks: vi.fn(async () => []),
  embedPage: vi.fn(async () => true),
}))

import { listIngestRuns } from "./ingest-run"
import { autoIngest } from "./ingest"
import { streamChat } from "./llm-client"
import { parseSources } from "./sources-merge"
import { embedPage, vectorSearchChunks } from "./embedding"
import { useWikiStore } from "@/stores/wiki-store"
import { useActivityStore } from "@/stores/activity-store"
import { useReviewStore } from "@/stores/review-store"

type Origin = "同路径" | "跨目录同名" | "语义召回"
type Verdict = "same" | "different" | "uncertain"
const origins: Origin[] = ["同路径", "跨目录同名", "语义召回"]
const requested = "wiki/concepts/cache.md"
const original = '---\ntype: concept\ntitle: Cache\ncreated: 2020-01-01\nsources: [other.md]\n---\n# Cache\nOld cache evidence. [[cache|旧主题]]'
const incoming = '---\ntype: concept\ntitle: Cache\nsources: [incoming.md]\nrelated: [cache]\n---\n# Cache\nNew cache evidence. [[cache#Details|本页]]\n```text\n[[cache]]\n```'
let project: Awaited<ReturnType<typeof createTempProject>>
let target: string
let verdict: Verdict
let responseOverride: string | undefined
let mergeResponse: string | undefined
let truncated: boolean
let modelError: boolean
let rewriteSource: boolean
let generation: string
let decisionsByPath: Record<string, Verdict>
let compareInputs: Array<{ incoming: string; candidates: Array<{ path: string; content: string }> }>
let mergeCalls: number

beforeEach(async () => {
  vi.clearAllMocks()
  vi.mocked(retrieveEvidence).mockImplementation(async (request) => ({
    status: "completed", evidence: useWikiStore.getState().embeddingConfig.enabled && request.scope?.includePaths?.includes(target) ? [{ path: target }] : [],
    relations: [], targetResults: [], execution: { warnings: [] },
  } as unknown as Awaited<ReturnType<typeof retrieveEvidence>>))
  project = await createTempProject("unified-page-reuse")
  target = requested
  verdict = "same"
  responseOverride = mergeResponse = undefined
  truncated = modelError = rewriteSource = false
  generation = `---FILE: ${requested}---\n${incoming}\n---END FILE---`
  decisionsByPath = {}
  compareInputs = []
  mergeCalls = 0
  await writeFileRaw(`${project.path}/schema.md`, "# Schema\nPreserve independent topics and source evidence.")
  await writeFileRaw(`${project.path}/raw/sources/incoming.md`, "New cache evidence.")
  useWikiStore.setState({
    project: { id: "unified-page-reuse", name: "Test", path: project.path }, outputLanguage: "auto",
    llmConfig: { ...useWikiStore.getState().llmConfig, strictJsonSchema: false },
    multimodalConfig: { ...useWikiStore.getState().multimodalConfig, enabled: false },
    mineruConfig: { ...useWikiStore.getState().mineruConfig, enabled: false },
    embeddingConfig: { ...useWikiStore.getState().embeddingConfig, enabled: false, model: "test", endpoint: "http://embedding.invalid" },
  })
  useActivityStore.setState({ items: [] })
  useReviewStore.setState({ items: [] })
  vi.mocked(embedPage).mockResolvedValue(true)
  vi.mocked(vectorSearchChunks).mockResolvedValue([])
  vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
    const system = String(messages[0].content)
    const stage = ingestStage(system)
    let response = "Source analysis."
    if (stage === "generation") response = generation
    else if (stage === "page-match") {
      const input = JSON.parse(String(messages[1].content))
      compareInputs.push(input)
      if (rewriteSource) await writeFileRaw(`${project.path}/${target}`, `${original}\nConcurrent edit.`)
      if (modelError) { callbacks.onError(new Error("comparison unavailable")); return }
      response = responseOverride ?? JSON.stringify({ decisions: input.candidates.map((page: { path: string }) => ({
        path: page.path, verdict: decisionsByPath[page.path] ?? verdict,
      })) })
    } else if (stage === "merge") {
      mergeCalls++
      // 合并 Mock 保留双方完整正文，使测试只判断目标选择、来源和写入契约。
      const input = JSON.parse(String(messages[1].content))
      response = mergeResponse ?? `${input.previously_collected_material.content}\n${input.additional_material.content}`
    }
    callbacks.onToken(response)
    callbacks.onDone({ truncated: truncated && stage === "page-match" })
  })
})

afterEach(async () => { await project.cleanup() })

/** 只改变旧页的召回渠道，其余入库材料与断言相同。 */
async function prepare(origin: Origin, content = original): Promise<void> {
  if (origin === "跨目录同名") target = "wiki/references/cache.md"
  if (origin === "语义召回") {
    target = "wiki/concepts/expiry.md"
    useWikiStore.setState({ embeddingConfig: { ...useWikiStore.getState().embeddingConfig, enabled: true } })
    vi.mocked(vectorSearchChunks).mockResolvedValue([{ page_id: "concepts/expiry", score: 0.95, chunk_id: "expiry-0", chunk_index: 0, chunk_text: "Old cache evidence.", heading_path: "Cache" }])
  }
  await writeFileRaw(`${project.path}/${target}`, content)
}

function ingest(): Promise<string[]> {
  return autoIngest(project.path, `${project.path}/raw/sources/incoming.md`, {
    ...useWikiStore.getState().llmConfig, apiKey: "test", model: "test", maxContextSize: 128000,
  })
}

it.each([true, false])("逐页更新向量，已经提交的异名页按检索结果进入核对（命中=%s）", async (recallFirst) => {
  const second = "wiki/concepts/second.md"
  generation = [
    `---FILE: ${requested}---\n---\ntype: concept\ntitle: Cache\n---\n# Cache\nFirst evidence.\n---END FILE---`,
    `---FILE: ${second}---\n---\ntype: concept\ntitle: Second\n---\n# Second\nSecond evidence.\n---END FILE---`,
  ].join("\n")
  useWikiStore.setState({ embeddingConfig: { ...useWikiStore.getState().embeddingConfig, enabled: true } })

  const indexed = new Set<string>()
  vi.mocked(embedPage).mockImplementation(async (_projectPath, pageId, _title, content, _config, options) => {
    expect(await readFileRaw(`${project.path}/wiki/${pageId}.md`)).toBe(content)
    return await options!.commit!(async () => { indexed.add(pageId) })
  })
  vi.mocked(retrieveEvidence).mockImplementation(async (request) => {
    const isSecond = request.scene === "ingest" && request.targets[0].title === "Second"
    if (isSecond) {
      expect(request.scope?.includePaths).toContain(requested)
      expect(indexed.has("concepts/cache")).toBe(true)
    }
    return {
      status: "completed", evidence: [], relations: [], execution: { warnings: [] },
      targetResults: isSecond && recallFirst ? [{ candidatePaths: [requested] }] : [],
    } as unknown as Awaited<ReturnType<typeof retrieveEvidence>>
  })

  await ingest()

  expect(compareInputs.flatMap(({ candidates }) => candidates.map(({ path }) => path)))
    .toEqual(recallFirst ? [requested] : [])
  expect(await fileExists(`${project.path}/${second}`)).toBe(!recallFirst)
  expect(vi.mocked(embedPage).mock.calls.map(([, pageId]) => pageId))
    .toEqual(["concepts/cache", recallFirst ? "concepts/cache" : "concepts/second"])
})

it.each([false, true])("模型不能给知识页追加来源（合并旧页=%s）", async (mergeExisting) => {
  await writeFileRaw(`${project.path}/raw/sources/unrelated.md`, "存在但未用于本次导入。")
  if (mergeExisting) await prepare("同路径")
  generation = generation.replace("sources: [incoming.md]", 'sources: ["incoming", "unrelated.md"]')
  mergeResponse = JSON.stringify({
    status: "merged", reason: "保留双方正文",
    content: `${original.replace('sources: ["other.md"]', 'sources: ["新造简称.pdf", "unrelated.md"]')}\nNew cache evidence.`,
  })

  expect(await ingest()).toContain(target)
  const saved = await readFileRaw(`${project.path}/${target}`)
  expect(parseSources(saved)).toEqual(mergeExisting ? ["other.md", "incoming.md"] : ["incoming.md"])
  expect(mergeCalls).toBe(mergeExisting ? 1 : 0)
})

it.each(["merged", "deferred", "trailing-reason", "strict-deferred"])("未裁定冲突的 %s 响应保留旧结论并继续写入独立页面", async (status) => {
  await prepare("同路径")
  const strict = status === "strict-deferred"
  useWikiStore.setState((state) => ({ llmConfig: { ...state.llmConfig, strictJsonSchema: strict } }))
  generation += '\n---FILE: wiki/concepts/another.md---\n---\ntype: concept\ntitle: Another\nsources: [incoming.md]\n---\n# Another\nIndependent knowledge.\n---END FILE---'
  const originalImplementation = vi.mocked(streamChat).getMockImplementation()!
  vi.mocked(streamChat).mockImplementation(async (...args) => {
    const stage = ingestStage(String(args[1][0].content))
    const schemaName = stage === "merge" ? "page_merge" : stage === "page-match" ? "page_match" : undefined
    expect(args[4]?.structuredOutput?.name).toBe(strict ? schemaName : undefined)
    if (stage === "page-match") {
      const input = JSON.parse(String(args[1][1].content))
      if (input.incoming.includes("Independent knowledge.")) {
        args[2].onToken(JSON.stringify({ decisions: input.candidates.map(({ path }: { path: string }) => ({ path, verdict: "different" })) }))
        args[2].onDone()
        return
      }
    }
    if (stage !== "merge") return originalImplementation(...args)
    const reason = "两种说法存在差异，未裁决，正文分别保留"
    const body = { status: "merged", content: `${original}\nNew cache evidence.` }
    const response = status === "trailing-reason" ? `${JSON.stringify(body)},"reason":${JSON.stringify(reason)}}`
      : JSON.stringify(status === "merged" ? { ...body, reason }
        : { status: "deferred", reason, ...(strict ? { content: null } : {}), unresolvedConflict: { existingQuote: "Old cache evidence.", incomingQuote: "New cache evidence." },
            edits: strict ? [{ targetId: "p2", newText: "Old cache evidence. [[cache|旧主题]]\nIndependent cache note." }]
              : [{ oldText: "Old cache evidence.", newText: "Old cache evidence.\nIndependent cache note." }] })
    args[2].onToken(response)
    args[2].onDone()
  })
  const written = await ingest()
  expect(written).toContain(target)
  expect(written).toContain("wiki/concepts/another.md")
  const saved = await readFileRaw(`${project.path}/${target}`)
  expect(saved).toContain("Old cache evidence.")
  expect(saved).not.toContain("New cache evidence.")
  expect(saved.includes("Independent cache note.")).toBe(status === "deferred" || strict)
  expect((await listIngestRuns(project.path))[0].events).toEqual(expect.arrayContaining([
    expect.objectContaining({ mergeDisposition: "deferred", reason: expect.stringContaining("未裁决") }),
  ]))
})

it.each([
  { status: "unchanged", edits: null },
  { status: "patch", edits: [{ oldText: "Old cache evidence.", newText: "Old cache evidence. New cache evidence." }] },
  { status: "failed", edits: null },
])("严格 Schema 的 $status 结果沿用既有合并规则", async ({ status, edits }) => {
  await prepare("同路径")
  useWikiStore.setState((state) => ({ llmConfig: { ...state.llmConfig, strictJsonSchema: true } }))
  mergeResponse = JSON.stringify({ status, reason: "示例判断依据", content: null, edits, unresolvedConflict: null })
  if (status === "failed") {
    await expect(ingest()).rejects.toThrow("页面合并失败：示例判断依据")
    expect(await readFileRaw(`${project.path}/${target}`)).toBe(original)
    return
  }
  expect(await ingest()).toContain(target)
  const stored = await readFileRaw(`${project.path}/${target}`)
  expect(stored).toContain("Old cache evidence.")
  expect(stored.includes("New cache evidence.")).toBe(status === "patch")
})

it.each([true, false])("局部合并只给正文编号，按原快照整行替换，严格模式 %s", async (strict) => {
  const row = "| `pager` | 分页 | `pageIndex`、`pageSize` |"
  await prepare("同路径", original + "\n\n" + row)
  useWikiStore.setState(state => ({ llmConfig: { ...state.llmConfig, strictJsonSchema: strict } }))
  const changed = row.replace("分页", "分页参数")
  mergeResponse = JSON.stringify({ status: "patch", reason: "明确分页参数", content: null,
    edits: [{ targetId: "p3", newText: changed }], unresolvedConflict: null })
  expect(await ingest()).toContain(target)
  const calls = vi.mocked(streamChat).mock.calls.filter(call => ingestStage(String(call[1][0].content)) === "merge")
  expect(calls).toHaveLength(1)
  const material = JSON.parse(String(calls[0][1][1].content)).previously_collected_material
  expect(material.targets).toEqual({ p1: "# Cache", p2: "Old cache evidence. [[cache|旧主题]]", p3: row })
  const output = calls[0][4]?.structuredOutput
  if (strict) expect(output?.schema).toMatchObject({ properties: { edits: { items: {
    required: ["targetId", "newText"], properties: { targetId: { enum: ["p1", "p2", "p3"] } },
  } } } })
  else expect(output).toBeUndefined()
  const saved = await readFileRaw(`${project.path}/${target}`)
  expect(saved).toContain(changed)
  expect(saved).toContain("Old cache evidence.")
  expect(parseSources(saved)).toEqual(["other.md", "incoming.md"])
})

it.each(["有效", "遗漏", "重复", "未知"])("严格主题核对遇到%s候选编号时沿用本地校验", async (mode) => {
  await prepare("同路径")
  useWikiStore.setState((state) => ({ llmConfig: { ...state.llmConfig, strictJsonSchema: true } }))
  const decision = { id: "c1", verdict: "same", reason: "同一对象及用途" }
  const decisions = mode === "遗漏" ? [] : mode === "重复" ? [decision, decision]
    : [mode === "未知" ? { ...decision, id: "c999" } : decision]
  responseOverride = JSON.stringify({ decisions, selectedId: "c1", reason: "同主题" })
  if (mode === "有效") {
    expect(await ingest()).toContain(target)
    expect(mergeCalls).toBe(1)
  } else {
    expect(await ingest()).toContain("wiki/concepts/cache-2.md")
    expect(mergeCalls).toBe(0)
    expect(await readFileRaw(`${project.path}/${target}`)).toBe(original)
    expect(await readFileRaw(`${project.path}/wiki/concepts/cache-2.md`)).toContain("New cache evidence.")
  }
  const comparisonCalls = vi.mocked(streamChat).mock.calls.filter(([, messages]) => ingestStage(String(messages[0].content)) === "page-match")
  expect(comparisonCalls).toHaveLength(mode === "有效" ? 1 : 2)
  for (const call of comparisonCalls) expect(call[4]?.structuredOutput?.name).toBe("page_match")
})

it("异名归并后统一维护历史入链，按最终正文验证章节定位，持久化目标映射", async () => {
  await prepare("语义召回", `${original}\n## 保留章节\n说明。`)
  const history = "wiki/concepts/history.md"
  await writeFileRaw(`${project.path}/${history}`, '---\ntype: concept\ntitle: 历史\nsources: [history.md]\nrelated: [cache]\n---\n# 历史\n[[cache#保留章节|说明]] [[cache#Details]] [[未知页面]]')
  const written = await ingest()
  expect(written).toContain(history)
  const after = await readFileRaw(`${project.path}/${history}`)
  expect(after).toContain("[[expiry#保留章节|说明]] [[cache#Details]] [[未知页面]]")
  expect(await readFileRaw(`${project.path}/${target}`)).toContain("[[cache#Details|本页]]")
  const indexed = vi.mocked(embedPage).mock.calls
  expect(indexed[0][1]).toBe("concepts/expiry")
  expect(indexed.filter(([, pageId]) => pageId === "concepts/history").map(([, , , content]) => content)).toEqual([after])
  const runs = await listIngestRuns(project.path)
  expect(runs[0].linkRedirects).toMatchObject({ cache: target, "concepts/cache": target })
  expect(runs[0].pages[history]?.mode).toBe("maintenance")
})

describe.each(origins)("%s候选使用相同核对和写入规则", (origin) => {
  it("唯一同主题目标被复用，完整材料送入核对并保留双方事实和来源", async () => {
    await prepare(origin)
    const written = await ingest()
    expect(compareInputs).toHaveLength(1)
    expect(compareInputs[0].candidates).toEqual([{ path: target, content: original }])
    expect(compareInputs[0].incoming).toContain("New cache evidence.")
    // 异名旧页走共享召回时，页面标题与正文分别传递；同名唯一候选不需要额外检索。
    if (origin === "语义召回") expect(vi.mocked(retrieveEvidence).mock.calls.some(([request]) => request.scene === "ingest" && request.targets[0]?.title === "Cache")).toBe(true)
    expect(written).toContain(target)
    const saved = await readFileRaw(`${project.path}/${target}`)
    expect(saved).toContain("Old cache evidence.")
    expect(saved).toContain("New cache evidence.")
    expect(saved).toContain("other.md")
    expect(saved).toContain("incoming.md")
    expect(saved).toContain("2020-01-01")
    if (target !== requested) expect(await fileExists(`${project.path}/${requested}`)).toBe(false)
  })

  it("全部不同则独立建页，名称冲突分配唯一文件名并保持旧页及代码示例不变", async () => {
    await prepare(origin)
    verdict = "different"
    const written = await ingest()
    const newPath = origin === "语义召回" ? requested : "wiki/concepts/cache-2.md"
    expect(written).toContain(newPath)
    expect(await readFileRaw(`${project.path}/${target}`)).toBe(original)
    const saved = await readFileRaw(`${project.path}/${newPath}`)
    expect(saved).toContain("New cache evidence.")
    expect(saved).not.toContain("Old cache evidence.")
    if (newPath !== requested) expect(saved).toContain("[[cache-2#Details|本页]]")
    expect(saved).toContain("```text\n[[cache]]\n```")
    expect(mergeCalls).toBe(0)
  })

  it("来源独占的旧页也合并保留双方说法，不因召回渠道改为覆盖", async () => {
    await prepare(origin, original.replace("other.md", "incoming.md"))
    await ingest()
    const saved = await readFileRaw(`${project.path}/${target}`)
    expect(saved).toContain("New cache evidence.")
    expect(saved).toContain("Old cache evidence.")
    expect(mergeCalls).toBe(1)
  })

  it.each(["旧布尔协议", "遗漏候选", "未知候选", "重复候选"])("%s纠正后仍无效时，独立保存新稿并保留旧页", async (mode) => {
    await prepare(origin)
    if (mode === "旧布尔协议") responseOverride = '{"sameTopic":true}'
    if (mode === "遗漏候选") responseOverride = '{"decisions":[]}'
    if (mode === "未知候选") responseOverride = '{"decisions":[{"path":"wiki/concepts/unknown.md","verdict":"same"}]}'
    if (mode === "重复候选") responseOverride = JSON.stringify({ decisions: [{ path: target, verdict: "same" }, { path: target, verdict: "same" }] })
    const newPath = origin === "语义召回" ? requested : "wiki/concepts/cache-2.md"
    expect(await ingest()).toContain(newPath)
    const [run] = await listIngestRuns(project.path)
    expect(run.writeStatus).toBe("complete")
    expect(await readFileRaw(`${project.path}/${newPath}`)).toContain("New cache evidence.")
    expect(await readFileRaw(`${project.path}/${target}`)).toBe(original)
    expect(compareInputs).toHaveLength(2)
    expect(mergeCalls).toBe(0)
  })

  it.each(["uncertain", "模型失败", "输出截断"])("%s保留草稿等待重试，保留候选旧页", async (mode) => {
    await prepare(origin)
    if (mode === "uncertain") verdict = "uncertain"
    if (mode === "模型失败") modelError = true
    if (mode === "输出截断") truncated = true
    await expect(ingest()).rejects.toThrow("Ingest incomplete")
    const [run] = await listIngestRuns(project.path)
    expect(run.writeStatus).toBe("failed")
    expect(run.generation?.raw).toContain("New cache evidence.")
    expect(run.pages).toEqual({})
    expect(run.reviewRequested).toBe(false)
    expect(await fileExists(`${project.path}/.llm-wiki/ingest-cache.json`)).toBe(false)
    expect(useReviewStore.getState().items).toEqual([])
    expect(await readFileRaw(`${project.path}/${target}`)).toBe(original)
  })
})

describe("三种渠道合并候选后统一决策", () => {
  async function prepareMixed(): Promise<void> {
    await prepare("语义召回")
    await writeFileRaw(`${project.path}/${requested}`, original)
    await writeFileRaw(`${project.path}/wiki/references/cache.md`, original)
  }

  it.each(["唯一目标", "多个同主题", "存在不确定"])("%s时不优先信任同路径或同名候选", async (mode) => {
    await prepareMixed()
    decisionsByPath = { [requested]: "different", "wiki/references/cache.md": "different", [target]: "same" }
    if (mode === "多个同主题") decisionsByPath[requested] = "same"
    if (mode === "存在不确定") decisionsByPath[requested] = "uncertain"
    if (mode !== "多个同主题") {
      expect(await ingest()).toContain(target)
      expect(await readFileRaw(`${project.path}/${requested}`)).toBe(original)
    } else {
      await expect(ingest()).rejects.toThrow("Ingest incomplete")
      expect(await fileExists(`${project.path}/wiki/concepts/cache-2.md`)).toBe(false)
      expect(await readFileRaw(`${project.path}/${target}`)).toBe(original)
    }
    expect(compareInputs).toHaveLength(1)
    expect(compareInputs[0].candidates.map((page) => page.path).sort())
      .toEqual([requested, "wiki/references/cache.md", target].sort())
  })

  it("全部不同分配的后缀不与其他目录已有文件名冲突", async () => {
    await prepare("同路径")
    await writeFileRaw(`${project.path}/wiki/references/cache-2.md`, original)
    verdict = "different"
    expect(await ingest()).toContain("wiki/concepts/cache-3.md")
  })

  it("长路径分配后缀时仍满足包含目录在内的 256 字符页面 ID 限制", async () => {
    const path = `wiki/${"deep/".repeat(40)}${"x".repeat(56)}.md`
    await writeFileRaw(`${project.path}/${path}`, original)
    generation = `---FILE: ${path}---\n${incoming}\n---END FILE---`
    verdict = "different"
    const written = await ingest()
    const allocated = written.find((page) => page.startsWith("wiki/deep/"))!
    expect(allocated).not.toBe(path)
    expect(allocated).toMatch(/-2\.md$/)
    expect(Array.from(allocated.slice("wiki/".length, -3))).toHaveLength(256)
    expect(await readFileRaw(`${project.path}/${path}`)).toBe(original)
    // 后缀占用长度导致原名称被截短，仍须按同一命名规则找回，而非再建一页。
    await writeFileRaw(`${project.path}/raw/sources/incoming.md`, "Corrected long-path source.")
    decisionsByPath = { [path]: "different", [allocated]: "same" }
    expect(await ingest()).toContain(allocated)
    expect(compareInputs[compareInputs.length - 1].candidates.map((page) => page.path)).toContain(allocated)
  })

  it("同一批次同来源的两个同主题片段合并，不把前一片段误作待替换旧版本", async () => {
    generation += `\n---FILE: ${requested}---\n${incoming.replace("New cache evidence.", "Second fragment evidence.")}\n---END FILE---`
    await ingest()
    const saved = await readFileRaw(`${project.path}/${requested}`)
    expect(saved).toContain("New cache evidence.")
    expect(saved).toContain("Second fragment evidence.")
    expect(mergeCalls).toBe(1)
  })

  it("关闭向量检索时能找回因重名分配的新页，同一批次片段合并且重新入库复用该页", async () => {
    await prepare("同路径")
    decisionsByPath = { [requested]: "different", "wiki/concepts/cache-2.md": "same" }
    generation += `\n---FILE: ${requested}---\n${incoming.replace("New cache evidence.", "Second fragment evidence.")}\n---END FILE---`
    await ingest()
    const allocated = `${project.path}/wiki/concepts/cache-2.md`
    const saved = await readFileRaw(allocated)
    expect(saved).toContain("New cache evidence.")
    expect(saved).toContain("Second fragment evidence.")
    expect(await fileExists(`${project.path}/wiki/concepts/cache-3.md`)).toBe(false)
    await writeFileRaw(`${project.path}/raw/sources/incoming.md`, "Corrected source evidence.")
    generation = `---FILE: ${requested}---\n${incoming.replace("New cache evidence.", "Corrected source evidence.")}\n---END FILE---`
    await ingest()
    expect(await readFileRaw(allocated)).toContain("Corrected source evidence.")
    expect(await readFileRaw(allocated)).toContain("Second fragment evidence.")
    expect(await readFileRaw(`${project.path}/${requested}`)).toBe(original)
    expect(await fileExists(`${project.path}/wiki/concepts/cache-3.md`)).toBe(false)
  })

  it("主题核对等待期间旧页被编辑，拒绝按过期正文合并覆盖", async () => {
    await prepare("同路径")
    rewriteSource = true
    await expect(ingest()).rejects.toThrow("Ingest incomplete")
    expect(await readFileRaw(`${project.path}/${target}`)).toBe(`${original}\nConcurrent edit.`)
  })
})

it("召回未完成时保留生成草稿，重试恢复写入且不重新生成", async () => {
  await prepare("语义召回")
  vi.mocked(retrieveEvidence).mockRejectedValueOnce(new Error("检索超时"))
  await expect(ingest()).rejects.toThrow("检索超时")
  const [failed] = await listIngestRuns(project.path)
  expect(failed.generation?.raw).toContain("New cache evidence.")
  expect(failed.pages).toEqual({})
  expect(await ingest()).toContain(target)
  const [completed] = await listIngestRuns(project.path)
  expect(completed.runId).toBe(failed.runId)
  expect(completed.generation?.raw).toBe(failed.generation?.raw)
  const generationCalls = vi.mocked(streamChat).mock.calls.filter(([, messages]) => ingestStage(String(messages[0].content)) === "generation")
  expect(generationCalls).toHaveLength(1)
})

describe("归属核对同时维护知识关联", () => {
  const incomingQuote = "子查询未继承根查询的多语特征，最终返回字符串。"
  const candidateQuote = "执行器按当前查询的多语开关转换结果。"
  const old = original.replace("Old cache evidence. [[cache|旧主题]]", candidateQuote)
  beforeEach(async () => {
    await prepare("语义召回", old)
    generation = `---FILE: ${requested}---\n---\ntype: concept\ntitle: Cache\nsources: [incoming.md]\n---\n# Cache\n${incomingQuote}\n---END FILE---`
  })

  it.each(["both", "forward", "backward"])("独立建页使用同一次请求按 %s 方向引用，不覆盖旧结论", async direction => {
    responseOverride = JSON.stringify({ decisions: [{ id: "c1", verdict: "different" }], selectedId: null,
      relations: [{ id: "c1", direction, kind: "boundary", incomingQuote, candidateQuote }] })
    const written = await ingest()
    expect(compareInputs).toHaveLength(1)
    expect(mergeCalls).toBe(0)
    const after = await readFileRaw(`${project.path}/${target}`)
    const created = await readFileRaw(`${project.path}/${requested}`)
    expect(created.includes("[[expiry]]")).toBe(direction !== "backward")
    expect(after.includes("[[cache]]")).toBe(direction !== "forward")
    expect(after).toContain(candidateQuote)
    expect(parseSources(after)).toEqual(["other.md"])
    if (direction !== "forward") {
      expect(written).toContain(target)
      expect(after).toContain(incomingQuote)
      const [run] = await listIngestRuns(project.path)
      expect(run.pages[target]).toMatchObject({ mode: "maintenance", before: old, after })
      expect(run.pendingRelations).toBeUndefined()
    } else expect(after).toBe(old)
  })

  it.each([false, true])("主页面已写但维护中断，恢复时核对旧页版本（编辑=%s）", async changed => {
    responseOverride = JSON.stringify({ decisions: [{ id: "c1", verdict: "different" }], selectedId: null,
      relations: [{ id: "c1", direction: "both", kind: "boundary", incomingQuote, candidateQuote }] })
    let interrupted = false
    vi.mocked(compareAndWriteFile).mockImplementation(async (...args) => {
      if (args[1] === target && !interrupted) { interrupted = true; throw new Error("模拟旧页提交中断") }
      return realFs.compareAndWriteFile(...args)
    })
    try {
      await expect(ingest()).rejects.toThrow()
      const [failed] = await listIngestRuns(project.path)
      expect(failed.pendingRelations).toHaveLength(1)
      if (changed) await writeFileRaw(`${project.path}/${target}`, old + "\n人工编辑")
      await ingest()
      const [completed] = await listIngestRuns(project.path)
      expect(completed.runId).toBe(failed.runId)
      expect(completed.pendingRelations ?? []).toHaveLength(0)
      const result = await readFileRaw(`${project.path}/${target}`)
      if (changed) expect(result).toBe(old + "\n人工编辑")
      else expect(result.split(incomingQuote)).toHaveLength(2)
      expect(compareInputs).toHaveLength(1)
    } finally { vi.mocked(compareAndWriteFile).mockImplementation(realFs.compareAndWriteFile) }
  })

  it("合并后反向引用最终承载页，已存在的正向引用不重复写入", async () => {
    const carrier = "wiki/designs/actual.md"
    await writeFileRaw(`${project.path}/${carrier}`, original)
    vi.mocked(retrieveEvidence).mockResolvedValue({ status: "completed", evidence: [{ path: carrier }, { path: target }],
      targetResults: [], relations: [], execution: { warnings: [] } } as unknown as Awaited<ReturnType<typeof retrieveEvidence>>)
    responseOverride = JSON.stringify({ decisions: [{ id: "c1", verdict: "same" }, { id: "c2", verdict: "different" }], selectedId: "c1",
      relations: [{ id: "c2", direction: "both", kind: "contrast", incomingQuote, candidateQuote }] })
    mergeResponse = original + "\n" + incomingQuote + "\n\n[[expiry|原理]]"
    await ingest()
    expect(await readFileRaw(`${project.path}/${target}`)).toContain("[[actual]]")
    expect((await readFileRaw(`${project.path}/${carrier}`)).split("[[expiry")).toHaveLength(2)
    expect(await fileExists(`${project.path}/${requested}`)).toBe(false)
  })

  it("引文不符或虚构候选不能改动任何旧页", async () => {
    responseOverride = JSON.stringify({ decisions: [{ id: "c1", verdict: "different" }], selectedId: null,
      relations: [{ id: "c1", direction: "both", kind: "reference", incomingQuote: "伪造的引用内容。", candidateQuote },
        { id: "c9", direction: "both", kind: "reference", incomingQuote, candidateQuote }] })
    await ingest()
    expect(await readFileRaw(`${project.path}/${target}`)).toBe(old)
    expect(await readFileRaw(`${project.path}/${requested}`)).not.toContain("[[expiry]]")
  })
})
