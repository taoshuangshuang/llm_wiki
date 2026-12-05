import { referenceContextFromFiles } from "@/test-helpers/reference-context"
/**
 * Scenario-driven tests for autoIngest.
 *
 * Each scenario materializes an initial project, a source document, and two
 * canned LLM responses (stage 1 analysis, stage 2 generation with FILE +
 * REVIEW blocks). The runner mocks streamChat to emit them sequentially.
 *
 * After ingest runs, the runner asserts:
 *   - expected files exist on disk with expected substrings
 *   - expected review items were injected into the review store
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest"
import path from "node:path"
import fs from "node:fs/promises"
import { realFs, createTempProject, readFileRaw, writeFileRaw, fileExists } from "@/test-helpers/fs-temp"
import { materializeScenario, copyDir } from "@/test-helpers/scenarios/materialize"
import { ingestScenarios } from "@/test-helpers/scenarios/ingest-scenarios"
import type { IngestScenario } from "@/test-helpers/scenarios/types"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string, args) => command === "wiki_reference_context" ? referenceContextFromFiles(args) : command === "retrieve_evidence" ? { status: "disabled", evidence: [], targetResults: [], execution: {} } : undefined) }))
vi.mock("@/commands/fs", () => realFs)
// 保留本组双阶段生成场景；最终验收的补录、复验、冲突由专门集成测试覆盖。
vi.mock("./ingest-acceptance", () => ({
  runIngestAcceptance: vi.fn(async () => ({ report: { status: "passed", rounds: [] }, reviews: [] })),
}))

// 本组只验证生成写入；完整后台审阅、十页与串行交接由独立集成测试覆盖。
vi.mock("./ingest-review", () => ({
  runIngestReview: vi.fn(async (path: string, runId: string) => { await updateIngestRun(path, runId, (run) => { run.reviewStatus = "complete"; run.reviewRequested = false }) }),
}))

// Sequenced streamChat: stage-1 returns analysisResponse, stage-2 returns
// generationResponse. Any further calls return empty (shouldn't happen in a
// typical autoIngest run).
let pendingResponses: string[] = []
let streamCallCount = 0
let afterStreamToken: ((callIndex: number, token: string) => void) | null = null
vi.mock("./llm-client", () => ({
  streamChat: vi.fn(async (_cfg, _msgs, cb) => {
    streamCallCount += 1
    const callIndex = streamCallCount
    const resp = pendingResponses.shift() ?? ""
    cb.onToken(resp)
    afterStreamToken?.(callIndex, resp)
    cb.onDone()
  }),
}))

import { listIngestRuns, loadIngestRun, updateIngestRun } from "./ingest-run"
import { ignoreAndArchiveIngestReview } from "./ingest-review-archive"
import { autoIngest } from "./ingest"
import { useWikiStore } from "@/stores/wiki-store"
import { useReviewStore } from "@/stores/review-store"
import { useActivityStore } from "@/stores/activity-store"
import { useChatStore } from "@/stores/chat-store"

const FIXTURES_ROOT = path.join(
  process.cwd(),
  "tests",
  "fixtures",
  "scenarios-ingest",
)

beforeAll(async () => {
  await fs.rm(FIXTURES_ROOT, { recursive: true, force: true })
  await fs.mkdir(FIXTURES_ROOT, { recursive: true })
  for (const s of ingestScenarios) {
    await materializeScenario(s, FIXTURES_ROOT)
  }
})

beforeEach(() => {
  pendingResponses = []
  streamCallCount = 0
  afterStreamToken = null
  useReviewStore.setState({ items: [] })
  useActivityStore.setState({ items: [] })
  useChatStore.setState({
    conversations: [],
    messages: [],
    activeConversationId: null,
    isStreaming: false,
    streamingContent: "",
  })
})

interface Ctx {
  tmp: { path: string; cleanup: () => Promise<void> }
}
let ctx: Ctx | undefined

async function setup(scenario: IngestScenario): Promise<Ctx> {
  const tmp = await createTempProject(
    `ingest-${scenario.name.replace(/\//g, "-")}`,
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

  // Queue up the two sequenced LLM responses
  const analysis = await fs.readFile(
    path.join(FIXTURES_ROOT, scenario.name, "llm-analysis.txt"),
    "utf-8",
  )
  const generation = await fs.readFile(
    path.join(FIXTURES_ROOT, scenario.name, "llm-generation.txt"),
    "utf-8",
  )
  pendingResponses = [analysis, generation]

  return { tmp }
}

afterEach(async () => {
  if (ctx) {
    await ctx.tmp.cleanup()
    ctx = undefined
  }
})

// ── Assertions ──────────────────────────────────────────────────────────────

async function assertOutcome(
  scenario: IngestScenario,
  tmpPath: string,
): Promise<void> {
  const expected = scenario.expected

  // 1. Expected files exist
  for (const p of expected.writtenPaths) {
    const full = path.join(tmpPath, p)
    const exists = await fileExists(full)
    if (!exists) {
      // eslint-disable-next-line no-console
      console.error(
        `\n[ingest: ${scenario.name}] expected file not written: ${p}`,
      )
    }
    expect(exists, `file not written: ${p}`).toBe(true)
  }

  // 2. File contents contain expected substrings
  if (expected.fileContains) {
    for (const [relPath, substrs] of Object.entries(expected.fileContains)) {
      const full = path.join(tmpPath, relPath)
      const content = await readFileRaw(full)
      for (const sub of substrs) {
        expect(content, `${relPath} missing substring "${sub}"`).toContain(sub)
      }
    }
  }

  // 3. Review store has the expected items
  const expectedReviews = expected.reviewsCreated ?? []
  const actualReviews = useReviewStore.getState().items
  for (const e of expectedReviews) {
    const match = actualReviews.find(
      (r) => r.type === e.type && r.title.includes(e.titleContains),
    )
    if (!match) {
      // eslint-disable-next-line no-console
      console.error(
        `\n[ingest: ${scenario.name}] no review matching ${JSON.stringify(e)}. Actual:\n` +
          JSON.stringify(
            actualReviews.map((r) => ({ type: r.type, title: r.title })),
            null,
            2,
          ),
      )
    }
    expect(match, `review missing: ${JSON.stringify(e)}`).toBeTruthy()
  }

  // 4. If the scenario declared no reviews, store must be empty.
  if (expectedReviews.length === 0) {
    expect(actualReviews).toHaveLength(0)
  }
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("ingest scenarios (fixture-driven)", () => {
  it.each(ingestScenarios.map((s) => [s.name, s]))(
    "%s",
    async (_name, scenario) => {
      ctx = await setup(scenario)

      const sourceFullPath = path.join(ctx.tmp.path, scenario.source.path)
      await autoIngest(
        ctx.tmp.path,
        sourceFullPath,
        useWikiStore.getState().llmConfig,
      )

      await assertOutcome(scenario, ctx.tmp.path)
      if (scenario.name === "defers-generation-review-items") {
        const [run] = await listIngestRuns(ctx.tmp.path)
        expect(run.reviewRequested).toBe(false)
        expect(run.generation?.raw).toContain("---REVIEW:")
      }
    },
  )

  it("routes project mutations through the injected commit runner", async () => {
    const scenario = ingestScenarios[0]
    ctx = await setup(scenario)
    const sourceFullPath = path.join(ctx.tmp.path, scenario.source.path)
    let commitCalls = 0
    let commitActive = false
    let writeCallbacks = 0

    const written = await autoIngest(
      ctx.tmp.path,
      sourceFullPath,
      useWikiStore.getState().llmConfig,
      undefined,
      undefined,
      (relativePath) => {
        writeCallbacks += 1
        expect(commitActive, `write callback escaped commit boundary: ${relativePath}`).toBe(true)
      },
      {
        runCommit: async (operation) => {
          commitCalls += 1
          commitActive = true
          try {
            return await operation()
          } finally {
            commitActive = false
          }
        },
      },
    )

    // 提交拆成多个短锁；验证所有写入仍经过同一接口，不绑定内部提交次数。
    expect(commitCalls).toBeGreaterThan(0)
    expect(written.length).toBeGreaterThan(0)
    expect(writeCallbacks).toBeGreaterThan(0)
  })

  it("routes cache-hit mutations through the injected commit runner", async () => {
    const scenario = ingestScenarios[0]
    ctx = await setup(scenario)
    const sourceFullPath = path.join(ctx.tmp.path, scenario.source.path)
    const firstWritten = await autoIngest(
      ctx.tmp.path,
      sourceFullPath,
      useWikiStore.getState().llmConfig,
    )
    let commitCalls = 0

    const cachedWritten = await autoIngest(
      ctx.tmp.path,
      sourceFullPath,
      useWikiStore.getState().llmConfig,
      undefined,
      undefined,
      undefined,
      {
        runCommit: async (operation) => {
          commitCalls += 1
          return operation()
        },
      },
    )

    expect(commitCalls).toBeGreaterThan(0)
    expect(cachedWritten).toEqual(firstWritten)
    const activities = useActivityStore.getState().items
    expect(activities.some((item) => item.detail.includes("Skipped (unchanged)"))).toBe(true)
  })

  it("相同来源命中缓存时不重新排队已忽略并归档的审阅，原失败结果仍保留", async () => {
    ctx = await setup(ingestScenarios[0])
    const projectPath = ctx.tmp.path
    const sourcePath = path.join(projectPath, ingestScenarios[0].source.path)
    const written = await autoIngest(projectPath, sourcePath, useWikiStore.getState().llmConfig)
    const run = (await listIngestRuns(projectPath))[0]
    await updateIngestRun(projectPath, run.runId, (state) => {
      state.reviewStatus = "incomplete"
      state.reviewRequested = false
      state.reviewError = "全库检索未完成"
    })
    await ignoreAndArchiveIngestReview(projectPath, run.runId)
    const calls = streamCallCount
    expect(await autoIngest(projectPath, sourcePath, useWikiStore.getState().llmConfig)).toEqual(written)
    expect(streamCallCount).toBe(calls)
    expect(await loadIngestRun(projectPath, run.runId)).toMatchObject({
      archived: true, reviewStatus: "incomplete", reviewRequested: false, reviewError: "全库检索未完成", pages: run.pages,
    })
  })

  it("serializes concurrent ingestion of the same source and reuses its cache", async () => {
    const scenario = ingestScenarios[0]
    ctx = await setup(scenario)
    const sourceFullPath = path.join(ctx.tmp.path, scenario.source.path)

    const [firstWritten, secondWritten] = await Promise.all([
      autoIngest(ctx.tmp.path, sourceFullPath, useWikiStore.getState().llmConfig),
      autoIngest(ctx.tmp.path, sourceFullPath, useWikiStore.getState().llmConfig),
    ])

    expect(streamCallCount).toBe(2)
    expect(secondWritten).toEqual(firstWritten)
    const activities = useActivityStore.getState().items
    expect(activities.some((item) => item.detail.includes("Skipped (unchanged)"))).toBe(true)
  })

  it("drops generated pages whose frontmatter type disagrees with schema routing", async () => {
    ctx = { tmp: await createTempProject("ingest-schema-routing") }
    const projectPath = ctx.tmp.path

    await writeFileRaw(
      `${projectPath}/schema.md`,
      [
        "# Wiki Schema",
        "",
        "## Page Types",
        "",
        "| Type | Directory | Purpose |",
        "| ---- | --------- | ------- |",
        "| source | wiki/sources/ | Source summaries |",
        "| concept | wiki/concepts/ | Ideas |",
      ].join("\n"),
    )
    await writeFileRaw(`${projectPath}/purpose.md`, "")
    await writeFileRaw(`${projectPath}/wiki/index.md`, "# Index\n")
    await writeFileRaw(`${projectPath}/wiki/overview.md`, "# Overview\n")
    await writeFileRaw(`${projectPath}/raw/sources/schema-routing.md`, "source\n")

    useWikiStore.setState({
      project: {
        name: "t",
        path: projectPath,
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

    pendingResponses = [
      "analysis",
      [
        "---FILE: wiki/sources/schema-routing.md---",
        "---",
        "type: source",
        "title: Source: schema-routing.md",
        "sources: [schema-routing.md]",
        "tags: []",
        "related: []",
        "---",
        "",
        "# Source: schema-routing.md",
        "---END FILE---",
        "",
        "---FILE: wiki/concepts/wrong-place.md---",
        "---",
        "type: source",
        "title: Wrong Place",
        "sources: [schema-routing.md]",
        "tags: []",
        "related: []",
        "---",
        "",
        "# Wrong Place",
        "---END FILE---",
      ].join("\n"),
    ]

    // 所有正文都被判定为来源摘要时，即使补写了活动日志，也不能视为成功。
    await expect(autoIngest(
      projectPath,
      `${projectPath}/raw/sources/schema-routing.md`,
      useWikiStore.getState().llmConfig,
    )).rejects.toThrow("未生成有效知识页面")

    expect(await fileExists(`${projectPath}/wiki/concepts/wrong-place.md`)).toBe(false)
    expect(await fileExists(`${projectPath}/.llm-wiki/ingest-cache.json`)).toBe(false)
    expect((await listIngestRuns(projectPath))[0].writeStatus).toBe("failed")
  })

  it("keeps source summaries distinct for same basenames in different source folders", async () => {
    ctx = { tmp: await createTempProject("ingest-duplicate-source-basenames") }
    const projectPath = ctx.tmp.path

    await writeFileRaw(`${projectPath}/schema.md`, "")
    await writeFileRaw(`${projectPath}/purpose.md`, "")
    await writeFileRaw(`${projectPath}/wiki/index.md`, "# Index\n")
    await writeFileRaw(`${projectPath}/wiki/overview.md`, "")
    await writeFileRaw(`${projectPath}/raw/sources/project-a/config.yaml`, "name: project-a\n")
    await writeFileRaw(`${projectPath}/raw/sources/project-b/config.yaml`, "name: project-b\n")

    useWikiStore.setState({
      project: {
        name: "t",
        path: projectPath,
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

    pendingResponses = [
      "analysis for project A",
      [
        "---FILE: wiki/concepts/project-a-config.md---",
        "---",
        'type: "concept"',
        'title: "Source: config.yaml"',
        'sources: ["config.yaml"]',
        "tags: []",
        "related: []",
        "---",
        "",
        "# Project A",
        "",
        "analysis for project A",
        "---END FILE---",
      ].join("\n"),
      "analysis for project B",
      [
        "---FILE: wiki/concepts/project-b-config.md---",
        "---",
        'type: "concept"',
        'title: "Source: config.yaml"',
        'sources: ["config.yaml"]',
        "tags: []",
        "related: []",
        "---",
        "",
        "# Project B",
        "",
        "analysis for project B",
        "---END FILE---",
      ].join("\n"),
    ]

    const cfg = useWikiStore.getState().llmConfig
    const firstWritten = await autoIngest(
      projectPath,
      `${projectPath}/raw/sources/project-a/config.yaml`,
      cfg,
    )
    const secondWritten = await autoIngest(
      projectPath,
      `${projectPath}/raw/sources/project-b/config.yaml`,
      cfg,
    )

    expect(firstWritten).toContain("wiki/concepts/project-a-config.md")
    expect(secondWritten).toContain("wiki/concepts/project-b-config.md")
    expect(await fileExists(`${projectPath}/wiki/sources/config.md`)).toBe(false)

    const projectA = await readFileRaw(`${projectPath}/wiki/concepts/project-a-config.md`)
    const projectB = await readFileRaw(`${projectPath}/wiki/concepts/project-b-config.md`)
    expect(projectA).toContain('sources: ["project-a/config.yaml"]')
    expect(projectA).toContain("analysis for project A")
    expect(projectB).toContain('sources: ["project-b/config.yaml"]')
    expect(projectB).toContain("analysis for project B")
  })

  it("does not write partial generation output after cancellation", async () => {
    ctx = { tmp: await createTempProject("ingest-cancel-generation") }
    const projectPath = ctx.tmp.path

    await writeFileRaw(`${projectPath}/schema.md`, "")
    await writeFileRaw(`${projectPath}/purpose.md`, "")
    await writeFileRaw(`${projectPath}/wiki/index.md`, "# Index\n")
    await writeFileRaw(`${projectPath}/wiki/overview.md`, "# Overview\n")
    await writeFileRaw(`${projectPath}/raw/sources/cancel.md`, "source")

    useWikiStore.setState({
      project: {
        name: "t",
        path: projectPath,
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

    const controller = new AbortController()
    pendingResponses = [
      "analysis",
      [
        "---FILE: wiki/concepts/partial.md---",
        "---",
        "type: concept",
        "title: Partial",
        "sources: [cancel.md]",
        "tags: []",
        "related: []",
        "---",
        "",
        "# Partial",
        "---END FILE---",
        "",
        "---REVIEW: missing-page | Partial follow-up---",
        "This should not be parsed.",
        "---END REVIEW---",
      ].join("\n"),
    ]
    afterStreamToken = (_callIndex, token) => {
      if (token.includes("---FILE:")) controller.abort()
    }

    await expect(
      autoIngest(
        projectPath,
        `${projectPath}/raw/sources/cancel.md`,
        useWikiStore.getState().llmConfig,
        controller.signal,
      ),
    ).rejects.toThrow(/Ingest cancelled/)

    expect(await fileExists(`${projectPath}/wiki/concepts/partial.md`)).toBe(false)
    expect(await fileExists(`${projectPath}/wiki/sources/cancel.md`)).toBe(false)
    expect(useReviewStore.getState().items).toHaveLength(0)
    expect(useActivityStore.getState().items[0]).toMatchObject({
      status: "error",
      detail: "Ingest cancelled",
    })
  })
})
