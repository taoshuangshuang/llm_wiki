/** 从真实文件入库入口验证完整提示词、主题核对和合并共用动态输出预算。 */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createTempProject, realFs, readFileRaw, writeFileRaw } from "@/test-helpers/fs-temp"
import { referenceContextFromFiles } from "@/test-helpers/reference-context"

vi.mock("@/commands/fs", () => realFs)
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string, args) =>
  command === "wiki_reference_context" ? referenceContextFromFiles(args) : undefined) }))
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
vi.mock("./ingest-review", () => ({ runIngestReview: vi.fn(async () => {}) }))
vi.mock("./ingest-review-queue", () => ({ wakeIngestReviewQueue: vi.fn() }))
vi.mock("./evidence-retrieval", () => ({ retrieveEvidence: vi.fn(async () => ({
  status: "completed", evidence: [], relations: [], targetResults: [], execution: { warnings: [] },
})) }))

import { autoIngest } from "./ingest"
import { streamChat } from "./llm-client"
import { useWikiStore } from "@/stores/wiki-store"
import { useActivityStore } from "@/stores/activity-store"

let project: Awaited<ReturnType<typeof createTempProject>>
const target = "wiki/concepts/budget.md"
const incoming = "---\ntype: concept\ntitle: Budget\nsources: [source.md]\n---\n# Budget\nNew evidence."
beforeEach(async () => {
  vi.clearAllMocks()
  project = await createTempProject("dynamic-output-budget")
  await writeFileRaw(`${project.path}/schema.md`, "# Schema\nPreserve concept pages and their sources.")
  await writeFileRaw(`${project.path}/raw/sources/source.md`, "New evidence about the budget topic.")
  await writeFileRaw(`${project.path}/${target}`, "---\ntype: concept\ntitle: Budget\nsources: [old.md]\n---\n# Budget\nOld evidence.")
  for (const [name, marker] of [
    ["01-01-来源文档分析.md", "BUDGET_ANALYSIS\n{{language_rule}}\n{{schema_context}}\n{{purpose_context}}"],
    ["02-01-Wiki页面生成.md", "BUDGET_GENERATION\n{{language_rule}}\n{{schema}}\n{{purpose_context}}\n{{source_identity}}\n{{today}}"],
    ["04-03-页面主题核对.md", "BUDGET_MATCH"],
    ["04-01-页面合并任务.md", "BUDGET_MERGE"],
  ]) await writeFileRaw(`${project.path}/prompts/${name}`, marker)
  useWikiStore.setState({
    project: { id: "budget", name: "budget", path: project.path }, outputLanguage: "English",
    multimodalConfig: { ...useWikiStore.getState().multimodalConfig, enabled: false },
    mineruConfig: { ...useWikiStore.getState().mineruConfig, enabled: false },
    embeddingConfig: { ...useWikiStore.getState().embeddingConfig, enabled: false },
  })
  useActivityStore.setState({ items: [] })
  vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
    const system = String(messages[0].content)
    let output = "Source analysis."
    if (system.startsWith("BUDGET_GENERATION")) output = `---FILE: ${target}---\n${incoming}\n---END FILE---`
    if (system.startsWith("BUDGET_MATCH")) {
      const input = JSON.parse(String(messages[1].content))
      output = JSON.stringify({ selectedPath: target, decisions: input.candidates.map(({ path }: { path: string }) => ({ path, verdict: "same" })) })
    }
    if (system.startsWith("BUDGET_MERGE")) {
      const input = JSON.parse(String(messages[1].content))
      output = `${input.previously_collected_material.content}\n\n${input.additional_material.content}`
    }
    callbacks.onToken(output)
    callbacks.onDone()
  })
})
afterEach(async () => { await project.cleanup() })

it.each([128_000, 524_288])("上下文 %i 的分析、生成、核对、合并均按完整输入后的剩余容量请求", async (maxContextSize) => {
  const written = await autoIngest(project.path, `${project.path}/raw/sources/source.md`, {
    ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize,
  }).catch(async (error) => {
    const warnings = await readFileRaw(`${project.path}/.llm-wiki/ingest-warnings.log`).catch(() => "")
    throw new Error(`${error.message}\n${warnings}`)
  })
  expect(written).toContain(target)
  const saved = await readFileRaw(`${project.path}/${target}`)
  expect(saved).toContain("Old evidence.")
  expect(saved).toContain("New evidence.")
  const calls = vi.mocked(streamChat).mock.calls.filter(([, messages]) => String(messages[0].content).startsWith("BUDGET_"))
  expect(calls.map(([, messages]) => String(messages[0].content).split("\n")[0])).toEqual([
    "BUDGET_ANALYSIS", "BUDGET_GENERATION", "BUDGET_MATCH", "BUDGET_MERGE",
  ])
  for (const [, messages, , , overrides] of calls) {
    const inputChars = messages.reduce((sum, message) => sum + String(message.content).length, 0)
      + (overrides?.structuredOutput?.promptSuffix?.length ?? 0)
      // 合并请求的编号枚举随正文行数增长，须预留实际 Schema 的空间。
      + (overrides?.structuredOutput?.name === "page_merge" ? JSON.stringify(overrides.structuredOutput.schema).length : 0)
    const limit = 65_536
    expect(overrides?.max_tokens).toBe(Math.min(limit, Math.floor((maxContextSize - inputChars - 1024) / 4)))
    expect(overrides?.max_tokens).toBeLessThanOrEqual(65_536)
  }
})
