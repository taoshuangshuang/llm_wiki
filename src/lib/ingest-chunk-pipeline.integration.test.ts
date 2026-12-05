import { isGenerationPrompt } from "@/test-helpers/ingest-stage"
import { referenceContextFromFiles } from "@/test-helpers/reference-context"
/** 从公开入库／审阅入口验证任务归属、串行顺序和断点；正文与业务记录真实落盘。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"

vi.mock("@/commands/fs", () => realFs)
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string, args) => command === "wiki_reference_context" ? referenceContextFromFiles(args) : command === "retrieval_config" ? { effective: { keyword: true, vector: false, indexPage: true, graph: false } } : undefined) }))
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
vi.mock("./evidence-retrieval", () => ({ retrieveEvidence: vi.fn() }))
vi.mock("./ingest-acceptance", async (original) => ({ ...await original<typeof import("./ingest-acceptance")>(), inspectIngestContent: vi.fn(async () => ({ status: "clear", rounds: [], updatedAt: 0, sourceIdentity: "source.md" })) }))

import { autoIngest, splitSourceIntoSemanticChunks } from "./ingest"
import { streamChat } from "./llm-client"
import { inspectIngestContent } from "./ingest-acceptance"
import { retrieveEvidence, type RetrievalRequest, type RetrievalResult } from "./evidence-retrieval"
import { beginIngestRun, commitIngestPage, contentRevision, listIngestRuns, loadIngestRun, updateIngestRun } from "./ingest-run"
import { createIngestDocument, ensureDocumentRuns, listIngestDocuments } from "./ingest-document"
import { ingestSourceVersion } from "./ingest-write-guard"
import { runIngestReview } from "./ingest-review"
import { useWikiStore } from "@/stores/wiki-store"
import { useReviewStore } from "@/stores/review-store"
import { useActivityStore } from "@/stores/activity-store"

let project: Awaited<ReturnType<typeof createTempProject>>
let generationPages: number[]
let events: string[]
let generationCount: number
const pageText = (id: string) => `---\ntype: concept\ntitle: ${id}\nsources: [source.md]\n---\n# ${id}\n${id} 的独立事实与明确适用条件。`
const config = () => ({ ...useWikiStore.getState().llmConfig, provider: "custom" as const, model: "test", maxContextSize: 128_000 })
function retrieval(request: RetrievalRequest): RetrievalResult {
  return { status: "completed", evidence: [], relations: [], targetResults: request.targets.map((target) => ({ targetId: target.id, status: "no_match", evidenceIds: [] })), execution: { configVersion: "test", queries: [], channelStates: [], warnings: [], budgetReached: [], elapsedMs: 1, usage: { candidates: 0, queries: request.targets.length, contextChars: 0, readChars: 0 } } }
}

beforeEach(async () => {
  vi.clearAllMocks()
  project = await createTempProject("chunk-pipeline")
  await writeFileRaw(`${project.path}/schema.md`, "# Schema")
  useWikiStore.setState({ project: { id: "chunks", name: "chunks", path: project.path }, outputLanguage: "Chinese", embeddingConfig: { ...useWikiStore.getState().embeddingConfig, enabled: false }, multimodalConfig: { ...useWikiStore.getState().multimodalConfig, enabled: false } })
  useReviewStore.setState({ items: [] })
  useActivityStore.setState({ items: [] })
  generationPages = [1]
  generationCount = 0
  events = []
  vi.mocked(retrieveEvidence).mockImplementation(async (request) => { if (request.scene === "review") events.push(`retrieve:${request.targets.length}`); return retrieval(request) })
  vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
    const system = String(messages[0].content)
    const input = JSON.parse(String(messages[1].content))
    if (isGenerationPrompt(system)) {
      const ordinal = ++generationCount
      events.push(`generate:${ordinal}`)
      callbacks.onToken(Array.from({ length: generationPages[ordinal - 1] ?? 1 }, (_, index) => {
        const id = `unit-${ordinal}-${String(index).padStart(2, "0")}`
        return `---FILE: wiki/concepts/${id}.md---\n${pageText(id)}\n---END FILE---`
      }).join("\n"))
    } else if (input.chunk) {
      events.push(`analyze:${input.chunk.index}`)
      callbacks.onToken(`## Chunk Analysis\n子块 ${input.chunk.index} 的完整分析。\n## Updated Global Digest\n累计摘要 ${input.chunk.index}。`)
    } else if (input.materials) {
      events.push("review")
      callbacks.onToken('{"issues":[]}')
    } else if (system.startsWith("核对新知识页和候选页")) {
      const decisions = Object.keys(input.candidateIds).map((id) => ({ id, verdict: "different" }))
      callbacks.onToken(JSON.stringify({ decisions, selectedId: null }))
    } else callbacks.onToken("来源的完整分析。")
    callbacks.onDone()
  })
})
afterEach(async () => { vi.restoreAllMocks(); await project.cleanup() })

async function preparedPages(count: number) {
  const run = await beginIngestRun(project.path, "chunks", "raw/sources/source.md", "source.md", "主体事实。")
  // 反序写入用于验证批次成员只依赖固定路径顺序。
  for (let index = count - 1; index >= 0; index--) {
    const id = `page-${String(index).padStart(2, "0")}`
    await commitIngestPage(project.path, run.runId, `wiki/concepts/${id}.md`, null, pageText(id), id, "create")
  }
  await updateIngestRun(project.path, run.runId, (state) => { state.writeStatus = "complete" })
  return run
}

describe("长文子块与十页审阅流水线", () => {
  it("另一来源生成草稿时手动审阅可继续，两份草稿仍逐一生成", async () => {
    const manual = await preparedPages(1)
    const source = `${project.path}/raw/sources/source.md`
    const other = `${project.path}/raw/sources/other.md`
    await writeFileRaw(source, "另一个来源事实。")
    await writeFileRaw(other, "附加来源事实。")
    const normal = vi.mocked(streamChat).getMockImplementation()!
    let release!: () => void
    let started!: () => void
    const entered = new Promise<void>((resolve) => { started = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    let drafts = 0
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages] = args
      if (isGenerationPrompt(String(messages[0].content)) && ++drafts === 1) { started(); await gate }
      await normal(...args)
    })
    const writing = autoIngest(project.path, source, config())
    await entered
    const otherWriting = autoIngest(project.path, other, config())
    try {
      await runIngestReview(project.path, manual.runId, config())
      expect((await loadIngestRun(project.path, manual.runId)).reviewStatus).toBe("complete")
      expect(drafts).toBe(1)
    } finally {
      release()
      await Promise.all([writing, otherWriting])
    }
    expect(drafts).toBe(2)
  })

  it("相同主体的两个子块身份互不合并，父计划落盘后中断仍使用预留运行身份", async () => {
    const chunks = [1, 2].map((index) => ({ id: `chunk-${index}`, index, total: 2, main: "完全相同的原文。", headingPath: "章节", overlapBefore: "" }))
    const document = await createIngestDocument(project.path, "chunks", "raw/sources/source.md", "source.md", "完全相同的原文。\n\n完全相同的原文。", "raw-version", chunks)
    const initial = await ensureDocumentRuns(project.path, document)
    expect(initial.map((run) => run.sourceRevision)).toEqual([initial[0].sourceRevision, initial[0].sourceRevision])
    expect(initial[0].runId).not.toBe(initial[1].runId)
    // 模拟第二个子块尚未创建 manifest 就中断；恢复必须使用父计划已有的身份。
    await realFs.deleteFile(`${project.path}/.llm-wiki/ingest-runs/${initial[1].runId}/manifest.json`)
    const recovered = await ensureDocumentRuns(project.path, document)
    expect(recovered.map((run) => run.runId)).toEqual(initial.map((run) => run.runId))
    expect(await listIngestRuns(project.path)).toHaveLength(2)
  })

  it("后块更新共享页保留前块写后快照，并把前块报告标为历史", async () => {
    const document = await createIngestDocument(project.path, "chunks", "raw/sources/source.md", "source.md", "事实甲。\n\n事实乙。", "version", [
      { id: "chunk-1", index: 1, total: 2, main: "事实甲。", headingPath: "甲", overlapBefore: "" },
      { id: "chunk-2", index: 2, total: 2, main: "事实乙。", headingPath: "乙", overlapBefore: "事实甲。" },
    ])
    const [first, second] = await ensureDocumentRuns(project.path, document)
    const path = "wiki/concepts/shared.md"
    const original = pageText("共享页")
    await commitIngestPage(project.path, first.runId, path, null, original, "first", "create")
    await updateIngestRun(project.path, first.runId, (run) => { run.writeStatus = "complete" })
    await runIngestReview(project.path, first.runId, config())
    await commitIngestPage(project.path, second.runId, path, original, `${original}\n事实乙。`, "second", "merge")
    const before = await loadIngestRun(project.path, first.runId)
    const after = await loadIngestRun(project.path, second.runId)
    expect(before.pages[path].after).toBe(original)
    expect(before.review?.historical).toBe(true)
    expect(after.pages[path].before).toBe(original)
    expect(await readFileRaw(`${project.path}/${path}`)).toBe(`${original}\n事实乙。`)
  })

  it("续跑后续子块时，用前序子块的重定向修复正文与 related", async () => {
    const source = "事实甲。\n\n事实乙。"
    const sourcePath = "raw/sources/source.md"
    await writeFileRaw(`${project.path}/${sourcePath}`, source)
    const revision = await ingestSourceVersion(`${project.path}/${sourcePath}`)
    const document = await createIngestDocument(project.path, "chunks", sourcePath, "source.md", source, revision, [
      { id: "chunk-1", index: 1, total: 2, main: "事实甲。", headingPath: "甲", overlapBefore: "" },
      { id: "chunk-2", index: 2, total: 2, main: "事实乙。", headingPath: "乙", overlapBefore: "事实甲。" },
    ])
    const [first, second] = await ensureDocumentRuns(project.path, document)
    const target = "wiki/concepts/承载页.md"
    const resultPath = "wiki/concepts/排查页.md"
    await commitIngestPage(project.path, first.runId, target, null, pageText("承载页"), "first", "create", {
      redirects: { "旧稿标题": target, "concepts/旧稿标题": target, "已删除草稿": "wiki/concepts/已删除页.md" },
    })
    await updateIngestRun(project.path, first.runId, (run) => { run.writeStatus = "complete" })
    const normal = vi.mocked(streamChat).getMockImplementation()!
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!isGenerationPrompt(String(messages[0].content))) return normal(...args)
      const page = pageText("排查页").replace("sources: [source.md]", 'sources: [source.md]\nrelated: ["旧稿标题"]')
      callbacks.onToken(`---FILE: ${resultPath}---\n${page}\n详见 [[旧稿标题|占位机制]]。\n---END FILE---`)
      callbacks.onDone()
    })

    await autoIngest(project.path, `${project.path}/${sourcePath}`, config())

    const saved = await loadIngestRun(project.path, second.runId)
    expect(saved.writeStatus).toBe("complete")
    const written = await readFileRaw(`${project.path}/${resultPath}`)
    expect(written).toContain("[[承载页|占位机制]]")
    expect(written).toContain('related: ["承载页"]')
    expect(written).not.toContain("旧稿标题")
  })

  it("普通分析与块内分析先后截断时，仅内部细分，逻辑子块任务数保持固定", async () => {
    const source = `${project.path}/raw/sources/source.md`
    await writeFileRaw(source, "一条完整事实。".repeat(1500))
    const normal = vi.mocked(streamChat).getMockImplementation()!
    let ordinaryTruncated = false
    let childTruncated = false
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      const input = JSON.parse(String(messages[1].content))
      if (!ordinaryTruncated && input.source && !input.analysis) {
        ordinaryTruncated = true
        callbacks.onToken("不可用于生成的截断分析")
        callbacks.onDone({ truncated: true, finishReason: "length" })
      } else if (input.chunk && !childTruncated) {
        childTruncated = true
        callbacks.onToken("块内截断也不能用于生成")
        callbacks.onDone({ truncated: true, finishReason: "length" })
      } else await normal(...args)
    })
    await autoIngest(project.path, source, config())
    const [document] = await listIngestDocuments(project.path)
    const runs = await listIngestRuns(project.path)
    expect(document.chunks).toHaveLength(2)
    expect(runs).toHaveLength(2)
    expect(generationCount).toBe(2)
    for (const run of runs) expect(run.generation?.analysis).not.toContain("截断")
  })

  it("普通来源生成 17 页时仍是一个子块任务，按 10＋7 检索，每批各有 60 秒", async () => {
    generationPages = [17]
    const source = `${project.path}/raw/sources/source.md`
    await writeFileRaw(source, "普通来源事实。")
    await autoIngest(project.path, source, config())
    const documents = await listIngestDocuments(project.path)
    const runs = await listIngestRuns(project.path)
    expect(documents).toHaveLength(1)
    expect(documents[0].chunks).toHaveLength(1)
    expect(runs).toHaveLength(1)
    expect(runs[0].review?.batches?.map((batch) => batch.pageRefs.length)).toEqual([10, 7])
    expect(runs[0].reviewStatus).toBe("complete")
    const requests = vi.mocked(retrieveEvidence).mock.calls.map(([request]) => request).filter((request) => request.scene === "review")
    expect(requests.map((request) => request.targets.length)).toEqual([10, 7])
    expect(requests.every((request) => request.budget?.timeLimitMs === 60_000 && request.budget.candidateLimit === 500)).toBe(true)
  })

  it.each([false, true])("下一块可提前生成，第一块审阅成功或失败落盘后才匹配写入（失败=%s）", async (failReview) => {
    generationPages = [23, 12]
    const source = `${project.path}/raw/sources/source.md`
    await writeFileRaw(source, `${"甲块独立事实。".repeat(1850)}\n\n${"乙块独立事实。".repeat(1850)}`)
    const normal = vi.mocked(streamChat).getMockImplementation()!
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let firstReviewStarted = false
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      const input = JSON.parse(String(messages[1].content))
      if (input.materials?.some((entry: { path: string }) => entry.path.includes("/unit-1-"))) {
        firstReviewStarted = true
        await gate
        if (failReview) { callbacks.onError(new Error("redbook review failure")); return }
      }
      await normal(...args)
    })
    let beforeSecondWrite: Awaited<ReturnType<typeof listIngestRuns>>[number] | undefined
    const importing = autoIngest(project.path, source, config(), undefined, undefined, undefined, {
      runCommit: async (operation) => {
        if (!beforeSecondWrite && firstReviewStarted) {
          const runs = await listIngestRuns(project.path)
          if (runs.some((run) => run.chunk?.index === 2 && run.writeStatus === "running")) {
            beforeSecondWrite = runs.find((run) => run.chunk?.index === 1)
          }
        }
        return operation()
      },
    })
    try {
      await vi.waitFor(async () => {
        const runs = await listIngestRuns(project.path)
        expect(runs.find((run) => run.chunk?.index === 1)?.reviewStatus).toBe("running")
        expect(runs.find((run) => run.chunk?.index === 2)).toMatchObject({ generationStatus: "complete", writeStatus: "pending", pages: {} })
      })
    } finally {
      release()
      await importing
    }
    const [document] = await listIngestDocuments(project.path)
    const runs = await listIngestRuns(project.path)
    expect(document.chunks).toHaveLength(2)
    expect(runs).toHaveLength(2)
    const ordered = [...runs].sort((a, b) => a.chunk!.index - b.chunk!.index)
    expect(ordered.map((run) => run.review?.batches?.map((batch) => batch.pageRefs.length))).toEqual([[10, 10, 3], [10, 2]])
    expect(new Set(runs.map((run) => run.runId)).size).toBe(2)
    expect(runs.every((run) => run.documentRunId === document.documentRunId)).toBe(true)
    expect(ordered[1].reviewStatus).toBe("complete")
    expect(beforeSecondWrite?.reviewStatus).toBe(failReview ? "incomplete" : "complete")
    expect(beforeSecondWrite?.reviewRequested).toBe(false)
    if (failReview) expect(beforeSecondWrite?.reviewError).toContain("redbook review failure")
    expect(events.indexOf("generate:1")).toBeLessThan(events.indexOf("analyze:2"))
    const generationInputs = vi.mocked(streamChat).mock.calls.filter(([, messages]) => isGenerationPrompt(String(messages[0].content))).map(([, messages]) => JSON.parse(JSON.parse(String(messages[1].content)).source))
    expect(generationInputs.map((input) => input.chunk_index)).toEqual([1, 2])
    expect(generationInputs[1].auxiliary_context.global_digest).toContain("累计摘要 1")
    expect(await readFileRaw(`${project.path}/.llm-wiki/ingest-runs/${document.chunks[1].runId}/source.json`)).not.toContain("overlapBefore")
  })

  it("生成截断后二分，恢复只重试失败片段，归并后再写入一次", async () => {
    const path = `${project.path}/raw/sources/source.md`
    const left = `## 甲节\n${"甲块事实。".repeat(600)}\n\n> ### 2.甲补充\n${"甲补充事实。".repeat(500)}\n\n`
    const right = `## 乙节\n${"乙块事实。".repeat(1_000)}`
    const content = left + right
    await writeFileRaw(path, content)
    const normal = vi.mocked(streamChat).getMockImplementation()!
    const parts: Array<{ id: string; main: string }> = []
    const sharedPath = "wiki/concepts/shared.md"
    const page = (id: string, text = pageText(id)) => `---FILE: wiki/concepts/${id}.md---\n${text}\n---END FILE---`
    let failed = false
    let merges = 0
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      const input = JSON.parse(String(messages[1].content))
      if (input.previously_collected_material) {
        merges++
        expect(Object.keys((await listIngestRuns(project.path))[0].pages)).toEqual([])
        expect(input.previously_collected_material.content).toContain("左段独立证据")
        expect(input.additional_material.content).toContain("右段独立证据")
        callbacks.onToken(JSON.stringify({ status: "merged", reason: "保留两段证据", content: `${pageText("shared")}\n左段独立证据。\n右段独立证据。` }))
      } else if (!isGenerationPrompt(String(messages[0].content))) {
        if (!input.analysis && typeof input.source === "string") {
          callbacks.onToken(`本段分析：${input.source.trim().split("\n")[0]}`)
        } else return normal(...args)
      } else if (!input.generation_part) {
        callbacks.onToken(page("first-round"))
        callbacks.onDone({ truncated: true, finishReason: "length" })
        return
      } else {
        const { main } = JSON.parse(input.source)
        parts.push({ id: input.generation_part, main })
        expect(input.analysis).toBe(`本段分析：${main.trim().split("\n")[0]}`)
        expect(input.known_paths).not.toContain("wiki/concepts/first-round.md")
        switch (input.generation_part) {
          case "1":
            callbacks.onToken(page("cut-off-parent"))
            callbacks.onDone({ truncated: true, finishReason: "length" })
            return
          case "1.1":
            callbacks.onToken(page("shared", `${pageText("shared")}\n左段独立证据。`))
            break
          case "1.2":
            callbacks.onToken("---RESUME COMPLETE---")
            break
          case "2":
            expect(input.known_paths).toContain(sharedPath)
            if (!failed) {
              failed = true
              callbacks.onError(new Error("Temporary gateway error"))
              return
            }
            callbacks.onToken(page("shared", `${pageText("shared")}\n右段独立证据。`))
            break
          default:
            throw new Error("意外的恢复片段")
        }
      }
      callbacks.onDone()
    })

    await expect(autoIngest(project.path, path, config())).rejects.toThrow("Temporary gateway error")
    const [partial] = await listIngestRuns(project.path)
    expect(partial.generation?.recovery?.pending.map(({ id }) => id)).toEqual(["2"])
    expect(partial.generation?.raw).toContain(sharedPath)
    expect(partial.generation?.raw).not.toMatch(/first-round|cut-off-parent/)
    expect(Object.keys(partial.pages)).toEqual([])
    await expect(readFileRaw(`${project.path}/${sharedPath}`)).rejects.toThrow()

    vi.mocked(inspectIngestContent).mockImplementationOnce(async ({ sourceContent, pageSnapshot }) => {
      expect(sourceContent).toBe(content)
      expect(Object.keys((await listIngestRuns(project.path))[0].pages)).toEqual([])
      expect(Object.keys(pageSnapshot?.pages ?? {})).toEqual([sharedPath])
      expect(pageSnapshot?.pages[sharedPath]).toContain("右段独立证据")
      return {
        sourceIdentity: "source.md", status: "pending-review", updatedAt: 0,
        rounds: [{ summaries: [], issues: [{
          kind: "coverage", description: "遗漏了独立限制条件", sourceEvidence: "甲块事实。",
          pageEvidence: "", pages: [sharedPath],
        }] }],
      }
    })
    await expect(autoIngest(project.path, path, config())).rejects.toThrow("恢复草稿覆盖核对发现问题")
    const [withDrafts] = await listIngestRuns(project.path)
    expect(withDrafts.generation?.recovery?.pending).toEqual([])
    expect(withDrafts.generation?.raw).toContain("左段独立证据")
    expect(Object.keys(withDrafts.pages)).toEqual([])
    await expect(readFileRaw(`${project.path}/${sharedPath}`)).rejects.toThrow()

    await autoIngest(project.path, path, config())
    const [completed] = await listIngestRuns(project.path)
    expect(completed.runId).toBe(partial.runId)
    expect(completed.writeStatus).toBe("complete")
    expect(completed.generation?.recovery).toBeUndefined()
    expect(parts.map(({ id }) => id)).toEqual(["1", "1.1", "1.2", "2", "2"])
    expect(parts[0].main + parts[3].main).toBe(content)
    expect(parts[1].main + parts[2].main).toBe(parts[0].main)
    expect(parts[2].main).toMatch(/^> ### 2\.甲补充/)
    expect(merges).toBe(1)
    expect(Object.keys(completed.pages)).toEqual([sharedPath])
    expect(Object.values(completed.completedUnits)).toEqual([sharedPath])
    const written = await readFileRaw(`${project.path}/${sharedPath}`)
    expect(written).toContain("左段独立证据")
    expect(written).toContain("右段独立证据")
  })

  it.each(["same", "different", "uncertain"] as const)("恢复草稿同名时按根因核对（%s）", async (verdict) => {
    const path = `${project.path}/raw/sources/source.md`
    const target = "wiki/cases/根因排查.md"
    await writeFileRaw(path, `## 甲工单\n${"甲工单证据。".repeat(800)}\n\n## 乙工单\n${"乙工单证据。".repeat(800)}`)
    const normal = vi.mocked(streamChat).getMockImplementation()!
    const base = pageText("根因排查").replace("type: concept", "type: case")
    const first = `${base}\nTX-101 保存异常，已确认根因是字段映射缺失，处理办法是重新发布。`
    const secondFact = verdict === "same" ? "字段映射缺失" : verdict === "different" ? "数据库连接池耗尽" : "尚待确认"
    const second = `${base}\nTX-102 查询超时，根因${secondFact}，现场通过临时配置缓解。`
    let rootChecks = 0
    let merges = 0
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      const system = String(messages[0].content)
      const input = JSON.parse(String(messages[1].content))
      if (isGenerationPrompt(system)) {
        if (!input.generation_part) {
          callbacks.onDone({ truncated: true, finishReason: "length" })
          return
        }
        const body = input.generation_part === "1" ? first : second
        callbacks.onToken(`---FILE: ${target}---\n${body}\n---END FILE---`)
      } else if (input.candidateIds) {
        rootChecks++
        expect(system).toContain("确认同根因判 same")
        expect(input.incoming).toContain("TX-102")
        expect(input.candidates[0].content).toContain("TX-101")
        const id = Object.keys(input.candidateIds)[0]
        callbacks.onToken(JSON.stringify({ decisions: [{ id, verdict, reason: secondFact }], selectedId: verdict === "same" ? id : null }))
      } else if (input.previously_collected_material) {
        merges++
        callbacks.onToken(JSON.stringify({
          status: "merged", reason: "共同根因一致",
          content: `${first}\nTX-102 查询超时，现场通过临时配置缓解。`,
        }))
      } else return normal(...args)
      callbacks.onDone()
    })

    if (verdict === "uncertain") {
      await expect(autoIngest(project.path, path, config())).rejects.toThrow("无法合理确定承载页")
    } else await autoIngest(project.path, path, config())

    const [run] = await listIngestRuns(project.path)
    expect(rootChecks).toBeGreaterThanOrEqual(1)
    expect(merges).toBe(verdict === "same" ? 1 : 0)
    expect(Object.keys(run.pages)).toHaveLength(verdict === "same" ? 1 : verdict === "different" ? 2 : 0)
    if (verdict === "same") {
      const written = Object.values(run.pages)[0].after
      expect(written).toContain("TX-101")
      expect(written).toContain("TX-102")
    }
  })

  it("旧版分段断点续跑时保留既有草稿和片段进度", async () => {
    const path = `${project.path}/raw/sources/source.md`
    const content = `## 甲节\n${"甲事实。".repeat(1_200)}\n\n## 乙节\n${"乙事实。".repeat(1_200)}`
    await writeFileRaw(path, content)
    const normal = vi.mocked(streamChat).getMockImplementation()!
    const oldPath = "wiki/concepts/legacy.md"
    const page = (path: string, title: string) => `---FILE: ${path}---\n${pageText(title)}\n---END FILE---`
    const attempted: Array<number | undefined> = []
    let recoveringLegacy = false
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!isGenerationPrompt(String(messages[0].content))) return normal(...args)
      const input = JSON.parse(String(messages[1].content))
      if (recoveringLegacy) {
        attempted.push(input.generation_part)
        expect(input.known_paths).toContain(oldPath)
        callbacks.onToken(page("wiki/concepts/resumed.md", "resumed"))
        callbacks.onDone()
      } else if (input.generation_part) {
        callbacks.onError(new Error("暂停以模拟旧断点"))
      } else {
        callbacks.onDone({ truncated: true, finishReason: "length" })
      }
    })
    await expect(autoIngest(project.path, path, config())).rejects.toThrow("暂停以模拟旧断点")
    const [partial] = await listIngestRuns(project.path)
    await updateIngestRun(project.path, partial.runId, (run) => {
      if (!run.generation) throw new Error("缺少生成记录")
      run.generation.raw = page(oldPath, "legacy")
      run.generation.recoveryNext = 1
      delete run.generation.recovery
    })
    recoveringLegacy = true
    const written = await autoIngest(project.path, path, config())
    expect(attempted).toEqual([2])
    expect(written).toEqual(expect.arrayContaining([oldPath, "wiki/concepts/resumed.md"]))
  })

  it("无法分段的来源达到生成上限时仅保留诊断", async () => {
    const path = `${project.path}/raw/sources/source.md`
    const target = "wiki/concepts/first-round.md"
    await writeFileRaw(path, "一个不可继续拆分的来源条目。")
    const normal = vi.mocked(streamChat).getMockImplementation()!
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!isGenerationPrompt(String(messages[0].content))) return normal(...args)
      callbacks.onToken(`---FILE: ${target}---\n${pageText("first-round")}\n---END FILE---`)
      callbacks.onDone({ truncated: true, finishReason: "length" })
    })

    await expect(autoIngest(project.path, path, config())).rejects.toThrow("来源无法继续细分")
    const [run] = await listIngestRuns(project.path)
    expect(run.writeStatus).toBe("failed")
    expect(run.pages).toEqual({})
    await expect(readFileRaw(`${project.path}/${target}`)).rejects.toThrow()
  })

  it("第一批有 2 页成功、8 页未执行时仍处理第二批；续跑保留批次身份和成功目标", async () => {
    const run = await preparedPages(17)
    const requests: string[][] = []
    let first = true
    vi.mocked(retrieveEvidence).mockImplementation(async (request) => {
      requests.push(request.targets.map((target) => target.id))
      const result = retrieval(request)
      if (first) {
        first = false
        result.status = "partial"
        result.targetResults = request.targets.map((target, index) => ({ targetId: target.id, status: index < 2 ? "no_match" : "not_run", evidenceIds: [] }))
        result.execution.budgetReached = ["timeLimit"]
      }
      return result
    })
    await runIngestReview(project.path, run.runId, config())
    const firstAttempt = await loadIngestRun(project.path, run.runId)
    expect(firstAttempt.review?.batches?.map((batch) => batch.status)).toEqual(["incomplete", "complete"])
    expect(firstAttempt.reviewStatus).toBe("incomplete")
    expect(requests.map((ids) => ids.length)).toEqual([10, 7])
    const batchIds = firstAttempt.review?.batches?.map((batch) => batch.batchId)
    await runIngestReview(project.path, run.runId, config())
    const resumed = await loadIngestRun(project.path, run.runId)
    expect(resumed.reviewStatus).toBe("complete")
    expect(resumed.review?.batches?.map((batch) => batch.batchId)).toEqual(batchIds)
    expect(requests.map((ids) => ids.length)).toEqual([10, 7, 8])
    expect(requests[2]).not.toContain("page-0")
    expect(requests[2]).not.toContain("page-1")
  })

  it("语料新增后废弃旧无命中断点，重新核对全部批次", async () => {
    const run = await preparedPages(23)
    await runIngestReview(project.path, run.runId, config())
    const first = await loadIngestRun(project.path, run.runId)
    expect(first.review?.batches?.map((batch) => batch.pageRefs.length)).toEqual([10, 10, 3])
    vi.mocked(retrieveEvidence).mockClear()
    await writeFileRaw(`${project.path}/wiki/concepts/added.md`, pageText("新增相关页"))
    await runIngestReview(project.path, run.runId, config())
    expect(vi.mocked(retrieveEvidence).mock.calls.map(([request]) => request.targets.length)).toEqual([10, 10, 3])
  })

  it("检索命中的本轮跨批重复进入统一知识检查，自动整理失败保留账本", async () => {
    const run = await preparedPages(23)
    const duplicate = "共同核心事实：请求必须携带租户身份，缓存按租户隔离。"
    for (const id of ["page-00", "page-22"]) {
      const path = `wiki/concepts/${id}.md`
      await commitIngestPage(project.path, run.runId, path, pageText(id), pageText(id).replace(`${id} 的独立事实与明确适用条件。`, duplicate), `${id}-updated`, "merge")
    }
    vi.mocked(retrieveEvidence).mockImplementation(async (request) => {
      const result = retrieval(request)
      const path = "wiki/concepts/page-22.md"
      const text = await readFileRaw(`${project.path}/${path}`)
      result.evidence = [{ id: "retrieved-page-22", targetIds: request.targets.map((target) => target.id), path, title: "另一批页面", revision: await contentRevision(text), text, range: { startLine: 1, endLine: text.split("\n").length }, headingPath: [], ranks: {}, retrievalSources: [], relationIds: [] }]
      return result
    })
    const normal = vi.mocked(streamChat).getMockImplementation()!
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      const input = JSON.parse(String(messages[1].content))
      const first = input.materials?.find((entry: { path: string; id: string }) => entry.id.startsWith("after-") && entry.path.endsWith("page-00.md"))
      const last = input.materials?.find((entry: { path: string; id: string }) => entry.id === "retrieved-page-22" && entry.path.endsWith("page-22.md"))
      if (String(messages[0].content).includes("本次检查仅允许 type=contradiction|duplicate") && first && last) {
        callbacks.onToken(JSON.stringify({ issues: [{ type: "duplicate", title: "跨批重复", description: "两页核心事实相同", evidence: [{ id: first.id, quote: duplicate }, { id: last.id, quote: duplicate }] }] }))
        callbacks.onDone()
      } else await normal(...args)
    })
    await runIngestReview(project.path, run.runId, config())
    const report = await loadIngestRun(project.path, run.runId)
    expect(report.reviewStatus).toBe("complete")
    expect(useReviewStore.getState().items).toEqual([])
    expect(report.review?.stepItems.knowledge).toEqual([expect.objectContaining({ affectedPages: ["wiki/concepts/page-22.md", "wiki/concepts/page-00.md"].sort(), title: "跨批重复" })])
    expect(new Set(report.review?.issueIds).size).toBe(report.review?.issueIds.length)
    expect(report.review?.commonChecks).toBeUndefined()
    expect(report.repairAttempts).toMatchObject([{ stage: "knowledge", status: "failed" }])
  })

  it("重复原文段落按前向范围映射，UTF-16 偏移能还原每个实际主体", () => {
    const paragraph = "相同段落😀。".repeat(400)
    const source = `${paragraph}\r\n\r\n${paragraph}\r\n\r\n${paragraph}`
    const normalized = source.replace(/\r\n/g, "\n")
    const chunks = splitSourceIntoSemanticChunks(source, 3000, 100)
    expect(chunks.length).toBeGreaterThan(1)
    let previousEnd = 0
    for (const chunk of chunks) {
      expect(chunk.sourceRanges?.map((range) => normalized.slice(range.start, range.end)).join("\n\n")).toBe(chunk.main)
      for (const range of chunk.sourceRanges ?? []) { expect(range.start).toBeGreaterThanOrEqual(previousEnd); previousEnd = range.end }
    }
  })
})
