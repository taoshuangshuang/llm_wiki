import { referenceContextFromFiles } from "@/test-helpers/reference-context"
/**
 * Scenario-driven lint tests.
 *
 * Exercises runStructuralLint (always) and runSemanticLint (when the
 * scenario provides an llm-response.txt) against a materialized wiki dir.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest"
import path from "node:path"
import fs from "node:fs/promises"
import { realFs, createTempProject } from "@/test-helpers/fs-temp"
import { materializeScenario, copyDir } from "@/test-helpers/scenarios/materialize"
import { lintScenarios } from "@/test-helpers/scenarios/lint-scenarios"
import type { LintScenario } from "@/test-helpers/scenarios/types"

vi.mock("@/commands/fs", () => realFs)

let currentLlmResponse: string | null = null
vi.mock("./llm-client", () => ({
  streamChat: vi.fn(async (_cfg, messages, cb) => {
    const system = String(messages[0].content)
    if (system.includes("事实适用范围复核器")) {
      const input = JSON.parse(String(messages[1].content))
      cb.onToken(JSON.stringify({ decision: "conflict",
        reason: "核对了双方正文，在共同文档范围内仍无法裁定", publication: {
          subject: "缓存系统", rule: "缓存过期策略", version: "同一套文档", conditions: "默认配置", impact: "读者无法确定换用哪种过期规则",
          claims: input.evidence.slice(0, 2).map(({ ref, quote }: { ref: string; quote: string }) => ({ statement: quote, evidenceId: ref })),
        },
      }))
    }
    else if (currentLlmResponse !== null && system.includes("type=contradiction|duplicate")) cb.onToken(currentLlmResponse)
    else cb.onToken('{"issues":[]}')
    cb.onDone()
  }),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string, args) => command === "wiki_reference_context" ? referenceContextFromFiles(args) : command === "retrieval_config" ? { effective: { title: true, keyword: true, vector: false, indexPage: true, graph: false } } : undefined) }))
vi.mock("./evidence-retrieval", () => ({ retrieveEvidence: vi.fn(async () => ({ status: "completed", evidence: [], relations: [], targetResults: [], execution: { configVersion: "test", queries: [], channelStates: [], warnings: [], budgetReached: [], elapsedMs: 0, usage: { candidates: 0, queries: 0, contextChars: 0, readChars: 0 } } })) }))

import { runStructuralLint, runSemanticLint, type LintResult } from "./lint"
import { useWikiStore } from "@/stores/wiki-store"
import { useActivityStore } from "@/stores/activity-store"
import { useLintStore } from "@/stores/lint-store"
import { useReviewStore } from "@/stores/review-store"
import { startLintRun } from "./lint-runner"
import { loadLintRunHistory } from "./lint-run-history"
import { loadLintItems, loadStoredReviewItems, saveReviewItems } from "./persist"

const FIXTURES_ROOT = path.join(process.cwd(), "tests", "fixtures", "scenarios-lint")

const shimScenarios = lintScenarios // shorthand

beforeAll(async () => {
  await fs.rm(FIXTURES_ROOT, { recursive: true, force: true })
  await fs.mkdir(FIXTURES_ROOT, { recursive: true })
  for (const s of shimScenarios) {
    await materializeScenario(s, FIXTURES_ROOT)
  }
})

beforeEach(() => {
  currentLlmResponse = null
  useActivityStore.setState({ items: [] })
})

interface Ctx {
  tmp: { path: string; cleanup: () => Promise<void> }
}
let ctx: Ctx | undefined

async function setup(scenario: LintScenario): Promise<Ctx> {
  const tmp = await createTempProject(
    `lint-${scenario.name.replace(/\//g, "-")}`,
  )
  const initialWikiDir = path.join(FIXTURES_ROOT, scenario.name, "initial-wiki")
  await copyDir(initialWikiDir, tmp.path)

  useWikiStore.setState({
    project: {
      name: "t",
      path: tmp.path,
      createdAt: 0,
      purposeText: "",
      fileTree: [],
    } as unknown as ReturnType<typeof useWikiStore.getState>["project"],
  })
  useWikiStore.getState().setLlmConfig({
    provider: "openai",
    apiKey: "test-key",
    model: "gpt-4",
    ollamaUrl: "",
    customEndpoint: "",
    maxContextSize: 128000,
  })

  if (scenario.llmResponse !== undefined) {
    currentLlmResponse = await fs.readFile(
      path.join(FIXTURES_ROOT, scenario.name, "llm-response.txt"),
      "utf-8",
    )
  }
  return { tmp }
}

afterEach(async () => {
  if (ctx) {
    await ctx.tmp.cleanup()
    ctx = undefined
  }
})

// ── Assertions ──────────────────────────────────────────────────────────────

function assertStructural(
  scenario: LintScenario,
  actual: LintResult[],
): void {
  const expected = scenario.expected.structural
  try {
    expect(actual.length).toBe(expected.length)
    for (const e of expected) {
      const match = actual.find(
        (a) =>
          a.type === e.type &&
          a.page.includes(e.page) &&
          (e.linkName === undefined || a.detail.includes(e.linkName)),
      )
      expect(match, `no structural finding matching ${JSON.stringify(e)}`).toBeTruthy()
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `\n[lint: ${scenario.name}] structural mismatch. Actual findings:\n` +
        JSON.stringify(actual, null, 2),
    )
    throw err
  }
}

function assertSemantic(
  scenario: LintScenario,
  actual: LintResult[],
): void {
  const expected = scenario.expected.semantic ?? []
  try {
    expect(actual.length).toBe(expected.length)
    for (const e of expected) {
      const match = actual.find(
        (a) =>
          a.type === e.type &&
          a.severity === (e.severity as "warning" | "info") &&
          (e.titleContains === undefined || a.detail.includes(e.titleContains) ||
            a.page.includes(e.titleContains)),
      )
      expect(match, `no semantic finding matching ${JSON.stringify(e)}`).toBeTruthy()
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `\n[lint: ${scenario.name}] semantic mismatch. Actual findings:\n` +
        JSON.stringify(actual, null, 2),
    )
    throw err
  }
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("lint scenarios (fixture-driven)", () => {
  it("已有长页在结构检查中生成一条可恢复的拆页建议，重扫刷新同一待办", async () => {
    ctx = { tmp: await createTempProject("lint-long-page") }
    const project = { id: "long-page", name: "长页测试", path: ctx.tmp.path }
    useWikiStore.setState({ project })
    useLintStore.getState().setItems([])
    useReviewStore.getState().setItems([])
    const writePage = (page: string, text: string) => realFs.writeFile(`${project.path}/wiki/${page}`, text)
    const frontmatter = `---\ntitle: 历史知识\ndescription: "${"元".repeat(30_100)}"\n---\n`
    const headings = "# 历史知识\n## 操作指南\n```md\n## 代码里的标题\n```\n## 故障排查\n"
    const body = headings + "文".repeat(62_166 - headings.length)
    const page = "archive/index.md"
    await Promise.all([
      writePage(page, frontmatter + body),
      writePage("at-limit.md", frontmatter + "字".repeat(29_999) + "🌏"),
      writePage("over-limit.md", "字".repeat(30_001)),
      writePage("index.md", body),
    ])
    const run = () => startLintRun({
      project, llmConfig: useWikiStore.getState().llmConfig, runSemantic: false,
      config: { ignoreOrphan: true, ignoreNoOutlinks: true, ignorePages: [] },
      messages: { preparing: "", incomplete: "", needsModel: "" },
    })
    const reviews = async () => (await loadStoredReviewItems(project.path))
      .filter((item) => item.affectedPages?.includes(`wiki/${page}`))

    await run()
    const saved = await loadLintItems(project.path)
    expect(saved.map(({ type, page, bodyCharCount }) => ({ type, page, bodyCharCount })))
      .toEqual([
        { type: "long-page", page, bodyCharCount: 62_166 },
        { type: "long-page", page: "over-limit.md", bodyCharCount: 30_001 },
      ])
    expect(saved[0].detail).toContain("62,166")
    expect(saved[0].detail).toContain("「操作指南」、「故障排查」")
    expect(saved[0].detail).toContain("独立使用")
    expect(saved[0].detail).not.toContain("代码里的标题")
    expect((await loadLintRunHistory(project.path))?.items).toEqual(
      saved.map((item) => ({ ...item, createdAt: expect.any(Number) })),
    )
    const [initial] = await reviews()
    expect(initial.options.map((option) => option.action)).toEqual([`open:${page}`, "Skip"])
    expect(await realFs.readFile(`${project.path}/wiki/${page}`)).toBe(frontmatter + body)

    await writePage(page, frontmatter + body + "字")
    await run()
    expect(await reviews()).toEqual([expect.objectContaining({ id: initial.id, description: expect.stringContaining("62,167") })])
    expect(useLintStore.getState().items.filter((item) => item.page === page))
      .toEqual([expect.objectContaining({ bodyCharCount: 62_167 })])

    await writePage(page, frontmatter + "字".repeat(30_000))
    await run()
    expect((await loadLintItems(project.path)).some((item) => item.page === page)).toBe(false)
    expect(await reviews()).toEqual([expect.objectContaining({ id: initial.id, historical: true })])

    await writePage(page, frontmatter + body)
    await run()
    const [returned] = await reviews()
    expect(returned).toMatchObject({ id: initial.id, historical: false, resolved: false })
    await saveReviewItems(project.path, [{ ...returned, resolved: true, dismissed: true }])
    await run()
    expect(await reviews()).toEqual([expect.objectContaining({ id: initial.id, resolved: true, dismissed: true })])
    expect((await loadLintItems(project.path)).some((item) => item.page === page)).toBe(false)
  })

  it.each(shimScenarios.map((s) => [s.name, s]))(
    "%s",
    async (_name, scenario) => {
      ctx = await setup(scenario)

      const structural = await runStructuralLint(ctx.tmp.path)
      assertStructural(scenario, structural)

      if (scenario.llmResponse !== undefined) {
        const semantic = await runSemanticLint(
          ctx.tmp.path,
          useWikiStore.getState().llmConfig,
        )
        assertSemantic(scenario, semantic)
      }
    },
  )
})
