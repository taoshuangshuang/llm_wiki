import { referenceContextFromFiles } from "@/test-helpers/reference-context"
/** 用真实运行记录验证调度生命周期；网络故意忽略取消，模拟晚到响应。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, realFs, writeFileRaw } from "@/test-helpers/fs-temp"

vi.mock("@/commands/fs", () => realFs)
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string, args) => command === "wiki_reference_context" ? referenceContextFromFiles(args) : command === "retrieval_config" ? { effective: { keyword: true, vector: true, indexPage: true, graph: false } } : undefined) }))
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
vi.mock("./evidence-retrieval", () => ({ retrieveEvidence: vi.fn() }))
const modelSettings = vi.hoisted(() => ({ strictJsonSchema: false }))
vi.mock("./llm-task-routing", () => ({ getTaskLlmConfig: () => ({ provider: "custom", model: "test", apiKey: "", maxContextSize: 128000, ...modelSettings }) }))

import { streamChat } from "./llm-client"
import { retrieveEvidence } from "./evidence-retrieval"
import { beginIngestRun, commitIngestPage, contentRevision, listIngestRuns, loadIngestRun, updateIngestRun } from "./ingest-run"
import { cancelIngestReview, pauseIngestReviewQueue, restoreIngestReviewQueue, retryConflictReview, retryIngestReview, wakeIngestReviewQueue } from "./ingest-review-queue"
import { useWikiStore } from "@/stores/wiki-store"
import { useReviewStore } from "@/stores/review-store"
import { loadReviewItems, saveReviewItems } from "./persist"
import { reviewIdFor, type ReviewItem } from "@/stores/review-store"
import { ignoreAndArchiveIngestReview } from "./ingest-review-archive"
import { withIngestPipeline } from "./ingest-pipeline"
import { queueChangedConflicts, reconcilePublishedConflicts, reusePublishedConflicts, sameConflict } from "./conflict-recheck"

let project: Awaited<ReturnType<typeof createTempProject>>
let release: (() => void) | undefined
beforeEach(async () => {
  vi.clearAllMocks()
  modelSettings.strictJsonSchema = false
  project = await createTempProject("review-queue")
  await writeFileRaw(`${project.path}/schema.md`, "# 页面规则")
  useWikiStore.setState({ project: { id: "test", name: "test", path: project.path } })
  useReviewStore.setState({ items: [] })
  vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => { callbacks.onToken('{"summary":"核对完成","issues":[]}'); callbacks.onDone() })
  vi.mocked(retrieveEvidence).mockResolvedValue({ status: "completed", evidence: [], relations: [], targetResults: [], execution: { configVersion: "test", queries: [], channelStates: [], warnings: [], budgetReached: [], elapsedMs: 0, usage: { candidates: 0, queries: 1, contextChars: 0, readChars: 0 } } })
})
afterEach(async () => { release?.(); release = undefined; await pauseIngestReviewQueue(); await project.cleanup() })

async function prepared(name: string) {
  const run = await beginIngestRun(project.path, "test", `raw/sources/${name}.md`, `${name}.md`, "事实。")
  await commitIngestPage(project.path, run.runId, `wiki/concepts/${name}.md`, null, `---\ntype: concept\ntitle: ${name}\nsources: [${name}.md]\n---\n# ${name}\n事实。`, name, "create")
  await updateIngestRun(project.path, run.runId, (state) => { state.writeStatus = "complete" })
  return run
}

/** 等待磁盘可观察状态，不依赖实现中的定时器或私有队列字段。 */
async function eventually(check: () => Promise<boolean>) {
  await vi.waitFor(async () => expect(await check(), JSON.stringify((await listIngestRuns(project.path)).map(({ sourceIdentity, reviewStatus, review, error }) => ({ sourceIdentity, reviewStatus, steps: review?.steps, error })))).toBe(true), { interval: 10, timeout: 4000 })
}

function holdFirstRequest() {
  vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
    await new Promise<void>((resolve) => { release = resolve })
    callbacks.onToken('{"summary":"核对完成","issues":[]}'); callbacks.onDone()
  })
}

describe("后台审阅调度恢复", () => {
  it("关联知识页变化后重试会重新检索，不沿用失效的已完成检查", async () => {
    // 首次审阅消费关联页的旧版本，随后关联页被其他导入任务更新。
    const run = await prepared("stale-evidence")
    const target = "wiki/concepts/related.md"
    await writeFileRaw(`${project.path}/${target}`, "旧知识。")
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadIngestRun(project.path, run.runId)).reviewStatus === "complete")
    await pauseIngestReviewQueue()
    const retrieval = await vi.mocked(retrieveEvidence).mock.results[0].value
    await updateIngestRun(project.path, run.runId, (state) => {
      state.review!.retrieval = { ...retrieval, evidence: [{ path: target, revision: "old", text: "旧知识。", startLine: 1, endLine: 1 }] } as NonNullable<typeof state.review>["retrieval"]
      state.reviewStatus = "partial"
    })
    await writeFileRaw(`${project.path}/${target}`, "新知识。")
    const calls = vi.mocked(retrieveEvidence).mock.calls.length
    await retryIngestReview(project.path, run.runId)
    expect((await loadIngestRun(project.path, run.runId)).reviewRetry?.paths).toEqual([])
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadIngestRun(project.path, run.runId)).reviewStatus === "complete")
    expect(vi.mocked(retrieveEvidence).mock.calls.length).toBeGreaterThan(calls)
  })

  it("重审排队后共享页又被更新，取得执行位后使用新版并保留旧报告", async () => {
    const first = await prepared("shared")
    const page = "wiki/concepts/shared.md"
    await updateIngestRun(project.path, first.runId, (state) => { state.reviewRequested = true })
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadIngestRun(project.path, first.runId)).reviewStatus === "complete")
    const old = (await loadIngestRun(project.path, first.runId)).pages[page].after
    const next = `${old}\n后续子块写入的新版正文。`
    const second = await beginIngestRun(project.path, "test", "raw/sources/second.md", "second.md", "后续来源。")
    await updateIngestRun(project.path, first.runId, (state) => {
      state.reviewStatus = "incomplete"
      state.reviewError = "首次审阅失败"
    })
    await withIngestPipeline(async () => {
      await retryIngestReview(project.path, first.runId)
      expect((await loadIngestRun(project.path, first.runId)).review?.currentPages).toBeUndefined()
      await commitIngestPage(project.path, second.runId, page, old, next, "second", "merge")
    })
    await eventually(async () => (await loadIngestRun(project.path, first.runId)).reviewStatus === "complete")
    const saved = await loadIngestRun(project.path, first.runId)
    expect(saved.pages[page].after).toBe(old)
    expect(saved.review?.currentPages).toEqual({ [page]: next })
    expect(saved.review?.batches?.[0].pageRefs[0].revision).toBe(await contentRevision(next))
    expect(vi.mocked(streamChat).mock.calls.some(([, messages]) => String(messages[1].content).includes("后续子块写入的新版正文"))).toBe(true)
    expect(saved.review?.historical).toBeFalsy()
    expect(saved.reviewHistory?.some((entry) => entry.historical && entry.error === "首次审阅失败" && entry.steps.knowledge?.status === "complete")).toBe(true)
  })

  it("人工忽略并归档后，重新打开项目及唤醒队列均不再执行该记录", async () => {
    const archived = await prepared("archived")
    await updateIngestRun(project.path, archived.runId, (state) => {
      state.reviewStatus = "incomplete"
      state.reviewRequested = false
      state.reviewError = "全库检索未完成"
    })
    await ignoreAndArchiveIngestReview(project.path, archived.runId)
    const next = await prepared("next")
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadIngestRun(project.path, next.runId)).reviewStatus === "complete")
    const calls = vi.mocked(streamChat).mock.calls.length
    wakeIngestReviewQueue(project.path)
    await restoreIngestReviewQueue(project.path)
    await pauseIngestReviewQueue()
    expect(await loadIngestRun(project.path, archived.runId)).toMatchObject({
      archived: true, reviewStatus: "incomplete", reviewRequested: false, reviewError: "全库检索未完成",
    })
    expect(vi.mocked(streamChat)).toHaveBeenCalledTimes(calls)
  })

  it("已归档的历史排队标记不会恢复为后台审阅任务", async () => {
    const archived = await prepared("legacy-archived")
    await updateIngestRun(project.path, archived.runId, (state) => { state.archived = true })
    const next = await prepared("visible")
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadIngestRun(project.path, next.runId)).reviewStatus === "complete")
    expect(await loadIngestRun(project.path, archived.runId)).toMatchObject({ archived: true, reviewStatus: "pending" })
  })

  it("用户明确重新核查归档事项时重新打开记录，仍可完成审阅", async () => {
    const run = await prepared("explicit-recheck")
    await updateIngestRun(project.path, run.runId, (state) => { state.reviewStatus = "incomplete"; state.reviewRequested = false })
    await ignoreAndArchiveIngestReview(project.path, run.runId)
    await retryIngestReview(project.path, run.runId)
    expect(await loadIngestRun(project.path, run.runId)).toMatchObject({ archived: false, reviewStatus: "pending", reviewRequested: true })
    expect((await loadIngestRun(project.path, run.runId)).reviewDismissal).toBeUndefined()
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadIngestRun(project.path, run.runId)).reviewStatus === "complete")
  })

  it("重查旧合并记录时读取其关联页的当前正文，原运行未提交过该页也能核查", async () => {
    const run = await prepared("scope")
    const target = "wiki/concepts/legacy-target.md"
    const content = "---\ntype: concept\ntitle: 待核查页\nsources: [scope.md]\n---\n# 待核查页\n尚缺少压力测试。"
    await writeFileRaw(`${project.path}/${target}`, content)
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      const input = JSON.parse(String(messages[1].content))
      const material = input.materials?.find((entry: { path: string }) => entry.path === target)
      callbacks.onToken(input.task?.includes("只允许 type=suggestion") && material
        ? JSON.stringify({ issues: [{ type: "suggestion", title: "补充实验", description: "需要验证压力场景", evidence: [{ id: material.id, quote: "尚缺少压力测试。" }] }] })
        : '{"summary":"完成","issues":[]}')
      callbacks.onDone()
    })
    await retryIngestReview(project.path, run.runId, [target])
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadIngestRun(project.path, run.runId)).reviewStatus === "complete")
    const saved = await loadIngestRun(project.path, run.runId)
    expect(saved.pages[target]).toBeUndefined()
    expect(saved.review?.currentPages?.[target]).toBe(content)
    expect(useReviewStore.getState().items).toEqual([])
    expect(saved.review?.stepItems.supplement).toMatchObject([{ type: "suggestion", affectedPages: [target], evidence: [{ path: target, text: "尚缺少压力测试。" }] }])
  })

  it.each(["../outside.md", "wiki/../outside.md", "/outside.md", "wiki/.llm-wiki/secret.md"])("重新核查拒绝不安全的关联路径：%s", async (target) => {
    const run = await prepared("unsafe")
    await expect(retryIngestReview(project.path, run.runId, [target])).rejects.toThrow("核查页面路径无效")
  })

  it("正常缓存命中没有重新生成或登记页面时，不误改为历史失败任务", async () => {
    const run = await beginIngestRun(project.path, "test", "raw/sources/cached.md", "cached.md", "已入库事实。")
    await updateIngestRun(project.path, run.runId, (state) => {
      state.writeStatus = "complete"
      state.reviewStatus = "complete"
    })
    await restoreIngestReviewQueue(project.path)
    expect(await loadIngestRun(project.path, run.runId)).toMatchObject({ writeStatus: "complete", reviewStatus: "complete", pages: {} })
    expect(vi.mocked(streamChat)).not.toHaveBeenCalled()
  })

  it("恢复不凭历史零页记录推断失败，保留原始状态与生成证据", async () => {
    const run = await beginIngestRun(project.path, "test", "raw/sources/log-only.md", "log-only.md", "待合并事实。")
    const raw = "---FILE: wiki/log.md---\n建议合并。\n---END FILE---"
    await updateIngestRun(project.path, run.runId, (state) => {
      state.writeStatus = "complete"
      state.generation = { raw, analysis: "合并已有页，不独立成页。", sourceContext: "待合并事实。", incomplete: false }
    })
    await restoreIngestReviewQueue(project.path)
    const recovered = await loadIngestRun(project.path, run.runId)
    expect(recovered).toMatchObject({ writeStatus: "complete", reviewStatus: "pending", reviewRequested: false })
    expect(recovered.writeError).toBeUndefined()
    expect(recovered.generation).toMatchObject({ raw, incomplete: false })
    expect(vi.mocked(streamChat)).not.toHaveBeenCalled()
  })

  it("写入已完成时后台请求可独立等待；取消立即释放审阅名额，晚到响应不恢复取消任务", async () => {
    const first = await prepared("first")
    await restoreIngestReviewQueue(project.path)
    // 第一轮完成后再建立受控阻塞任务，排除文件时间顺序的干扰。
    await eventually(async () => (await loadIngestRun(project.path, first.runId)).reviewStatus === "complete")
    const held = await prepared("held")
    await updateIngestRun(project.path, held.runId, (state) => { state.events.push({ id: "merge-event", at: 0, kind: "merge", path: "wiki/concepts/held.md", reason: "合并稿质量不通过", outcome: "已采用完整新稿，旧快照已保留" }) })
    holdFirstRequest()
    wakeIngestReviewQueue(project.path)
    await eventually(async () => Boolean(release))
    expect((await loadIngestRun(project.path, held.runId)).writeStatus).toBe("complete")
    const next = await prepared("next")
    await cancelIngestReview(project.path, held.runId)
    expect(useReviewStore.getState().items.some((item) => item.type === "merge" && item.runIds?.includes(held.runId))).toBe(false)
    await eventually(async () => (await loadIngestRun(project.path, next.runId)).reviewStatus === "complete")
    release!()
    await eventually(async () => (await loadIngestRun(project.path, held.runId)).reviewStatus === "cancelled")
  })

  it("切换项目不等待忽略取消的网络；返回后续跑，旧响应不能覆盖新执行", async () => {
    const run = await prepared("switch")
    holdFirstRequest()
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => Boolean(release))
    await pauseIngestReviewQueue()
    expect((await loadIngestRun(project.path, run.runId)).reviewStatus).toBe("pending")
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadIngestRun(project.path, run.runId)).reviewStatus === "complete")
    release!()
    await eventually(async () => (await loadIngestRun(project.path, run.runId)).reviewStatus === "complete")
  })

  it("重启恢复中断写入和审阅；只重试未完成检查，不重新提交页面", async () => {
    const run = await prepared("restart")
    await updateIngestRun(project.path, run.runId, (state) => { state.writeStatus = "running"; state.reviewStatus = "running" })
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadIngestRun(project.path, run.runId)).reviewStatus === "complete")
    expect((await loadIngestRun(project.path, run.runId)).writeStatus).toBe("partial")
    expect((await loadIngestRun(project.path, run.runId)).writeError).toBe("应用中断，可继续补写")
    const commit = vi.spyOn(realFs, "compareAndWriteFile")
    const calls = vi.mocked(streamChat).mock.calls.length
    await updateIngestRun(project.path, run.runId, (state) => { state.reviewStatus = "incomplete" })
    await retryIngestReview(project.path, run.runId)
    await eventually(async () => (await loadIngestRun(project.path, run.runId)).reviewStatus === "complete")
    expect(commit).not.toHaveBeenCalled()
    expect((await loadIngestRun(project.path, run.runId)).writeError).toBe("应用中断，可继续补写")
    expect(vi.mocked(streamChat).mock.calls.length).toBe(calls)
    commit.mockRestore()
  })
})

describe("既有冲突的自动复核", () => {
  const left = "wiki/concepts/left.md"
  const right = "wiki/concepts/right.md"
  const a = "分配后可以修改计量单位。"
  const b = "分配后禁止修改计量单位。"
  async function conflict(snapshotId?: string) {
    const item: ReviewItem = { id: "", type: "contradiction", title: "可否修改计量单位", description: "两页规则不一致",
      options: [], resolved: false, critical: true, historical: true, createdAt: 0, affectedPages: [left, right],
      evidence: [
        { path: left, revision: await contentRevision(a), text: a, startLine: 1, endLine: 1,
          ...(snapshotId ? { snapshot: { runId: snapshotId, side: "after" } } : {}) },
        { path: right, revision: await contentRevision(b), text: b, startLine: 1, endLine: 1 },
      ] }
    item.id = reviewIdFor(item)
    await saveReviewItems(project.path, [item])
    return item
  }

  it("跨来源复用同一规则的待办，保留各次引文和运行，区分版本", () => {
    const basis = { subject: "特征", rule: "修改计量单位", version: "V7", conditions: "已分配",
      claims: [a, b] as [string, string], reason: "核对操作规则后仍无法裁定", impact: "影响计量单位配置" }
    const first: ReviewItem = { id: "first", type: "contradiction", title: "计量单位是否可改", description: "",
      options: [], resolved: false, createdAt: 1, conflictReview: basis, affectedPages: [left], runIds: ["first-run"],
      evidence: [a, b].map((text, i) => ({ path: i ? right : left, revision: "v1", startLine: 1, endLine: 1, text })) }
    const second: ReviewItem = { ...first, id: "second", title: "分配对象禁止修改计量单位的范围", affectedPages: [right], runIds: ["second-run"],
      evidence: first.evidence!.map((entry) => ({ ...entry, revision: "v2" })) }
    const differentVersion = { ...second, id: "another-version", conflictReview: { ...basis, version: "V8" } }
    const merged = { id: "first", runIds: ["first-run", "second-run"], affectedPages: [left, right],
      evidence: second.evidence, evidenceHistory: [first.evidence] }

    expect(reusePublishedConflicts([second], [first])).toMatchObject([merged])
    expect(reusePublishedConflicts([first, second, differentVersion], [])).toMatchObject([
      { ...merged, conflictReview: { version: "V8" } },
    ])
  })

  it("同一快照的同一对引文换顺序和截取范围时复用原事项", () => {
    const path = "wiki/integrations/query-schema.md"
    const revision = "sha256:47b1078f6365c144eac383585129a7618553327bf930343ca1007f59c689681a"
    const rule = { path, revision, startLine: 79, endLine: 79, text: "查询不提供任何工具将 JSON 反序列化。" }
    const example = { path, revision, startLine: 952, endLine: 955, text: "Json json = JsonLoader.load(file);\nQuerySchema schema = QuerySchemaBuilder.fromJson(json);" }
    const basis = { subject: "QuerySchema 输入", rule: "JSON 反序列化", version: `${path}（sha256:47b1078f...）`, conditions: "构建查询方案时",
      claims: [rule.text, example.text] as [string, string], reason: "来源说明仍有差异", impact: "影响查询方案构造" }
    const first: ReviewItem = { id: "original", type: "contradiction", title: "JSON 反序列化", description: "",
      options: [], resolved: false, createdAt: 1, conflictReview: basis, runIds: ["run-1"], evidence: [rule, example] }
    const second: ReviewItem = { ...first, id: "reimport", runIds: ["run-2"], evidence: [
      { ...example, startLine: 955, text: "QuerySchema schema = QuerySchemaBuilder.fromJson(json);" }, rule,
    ], conflictReview: { ...basis, rule: "从 JSON 构造方案", version: `当前快照（${revision}）`, conditions: "构造 QuerySchema 对象" } }
    const different: ReviewItem = { ...second, id: "different", conflictReview: { ...second.conflictReview!, rule: "其他构造入口" }, evidence: [{ ...second.evidence![0], startLine: 990, endLine: 990 }, rule] }
    expect(reusePublishedConflicts([second, different], [first])).toMatchObject([
      { id: "original", runIds: ["run-1", "run-2"], evidenceHistory: [first.evidence] }, { id: "different" },
    ])
  })

  it.each(["JSON", "URI"])("发布时将当前正文的 %s 重复发现归入原事项", async (topic) => {
    const path = "wiki/concepts/rules.md"
    const firstQuote = topic === "JSON" ? "不提供任何工具将 JSON 反序列化。" : "unique: uri + object_id + ytenant_id"
    const secondQuote = topic === "JSON" ? "QuerySchemaBuilder.fromJson(json) 将 JSON 转换为查询方案。" : "在租户维度内通过 uri + ytenant_id 即可唯一定位实体。"
    const longerQuote = `示例及说明：${secondQuote}`
    const body = `# 规则\n${firstQuote}\n${longerQuote}\njoinType 需要指定连接方式。`
    const revision = await contentRevision(body)
    const oldRevision = await contentRevision(`旧段落\n${body}`)
    await writeFileRaw(`${project.path}/${path}`, body)
    const basis = { subject: topic, rule: "约束", version: `${path}（${oldRevision}）`, conditions: "当前页面",
      claims: [firstQuote, secondQuote] as [string, string], reason: "需对照规则", impact: "影响调用" }
    const first: ReviewItem = { id: "first", type: "contradiction", title: topic, description: "", options: [],
      resolved: false, createdAt: 1, runIds: ["run-1"], conflictReview: basis,
      evidence: [firstQuote, longerQuote].map((text, i) => ({
        path, text, revision: topic === "JSON" ? oldRevision : revision, startLine: i + 3, endLine: i + 3,
      })) }
    const second: ReviewItem = { ...first, id: "second", createdAt: 2, runIds: ["run-2"],
      conflictReview: { ...basis, rule: "另一种描述", version: `${path} ${revision}`, conditions: "规则所在段落" },
      evidence: [firstQuote, secondQuote].map((text, i) => ({ path, text, revision, startLine: i + 2, endLine: i + 2 })) }
    const unrelated: ReviewItem = { ...second, id: "unrelated", conflictReview: { ...basis, rule: "连接方式" },
      evidence: [second.evidence![0], { path, text: "joinType 需要指定连接方式。", revision, startLine: 4, endLine: 4 }] }
    const otherVersion: ReviewItem = { ...second, id: "other-version",
      conflictReview: { ...second.conflictReview!, version: "产品 V8" } }

    const result = await reconcilePublishedConflicts(project.path, [second], [first, second, unrelated, otherVersion])

    expect(result.items).toMatchObject([{ id: "first", evidence: second.evidence, runIds: ["run-1", "run-2"],
      evidenceHistory: [first.evidence, second.evidence] }])
    expect(result.retired).toMatchObject([
      { id: "second", historical: true, supersededBy: "first" },
      { id: "other-version", historical: true, supersededBy: "first" },
    ])
    expect(streamChat).not.toHaveBeenCalled()
  })

  it("跨页引文指向同一组正文行时复用原事项", async () => {
    const rule = "查询过程中不提供任何工具将 JSON 反序列化。"
    const example = "`QuerySchemaBuilder.fromJson(...)` 将 JSON 转换为查询方案。"
    const otherRule = "执行查询接口不直接接收 JSON。"
    const leftBody = `# left\n${rule}\n${otherRule}`
    const rightBody = `# right\n- ${example}`
    await writeFileRaw(`${project.path}/${left}`, leftBody)
    await writeFileRaw(`${project.path}/${right}`, rightBody)
    const leftQuote = { path: left, text: rule, revision: await contentRevision(leftBody), startLine: 2, endLine: 2 }
    const rightQuote = { path: right, text: `- ${example}`, revision: await contentRevision(rightBody), startLine: 2, endLine: 2 }
    const basis = { subject: "QuerySchema", rule: "JSON 构造", version: "当前 wiki 快照（left、right、context）",
      conditions: "构造与执行查询方案", claims: [rule, example] as [string, string], reason: "需核查范围", impact: "影响调用" }
    const first: ReviewItem = { id: "first", type: "contradiction", title: "JSON 构造", description: "", options: [],
      resolved: false, createdAt: 1, runIds: ["run-1"], conflictReview: basis,
      affectedPages: [left, right, "wiki/concepts/context.md"], evidence: [leftQuote, rightQuote] }
    const second: ReviewItem = { ...first, id: "second", createdAt: 2, runIds: ["run-2"], affectedPages: [left, right],
      conflictReview: { ...basis, rule: "是否有反序列化工具", version: "两页共同覆盖的文档范围", conditions: "构造查询对象" },
      evidence: [{ ...rightQuote, text: "将 JSON 转换为查询方案。" }, leftQuote] }
    const separate: ReviewItem = { ...second, id: "separate", conflictReview: { ...basis, rule: "查询接口入参" },
      evidence: [rightQuote, { ...leftQuote, text: otherRule, startLine: 3, endLine: 3 }] }
    const otherRevision: ReviewItem = { ...second, id: "other-revision",
      conflictReview: { ...second.conflictReview!, conditions: "不同快照的适用范围" },
      evidence: second.evidence!.map((quote) => ({ ...quote, revision: "other-revision" })) }
    const result = await reconcilePublishedConflicts(project.path, [second], [first, second, separate, otherRevision])

    expect(result.items).toMatchObject([{ id: "first", evidence: second.evidence, runIds: ["run-1", "run-2"] }])
    expect(result.retired).toMatchObject([{ id: "second", historical: true, supersededBy: "first" }])

    const ambiguousBody = `${rightBody}\n- ${example}`
    await writeFileRaw(`${project.path}/${right}`, ambiguousBody)
    const ambiguousRevision = await contentRevision(ambiguousBody)
    const refreshRevision = (item: ReviewItem) => ({
      ...item, evidence: item.evidence!.map((quote) => quote.path === right ? { ...quote, revision: ambiguousRevision } : quote),
    })
    const later = refreshRevision(second)
    later.evidence![0] = { ...later.evidence![0], startLine: 3, endLine: 3 }
    const ambiguous = await reconcilePublishedConflicts(project.path, [later], [refreshRevision(first)])
    expect(ambiguous.items).toMatchObject([{ id: "second" }])
    expect(ambiguous.retired).toEqual([])
    expect(streamChat).not.toHaveBeenCalled()
  })

  it("合并已有的跨页重复待办，保留不同调用和明确产品版本的事项", async () => {
    const otherExample = "wiki/concepts/other-example.md"
    const rule = "查询时必须使用方案对象，不提供 JSON 入参，也不提供将 JSON 反序列化的工具。"
    const example = "QuerySchema schema = QuerySchemaBuilder.fromJson(json);"
    const different = "QuerySchema schema = QuerySchemaBuilder.fromTemplate(template);"
    const firstExample = `// 从文件加载查询方案\n${example}`
    const laterExample = `${example} // 检查查询方案`
    const laterBody = `Json json = JsonLoader.load(file);\n${laterExample}\n${different}`
    await writeFileRaw(`${project.path}/${left}`, rule)
    await writeFileRaw(`${project.path}/${right}`, firstExample)
    await writeFileRaw(`${project.path}/${otherExample}`, laterBody)
    const evidence = async (path: string, body: string, text: string, startLine: number) => ({
      path, text, revision: await contentRevision(body), startLine, endLine: startLine + text.split("\n").length - 1,
    })
    const ruleRef = await evidence(left, rule, rule, 1)
    const firstRef = await evidence(right, firstExample, firstExample, 1)
    const laterRef = await evidence(otherExample, laterBody, laterExample, 2)
    const longerRef = await evidence(otherExample, laterBody, laterBody.split("\n").slice(0, 2).join("\n"), 1)
    const distinctRef = await evidence(otherExample, laterBody, different, 3)
    const finding = (id: string, ref: typeof firstRef, createdAt: number, version: string): ReviewItem => ({
      id, type: "contradiction", critical: true, title: id, description: "", options: [], createdAt,
      resolved: false, runIds: [id], affectedPages: [left, ref.path], evidence: [ruleRef, ref],
      conflictReview: { subject: "QuerySchema", rule: id, version, conditions: id,
        claims: [ruleRef.text, ref.text], reason: "需核查", impact: "影响构造方式" },
    })
    const first = finding("first", firstRef, 1, `${left}（${ruleRef.revision.slice(0, 15)}…）、${right}（${firstRef.revision.slice(0, 15)}…）`)
    const second = finding("second", laterRef, 2, `${left} 与 ${otherExample} 当前修订`)
    const third = finding("third", longerRef, 3, `当前 wiki 快照（left、other-example）`)
    const independent = finding("independent", distinctRef, 4, second.conflictReview!.version)
    const productVersion = finding("product-version", { ...laterRef, text: example }, 5, "产品 V8")
    await saveReviewItems(project.path, [first, second, third, independent, productVersion])

    await queueChangedConflicts(project.path)

    const saved = await loadReviewItems(project.path)
    const firstId = reviewIdFor(first)
    expect(saved.filter((item) => !item.supersededBy).map((item) => item.title)).toEqual(["first", "independent", "product-version"])
    const retained = saved.find((item) => item.id === firstId)
    expect(retained).toMatchObject({ runIds: ["first", "second", "third"] })
    expect(retained?.evidenceHistory).toEqual(expect.arrayContaining([second.evidence, third.evidence]))
    expect(saved.filter((item) => item.supersededBy === firstId)).toHaveLength(2)
    expect(streamChat).not.toHaveBeenCalled()
  })

  it("原文未声明范围的两条冲突不会仅凭空范围被判为同一事项", () => {
    const path = "wiki/concepts/scope.md"
    const evidence = (text: string, startLine: number) => ({ path, text, revision: "rev-1", startLine, endLine: startLine })
    const base = { type: "contradiction" as const, title: "空范围", description: "", options: [], resolved: false, createdAt: 1 }
    const first: ReviewItem = { ...base, id: "first", affectedPages: [path], evidence: [evidence("支持批量同步。", 10), evidence("不支持批量同步。", 20)],
      conflictReview: { subject: "同步", rule: "批量能力", version: "", conditions: "", claims: ["支持批量同步。", "不支持批量同步。"], reason: "需核对", impact: "影响调用" } }
    const unrelated: ReviewItem = { ...first, id: "unrelated",
      evidence: [evidence("支持实时同步。", 30), evidence("不支持实时同步。", 40)],
      conflictReview: { ...first.conflictReview!, rule: "实时能力", claims: ["支持实时同步。", "不支持实时同步。"] } }

    // 两条都未声明版本与条件：即使 label 相同也必须靠引文锚点区分，不能合并成一条。
    expect(sameConflict(first, unrelated)).toBe(false)
    expect(sameConflict(first, { ...unrelated, conflictReview: { ...unrelated.conflictReview!, rule: "批量能力" } })).toBe(false)
  })

  it("独立小节追加后自动更新版本，保留原冲突和可追溯引文，省去模型调用", async () => {
    const run = await beginIngestRun(project.path, "test", "raw/sources/original.md", "original.md", a)
    await commitIngestPage(project.path, run.runId, left, null, a, "original", "create")
    await updateIngestRun(project.path, run.runId, (state) => { state.writeStatus = state.reviewStatus = "complete"; state.reviewRequested = false })
    await writeFileRaw(`${project.path}/${right}`, b)
    const item = await conflict(run.runId)
    const changed = `${a}\n\n## 其他知识\n新增操作说明。`
    await writeFileRaw(`${project.path}/${left}`, changed)

    await restoreIngestReviewQueue(project.path)
    await eventually(async () => {
      const updated = (await loadReviewItems(project.path)).find(({ id }) => id === item.id)
      return updated?.historical === false && updated.recheck === null
    })

    const [updated] = await loadReviewItems(project.path)
    expect(updated).toMatchObject({ id: item.id, resolved: false, evidenceHistory: [item.evidence] })
    expect(updated.evidence?.[0].revision).toBe(await contentRevision(changed))
    expect(streamChat).not.toHaveBeenCalled()
  })

  it("核查失败保留待复核，手动重试凭当前双方引文确认解决", async () => {
    await writeFileRaw(`${project.path}/${right}`, b)
    const item = await conflict()
    vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => callbacks.onError(new Error("Network error")))
    await restoreIngestReviewQueue(project.path)
    await writeFileRaw(`${project.path}/${left}`, b)
    useWikiStore.getState().bumpDataVersion()

    await eventually(async () => (await loadReviewItems(project.path))[0]?.recheck?.status === "failed")
    expect((await loadReviewItems(project.path))[0]).toMatchObject({ historical: false, resolved: false, recheck: { error: expect.any(String) } })
    vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken(JSON.stringify({ status: "resolved", reason: "两页现已明确使用同一规则", citations: [{ id: "m1", quote: b }, { id: "m2", quote: b }] }))
      callbacks.onDone()
    })
    await retryConflictReview(project.path, item.id)
    await eventually(async () => (await loadReviewItems(project.path))[0]?.resolved === true)
    expect((await loadReviewItems(project.path))[0]).toMatchObject({ id: item.id, recheck: null, evidenceHistory: [item.evidence], resolvedAction: "两页现已明确使用同一规则" })
  })

  it("复核引文不匹配时自动纠正一次，等待期间导入可取得执行位", async () => {
    await writeFileRaw(`${project.path}/${left}`, b)
    await writeFileRaw(`${project.path}/${right}`, b)
    const item = await conflict()
    modelSettings.strictJsonSchema = true
    vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken(JSON.stringify({ status: "resolved", reason: "规则一致", citations: [{ id: "m1", quote: "改写后的句子" }] }))
      callbacks.onDone()
    }).mockImplementationOnce(async (_config, messages, callbacks) => {
      expect(JSON.parse(String(messages[1].content)).retry).toContain("逐字引文")
      await withIngestPipeline(async () => {})
      callbacks.onToken(JSON.stringify({ status: "resolved", reason: "规则一致", citations: [{ id: "m1", quote: b }, { id: "m2", quote: b }] }))
      callbacks.onDone()
    })

    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadReviewItems(project.path))[0]?.resolved === true)
    expect(streamChat).toHaveBeenCalledTimes(2)
    for (const call of vi.mocked(streamChat).mock.calls) expect(call[4]?.structuredOutput?.name).toBe("conflict_recheck")
    expect((await loadReviewItems(project.path))[0]).toMatchObject({ id: item.id, recheck: null, evidenceHistory: [item.evidence] })
  })
  it("目前还有相同冲突时只保留一条事项，同时合并旧证据和关联运行", async () => {
    const currentClaim = "分配后仍可以修改计量单位。"
    const old = await conflict()
    await writeFileRaw(`${project.path}/${left}`, currentClaim)
    await writeFileRaw(`${project.path}/${right}`, b)
    const current = { ...old, id: "", title: "两页对计量单位规则表述不一", historical: false, runIds: ["new-run"],
      evidence: [{ ...old.evidence![0], text: currentClaim, revision: await contentRevision(currentClaim) }, old.evidence![1]] }
    current.id = reviewIdFor(current)
    await saveReviewItems(project.path, [current])
    vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken(JSON.stringify({ status: "conflict", reason: "同一条件下仍有差异", citations: [{ id: "m1", quote: currentClaim }, { id: "m2", quote: b }] }))
      callbacks.onDone()
    })
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadReviewItems(project.path)).some((item) => item.supersededBy === old.id))
    const visible = (await loadReviewItems(project.path)).filter((item) => !item.historical && !item.supersededBy)
    expect(visible).toMatchObject([{ id: old.id, resolved: false, recheck: null, runIds: ["new-run"] }])
    expect(visible[0].evidence?.map(({ text }) => text)).toEqual([currentClaim, b])
    expect(visible[0].evidenceHistory).toContainEqual(old.evidence)
  })

  it("切换项目后忽略未响应取消的旧请求，返回项目会恢复复核", async () => {
    const item = await conflict()
    await writeFileRaw(`${project.path}/${left}`, b)
    await writeFileRaw(`${project.path}/${right}`, b)
    const output = JSON.stringify({ status: "resolved", reason: "规则一致", citations: [{ id: "m1", quote: b }, { id: "m2", quote: b }] })
    vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
      await new Promise<void>((resolve) => { release = resolve })
      callbacks.onError(new Error("旧请求失败"))
    }).mockImplementationOnce(async (_config, _messages, callbacks) => { callbacks.onToken(output); callbacks.onDone() })
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => Boolean(release))
    await pauseIngestReviewQueue()
    expect((await loadReviewItems(project.path))[0]).toMatchObject({ id: item.id, resolved: false, recheck: { status: "pending" } })
    await restoreIngestReviewQueue(project.path)
    await eventually(async () => (await loadReviewItems(project.path))[0]?.resolved === true)
    release!()
    expect((await loadReviewItems(project.path))[0]).toMatchObject({ id: item.id, resolved: true, recheck: null })
  })

})
