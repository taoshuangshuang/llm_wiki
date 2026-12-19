import { referenceContextFromFiles } from "@/test-helpers/reference-context"
/** 冲突审阅消费完整材料：覆盖表格上下文丢失、复核无法判断和真正冲突的发布契约。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, realFs, readFileRaw, writeFileRaw } from "@/test-helpers/fs-temp"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string, args) => command === "wiki_reference_context" ? referenceContextFromFiles(args) : undefined) }))
vi.mock("@/commands/fs", () => realFs)
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
vi.mock("./evidence-retrieval", () => ({ retrieveEvidence: vi.fn() }))

import { streamChat } from "./llm-client"
import { retrieveEvidence } from "./evidence-retrieval"
import { beginIngestRun, commitIngestPage, loadIngestRun, updateIngestRun } from "./ingest-run"
import { runIngestReview } from "./ingest-review"
import { readSourceProcessLog } from "./ingest-process-log"
import { useWikiStore } from "@/stores/wiki-store"
import { useReviewStore } from "@/stores/review-store"

const target = "wiki/designs/test-design.md"
// 保留真实故障的必要结构：版本名称是被测因素的取值，表头和设计说明决定比较对象。
const body = `# 组合测试设计
## 因素定义
| 因素1：实体类型 | 因素2：实体表版本 |
| --- | --- |
| 水平1：普通实体 | 水平1：table_v4 |
| 水平2：扩展实体 | 水平2：其他版本 |
| 水平3：引用实体 | 水平2：table_v5 |
## 组合数量
- 因素2：2个水平
## 待确认事项
实际水平数尚需核对，不应直接将 table_v4 与 table_v5 当成两份文档的版本。
`
const markdown = `---\ntype: design\ntitle: 组合测试设计\nsources: [a.md]\n---\n${body}`
const issue = {
  type: "contradiction", title: "因素2水平数量表述不一致", description: "同一测试设计的因素表与组合数说明需核对",
  evidence: [{ id: "after-0", quote: "| 水平3：引用实体 | 水平2：table_v5 |" }, { id: "after-0", quote: "- 因素2：2个水平" }],
}
const conflictWithoutEvidence = { decision: "conflict", reason: "有待核对的互斥主张" }
const positive = { ...conflictWithoutEvidence, reason: "已核对因素定义和原始设计，无法确认水平数", publication: {
  subject: "组合测试设计", rule: "因素2水平数", version: "本稿", conditions: "计算理论组合总数",
  impact: "测试人员无法确定需要覆盖的版本组合",
  claims: issue.evidence.map((evidence, index) => ({ ...evidence, statement: index ? "因素2只有两个水平" : "因素2单列了第三个版本取值" })),
} }
let project: Awaited<ReturnType<typeof createTempProject>>
const generalConfig = useWikiStore.getState().generalConfig

beforeEach(async () => {
  vi.clearAllMocks()
  project = await createTempProject("conflict-context")
  await writeFileRaw(`${project.path}/schema.md`, "# 页面规则")
  useWikiStore.setState({ project: { id: "context", path: project.path, name: "context" } })
  useReviewStore.setState({ items: [] })
  vi.mocked(retrieveEvidence).mockResolvedValue({ status: "completed", evidence: [], relations: [], targetResults: [], execution: { configVersion: "test", queries: [], channelStates: [], warnings: [], budgetReached: [], elapsedMs: 0, usage: { candidates: 0, queries: 0, contextChars: 0, readChars: 0 } } })
})
afterEach(async () => {
  useWikiStore.getState().setGeneralConfig(generalConfig)
  vi.restoreAllMocks()
  await project.cleanup()
})

async function prepare() {
  const run = await beginIngestRun(project.path, "context", "raw/sources/a.md", "a.md", body)
  await commitIngestPage(project.path, run.runId, target, null, markdown, "design", "create")
  await updateIngestRun(project.path, run.runId, (state) => { state.writeStatus = "complete" })
  return run
}

describe("冲突复核的材料与诊断契约", () => {
  it.each([false, true])("同页表格获得完整上下文后，按复核结果决定是否发布冲突：%s", async (incompatible) => {
    const run = await prepare()
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      const input = JSON.parse(String(messages[1].content))
      if (String(messages[0].content).includes("事实适用范围复核器")) {
        // 模拟真实故障边界：只有碎片引文时无法确定版本名是因素取值还是主张适用版本。
        const context = input.materials?.find((entry: { id: string }) => entry.id === "after-0")
        callbacks.onToken(JSON.stringify(context?.text === markdown && input.issue?.description === issue.description
          ? { ...positive, decision: incompatible ? "declared-conflict" : "no-conflict", publication: { ...positive.publication,
            claims: positive.publication.claims.map(({ statement }, index) => ({ statement, evidenceId: `e${index + 1}` })) } }
          : { decision: "insufficient-evidence", reason: "缺少表头和测试设计上下文" }))
      } else callbacks.onToken(JSON.stringify(String(messages[0].content).includes("本次检查仅允许 type=contradiction") ? { issues: [issue] } : { summary: "核对完成", issues: [] }))
      callbacks.onDone()
    })

    await runIngestReview(project.path, run.runId, { ...useWikiStore.getState().llmConfig, maxContextSize: 128_000, strictJsonSchema: incompatible })

    const saved = await loadIngestRun(project.path, run.runId)
    expect(saved.reviewStatus).toBe("complete")
    expect(saved.reviewError).toBeUndefined()
    expect(useReviewStore.getState().items.filter((item) => item.type === "contradiction")).toHaveLength(incompatible ? 1 : 0)
    if (incompatible) expect(useReviewStore.getState().items[0]).toMatchObject({ conflictReview: { rule: "因素2水平数" }, risk: positive.publication.impact, outcome: expect.stringContaining(positive.reason) })
    expect(await readFileRaw(`${project.path}/${target}`)).toBe(markdown)
    const verification = vi.mocked(streamChat).mock.calls.find(([, messages]) => String(messages[0].content).includes("事实适用范围复核器"))!
    expect(verification[4]?.structuredOutput?.name).toBe(incompatible ? "conflict_scope" : undefined)
    const input = JSON.parse(String(verification[1][1].content))
    expect(input).toMatchObject({ issue: { title: issue.title, description: issue.description }, materials: [expect.objectContaining({ id: "after-0", path: target, text: markdown, snapshot: { side: "after", runId: run.runId } }), expect.objectContaining({ id: "source", text: body })] })
    expect(input.evidence).toMatchObject(issue.evidence.map(({ quote }, index) => ({ ref: `e${index + 1}`, quote, path: target })))
    const inputChars = verification[1].reduce((sum, message) => sum + String(message.content).length, 0)
      + (verification[4]?.structuredOutput?.promptSuffix?.length ?? 0)
    expect(verification[4]?.max_tokens).toBe(Math.min(65_536, Math.floor((128_000 - inputChars - 1_024) / 4)))
  })

  it("两条不同引文被复核为同一主张时，纠错后只记录相容理由", async () => {
    const run = await prepare()
    let verifications = 0
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      const system = String(messages[0].content)
      if (system.includes("事实适用范围复核器")) {
        const input = JSON.parse(String(messages[1].content))
        expect(system).toContain("列举顺序不同不构成冲突")
        const equivalent = { ...positive, publication: { ...positive.publication, claims: [
          { evidenceId: "e1", statement: "因素2有两个水平。" },
          { evidenceId: "e2", statement: "因素2有两个水平" },
        ] } }
        if (++verifications === 1) callbacks.onToken(JSON.stringify(equivalent))
        else {
          expect(input.retry).toContain("对同一操作给出相反结论")
          callbacks.onToken(JSON.stringify({ decision: "no-conflict", reason: "两条引文表达相同的行为" }))
        }
      } else callbacks.onToken(JSON.stringify(system.includes("本次检查仅允许 type=contradiction") ? { issues: [issue] } : { summary: "核对完成", issues: [] }))
      callbacks.onDone()
    })

    await runIngestReview(project.path, run.runId, { ...useWikiStore.getState().llmConfig, maxContextSize: 128_000 })

    expect(verifications).toBe(2)
    const saved = await loadIngestRun(project.path, run.runId)
    expect(saved.reviewStatus, saved.reviewError).toBe("complete")
    expect(useReviewStore.getState().items).toEqual([])
  })

  it("复核无法判断时保留具体原因和原始判定日志，不重新初筛或误标通过", async () => {
    useWikiStore.getState().setGeneralConfig({ ...generalConfig, detailedIngestLogs: true })
    const run = await prepare()
    const result = {
      publication: null,
      decision: "insufficient-evidence", reason: "需要确认测试模式",
    }
    let screening = 0
    let verification = 0
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      if (String(messages[0].content).includes("事实适用范围复核器")) {
        verification++
        callbacks.onToken(JSON.stringify(result))
      } else if (String(messages[0].content).includes("本次检查仅允许 type=contradiction")) { screening++; callbacks.onToken(JSON.stringify({ issues: [issue] })) }
      else callbacks.onToken('{"summary":"核对完成","issues":[]}')
      callbacks.onDone()
    })

    await runIngestReview(project.path, run.runId, { ...useWikiStore.getState().llmConfig, maxContextSize: 128_000, strictJsonSchema: true })

    const saved = await loadIngestRun(project.path, run.runId)
    expect(saved.reviewStatus).toBe("complete")
    expect(screening).toBe(1)
    expect(verification).toBe(1)
    expect(useReviewStore.getState().items).toEqual([])
    const records = (await readSourceProcessLog(project.path, run.sourcePath)).text.trim().split("\n").map((line) => JSON.parse(line))
    expect(records).toContainEqual(expect.objectContaining({ event: "review-conflict-verification-result", data: expect.objectContaining({ status: "incomplete", result: expect.objectContaining({ decision: result.decision, reason: result.reason }) }) }))
    expect(records).toContainEqual(expect.objectContaining({ event: "review-conflict-verification-input", data: expect.objectContaining({ input: expect.objectContaining({ materials: expect.arrayContaining([expect.objectContaining({ text: markdown }), expect.objectContaining({ text: body })]) }) }) }))
  })

  it.each(["null", '{"sameSubject":true}', JSON.stringify(conflictWithoutEvidence), JSON.stringify({ ...positive, publication: { ...positive.publication, claims: [positive.publication.claims[0], { ...positive.publication.claims[1], quote: "虚构引文" }] } })])("复核协议错误只修正复核响应，已定位的初筛证据不重新生成：%s", async (invalid) => {
    useWikiStore.getState().setGeneralConfig({ ...generalConfig, detailedIngestLogs: true })
    const run = await prepare()
    let screening = 0
    let verification = 0
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      const input = JSON.parse(String(messages[1].content))
      if (String(messages[0].content).includes("事实适用范围复核器")) {
        verification++
        if (verification === 2) expect(input.retry).toBeTruthy()
        callbacks.onToken(verification === 1 ? invalid : JSON.stringify(positive))
      } else if (String(messages[0].content).includes("本次检查仅允许 type=contradiction")) { screening++; callbacks.onToken(JSON.stringify({ issues: [issue] })) }
      else callbacks.onToken('{"summary":"核对完成","issues":[]}')
      callbacks.onDone()
    })

    await runIngestReview(project.path, run.runId, { ...useWikiStore.getState().llmConfig, maxContextSize: 128_000 })

    expect((await loadIngestRun(project.path, run.runId)).reviewStatus).toBe("complete")
    expect(screening).toBe(1)
    expect(verification).toBe(2)
    expect(useReviewStore.getState().items.filter((item) => item.type === "contradiction")).toHaveLength(1)
    const records = (await readSourceProcessLog(project.path, run.sourcePath)).text.trim().split("\n").map((line) => JSON.parse(line))
    expect(records).toContainEqual(expect.objectContaining({ event: "review-conflict-verification-result", data: expect.objectContaining({ status: "invalid-response", output: invalid }) }))
  })

  it.each([JSON.stringify(conflictWithoutEvidence), '{"decision":', 'null', '输出截断'])("重复返回无法确认的候选时跳过，继续复核同批有效候选：%s", async (invalid) => {
    const run = await prepare()
    let invalidAttempts = 0
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      const system = String(messages[0].content)
      const input = JSON.parse(String(messages[1].content))
      const failedCandidate = input.issue?.title === "无法确认的候选"
      if (system.includes("事实适用范围复核器")) {
        if (failedCandidate) {
          invalidAttempts++
          callbacks.onToken(invalid)
        } else callbacks.onToken(`${JSON.stringify(positive)}\n附加说明`)
      } else callbacks.onToken(`核对结果如下\n\`\`\`JSON\n${JSON.stringify(system.includes("本次检查仅允许 type=contradiction")
        ? { issues: [{ ...issue, title: "无法确认的候选" }, issue] } : { summary: "核对完成", issues: [] })}\n\`\`\``)
      callbacks.onDone({ truncated: failedCandidate && invalid === "输出截断" })
    })

    await runIngestReview(project.path, run.runId, { ...useWikiStore.getState().llmConfig, maxContextSize: 128000 })

    const saved = await loadIngestRun(project.path, run.runId)
    expect(saved.reviewStatus).toBe("complete")
    expect(saved.reviewError).toBeUndefined()
    expect(invalidAttempts).toBe(2)
    expect(useReviewStore.getState().items.filter((item) => item.type === "contradiction")).toHaveLength(1)
  })

  it("冲突检查跳过知识补充条目，不把错误类型送入冲突复核", async () => {
    const run = await prepare()
    let existingChecks = 0
    let verifications = 0
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      if (String(messages[0].content).includes("事实适用范围复核器")) { verifications++; callbacks.onToken(JSON.stringify(positive)) }
      else if (String(messages[0].content).includes("本次检查仅允许 type=contradiction")) {
        existingChecks++
        callbacks.onToken(JSON.stringify({ issues: [{ ...issue, type: "suggestion" }] }))
      } else callbacks.onToken('{"summary":"核对完成","issues":[]}')
      callbacks.onDone()
    })

    await runIngestReview(project.path, run.runId, { ...useWikiStore.getState().llmConfig, maxContextSize: 128_000 })

    expect((await loadIngestRun(project.path, run.runId)).reviewStatus).toBe("complete")
    expect(existingChecks).toBe(1)
    expect(verifications).toBe(0)
    expect(useReviewStore.getState().items).toEqual([])
    const records = (await readSourceProcessLog(project.path, run.sourcePath)).text.trim().split("\n").map((line) => JSON.parse(line))
    expect(records).toContainEqual(expect.objectContaining({ event: "review-issue-skipped", data: expect.objectContaining({ attempt: 1, reason: expect.stringContaining("只允许 type=contradiction") }) }))
  })
})
