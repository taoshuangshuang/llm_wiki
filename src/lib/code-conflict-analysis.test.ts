/** 验证从 Wiki 冲突到源码核验的完整输入输出，以及证据失效边界。 */
import { beforeEach, describe, expect, it, vi } from "vitest"
const files = vi.hoisted(() => new Map<string, string>())
vi.mock("@/commands/fs", () => ({
  fileExists: async (path: string) => files.has(path),
  readFile: async (path: string) => { if (!files.has(path)) throw new Error("文件缺失"); return files.get(path)! },
}))
vi.mock("@/commands/code-evidence", () => ({ collectCodeEvidence: vi.fn(), verifyCodeEvidence: vi.fn() }))
vi.mock("./project-schema", () => ({ loadProjectSchema: vi.fn() }))
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
const httpFetch = vi.hoisted(() => vi.fn<(url: string, init: RequestInit) => Promise<Response>>())
vi.mock("./tauri-fetch", async (importOriginal) => ({
  ...await importOriginal<typeof import("./tauri-fetch")>(),
  getHttpFetch: async () => httpFetch,
}))
import { collectCodeEvidence, verifyCodeEvidence } from "@/commands/code-evidence"
import { loadProjectSchema } from "./project-schema"
import { streamChat } from "./llm-client"
import { useWikiStore } from "@/stores/wiki-store"
import { contentRevision } from "./content-revision"
import { analyzeReviewCode } from "./code-conflict-analysis"
import { checkKnowledge } from "./review-checks/knowledge"

const catalog = '## Business Modules\n```json\n{"version":1,"modules":[{"id":"api","name":"API","description":"API范围","children":[{"id":"query","name":"查询","description":"查询范围"}]}]}\n```'
const markdown = '---\ntags: [module/query]\n---\n# 查询\n## 【待确认】规则差异\n一处说启用，一处说停用。\n'
const source = "class Engine {\n  boolean enabled() { return true; }\n}"
const config = { ...useWikiStore.getState().llmConfig, maxContextSize: 128000 }
let quote = "return true;"
let material: { id: string; path: string; revision: string; text: string; startLine: number; endLine: number }

beforeEach(async () => {
  vi.resetAllMocks()
  files.clear()
  quote = "return true;"
  files.set("/p/code-sources.json", JSON.stringify({ version: 1, moduleBindings: {
    api: { repository: "/repo/api" }, query: { paths: ["src/query"], pathsRepository: "/repo/api" },
  } }))
  files.set("/p/wiki/rules.md", markdown)
  vi.mocked(loadProjectSchema).mockResolvedValue(catalog)
  material = { id: "page", path: "wiki/rules.md", revision: await contentRevision(markdown), text: markdown, startLine: 1, endLine: markdown.split("\n").length }
  vi.mocked(collectCodeEvidence).mockResolvedValue({
    repository: "/repo/api", commit: "fixed-commit", branch: "current", dirty: true, configRevision: "config-v1", notes: [],
    evidence: [{ path: "src/query/Engine.java", revision: "sha256:code", startLine: 1, endLine: 3, text: source, via: "codegraph" }],
  })
  vi.mocked(verifyCodeEvidence).mockResolvedValue(true)
  vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
    const system = String(messages[0].content)
    const response = system.includes("规划源码检索词") ? { queries: ["Engine"] }
      : system.startsWith("根据文档主张") ? {
        status: "complete", summary: "当前实现返回 true，历史适用版本待确认。",
        findings: [{ description: "当前源码提供启用结果。", citations: [{ id: "code-0-0", quote }] }],
      } : { issues: [] }
    callbacks.onToken(JSON.stringify(response)); callbacks.onDone()
  })
})

async function review() {
  return checkKnowledge({
    materials: [material], llmConfig: config, outputLanguage: "Chinese", policy: "",
  })
}

async function reviewAndAnalyze() {
  const result = await review()
  for (const item of [...result.issues, ...result.pending ?? []]) {
    item.codeAnalysis = await analyzeReviewCode("/p", item, config)
  }
  return result
}

describe("冲突源码核验", () => {
  it("通过实际请求发送检索、继续取证和终局结论 Schema，降级后仍核对源码引用", async () => {
    const actual = await vi.importActual<typeof import("./llm-client")>("./llm-client")
    vi.mocked(streamChat).mockImplementation(actual.streamChat)
    const answer = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }] }))
    let analysisCalls = 0
    let rejectedStrict = false
    httpFetch.mockImplementation(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      const schema = body.response_format?.json_schema?.name
      if (schema === "code_conflict_queries") return answer({ queries: ["Engine"] })
      // 首轮严格 Schema 被拒一次，之后降级为普通 JSON。
      if (!rejectedStrict) {
        rejectedStrict = true
        // 先让首个分析请求被严格 Schema 拒绝，验证降级后仍能继续。
        if (schema) return new Response('{"error":{"message":"Unsupported parameter: response_format"}}', { status: 422 })
      }
      analysisCalls++
      // remainingSearches 归零即为终止轮，此时必须给出最终判断。
      const terminal = JSON.parse(String(body.messages[1].content)).remainingSearches === 0
        || schema === "code_conflict_result"
      if (terminal) return answer({
        status: "complete", summary: "源码直接返回 true。",
        findings: [{ description: "默认启用", citations: [{ id: "code-0-0", quote: "return true;" }] }],
      })
      return answer({ queries: [`Engine${analysisCalls}`] })
    })

    const result = await analyzeReviewCode("/p", {
      title: "规则差异", description: "是否启用", evidence: [material], affectedPages: [material.path],
    }, {
      ...config, provider: "custom", apiMode: "chat_completions", streamingEnabled: false,
      customEndpoint: "https://api.example.test/v1", apiKey: "", strictJsonSchema: true,
    })

    expect(result).toMatchObject({ status: "complete", findings: [{ citations: [{ quote: "return true;" }] }] })
    const bodies = httpFetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)))
    const names = bodies.map((body) => body.response_format?.json_schema?.name)
    expect(names[0]).toBe("code_conflict_queries")
    // 终止轮使用不含检索字段的结论 Schema。
    expect(names[names.length - 1]).toBe("code_conflict_result")
    const finalSchema = bodies[bodies.length - 1]!.response_format.json_schema
    expect(finalSchema).toMatchObject({ strict: true, schema: { required: ["status", "summary", "findings"] } })
    // 降级后不再携带 promptSuffix。
    const degraded = bodies.find((body) => body.response_format === undefined)!
    expect(degraded.messages[0].content).not.toContain("只做其中一个判断")
    expect(new Set(names.filter(Boolean)).size).toBeGreaterThan(1)
  })

  it("继续检索时模型把未使用字段填成空数组或空字符串，仍视为只做了检索", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    let continued = false
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (continued || !String(messages[0].content).startsWith("根据文档主张")) return respond(...args)
      continued = true
      callbacks.onToken(JSON.stringify({ queries: ["EngineImpl"], status: null, summary: "", findings: [] }))
      callbacks.onDone()
    })

    const result = await reviewAndAnalyze()

    expect(result.pending?.[0].codeAnalysis?.status).toBe("complete")
    expect(collectCodeEvidence).toHaveBeenNthCalledWith(2, "/p", "/repo/api", ["EngineImpl"], ["src/query"], expect.any(Number), expect.any(Object))
  })

  it("续读已截断的符号时按行区间重新取证，而不是重复同一符号", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    let continued = false
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!String(messages[0].content).startsWith("根据文档主张")) return respond(...args)
      if (continued) return respond(...args)
      continued = true
      callbacks.onToken(JSON.stringify({
        queries: null, explore: null, grep: null,
        reads: [{ path: "src/query/Engine.java", offset: 120, limit: 80 }], status: null, summary: null, findings: [],
      }))
      callbacks.onDone()
    })

    const result = await reviewAndAnalyze()

    expect(result.pending?.[0].codeAnalysis?.status).toBe("complete")
    const options = vi.mocked(collectCodeEvidence).mock.calls[1][5]
    expect(options?.reads).toEqual([{ path: "src/query/Engine.java", offset: 120, limit: 80 }])
  })

  it("自然语言主张与文本模式随检索一起下发，不再只接受符号名", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (String(messages[0].content).includes("规划源码检索词")) {
        callbacks.onToken(JSON.stringify({
          queries: ["Engine"], explore: ["子实体同名属性标签合并"], grep: ["tag.merge-mode", "@Transactional"],
        }))
      } else return respond(...args)
      callbacks.onDone()
    })

    await reviewAndAnalyze()

    expect(vi.mocked(collectCodeEvidence).mock.calls[0][5]).toMatchObject({
      explore: ["子实体同名属性标签合并"], grepPatterns: ["tag.merge-mode", "@Transactional"],
    })
  })

  it("续读允许任意授权源码路径，非源码路径仍被后端拒绝", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    // 始终请求未取证过的路径；两轮都无可推进的检索后按证据不足结束。
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!String(messages[0].content).startsWith("根据文档主张")) return respond(...args)
      callbacks.onToken(JSON.stringify({
        queries: null, explore: null, grep: null,
        reads: [{ path: "src/secret/Key.java", offset: 1, limit: 100 }], status: null, summary: null, findings: [],
      }))
      callbacks.onDone()
    })

    const result = await reviewAndAnalyze()

    // 路径在授权仓库内即可请求读取；是否属于源码由 Rust 端校验。
    expect(vi.mocked(collectCodeEvidence).mock.calls[1][5]?.reads)
      .toEqual([{ path: "src/secret/Key.java", offset: 1, limit: 100 }])
    expect(result.pending?.[0].codeAnalysis).toBeDefined()
  })

  it("还有检索轮次时直接返回证据不足，先要求继续检索而不是当作结论", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    const analyses: { retry?: { instruction: string } }[] = []
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!String(messages[0].content).startsWith("根据文档主张")) return respond(...args)
      const input = JSON.parse(String(messages[1].content))
      analyses.push(input)
      // 第一轮就宣称证据不足；被纠正后才真正继续检索。
      if (analyses.length === 1) {
        callbacks.onToken(JSON.stringify({ queries: null, status: "inconclusive", summary: "片段不足以判定。", findings: [] }))
        callbacks.onDone()
        return
      }
      if (analyses.length === 2) {
        callbacks.onToken(JSON.stringify({ queries: ["EngineImpl"], status: null, summary: null, findings: [] }))
        callbacks.onDone()
        return
      }
      callbacks.onToken(JSON.stringify({
        status: "complete", summary: "当前实现返回 true。",
        findings: [{ description: "当前源码提供启用结果。", citations: [{ id: "code-0-0", quote: "return true;" }] }],
      }))
      callbacks.onDone()
    })

    const result = await reviewAndAnalyze()

    // 第一次「证据不足」被要求先检索；拿到补充证据后才接受结论。
    expect(analyses[1].retry?.instruction).toContain("检索轮次尚未用完")
    expect(collectCodeEvidence).toHaveBeenNthCalledWith(2, "/p", "/repo/api", ["EngineImpl"], ["src/query"], expect.any(Number), expect.any(Object))
    expect(result.pending?.[0].codeAnalysis).toMatchObject({ status: "complete" })
  })

  it("纠正后仍坚持证据不足时按真实结论结束，不无限重试", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    let analyses = 0
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!String(messages[0].content).startsWith("根据文档主张")) return respond(...args)
      analyses++
      callbacks.onToken(JSON.stringify({ queries: null, status: "inconclusive", summary: "所有相关实现均已覆盖，仍无法判定。", findings: [] }))
      callbacks.onDone()
    })

    const result = await reviewAndAnalyze()

    expect(analyses).toBe(2)
    expect(result.pending?.[0].codeAnalysis).toMatchObject({ status: "inconclusive", summary: "所有相关实现均已覆盖，仍无法判定。" })
  })

  it("继续检索时同时给出结论内容仍然拒绝合并响应", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!String(messages[0].content).startsWith("根据文档主张")) return respond(...args)
      callbacks.onToken(JSON.stringify({
        queries: ["EngineImpl"], status: "complete", summary: "已确认", findings: [],
      }))
      callbacks.onDone()
    })

    const result = await reviewAndAnalyze()

    expect(result.pending?.[0].codeAnalysis).toMatchObject({
      status: "failed", summary: "源码核验响应同时包含继续检索和最终结论",
    })
  })

  it("模型反复请求同一批已检索符号时按证据不足结束，已读片段仍保留", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!String(messages[0].content).startsWith("根据文档主张")) return respond(...args)
      // 第二轮起重复返回第一轮已查过的符号，不会产生新证据。
      callbacks.onToken(JSON.stringify({ queries: ["Engine"], status: null, summary: null, findings: [] }))
      callbacks.onDone()
    })

    const result = await reviewAndAnalyze()

    expect(result.pending?.[0].codeAnalysis).toMatchObject({
      status: "inconclusive",
      summary: expect.stringContaining("无法查到足以判定的实现"),
    })
    expect(result.pending?.[0].codeAnalysis?.evidence).toHaveLength(1)
    // 第一次请求后已检索 Engine，重试仍返回同一符号，不再发起第三轮检索。
    expect(collectCodeEvidence).toHaveBeenCalledTimes(1)
  })

  it("累计证据挤占输出空间时停止继续检索，要求模型在已有片段内给结论", async () => {
    vi.mocked(collectCodeEvidence).mockResolvedValue({
      repository: "/repo/api", commit: "fixed-commit", branch: "current", dirty: true, configRevision: "config-v1",
      notes: ["已达到本次源码证据预算"],
      evidence: [{ path: "src/query/Engine.java", revision: "sha256:code", startLine: 1, endLine: 3, text: "x".repeat(9_500), via: "codegraph" }],
    })
    const respond = vi.mocked(streamChat).getMockImplementation()!
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!String(messages[0].content).startsWith("根据文档主张")) return respond(...args)
      const input = JSON.parse(String(messages[1].content))
      // 小上下文里证据已占满空间：不再提供检索联合 Schema，结论只能基于已读片段。
      expect(input.budgetExhausted).toBe(true)
      callbacks.onToken(JSON.stringify({
        status: "inconclusive", summary: "已读片段只能证明当前返回值，无法判定历史版本。", findings: [],
      }))
      callbacks.onDone()
    })

    const result = await checkKnowledge({ materials: [material], llmConfig: { ...config, maxContextSize: 40_000 }, outputLanguage: "Chinese", policy: "" })
    const item = [...result.issues, ...result.pending ?? []][0]
    item.codeAnalysis = await analyzeReviewCode("/p", item, { ...config, maxContextSize: 40_000 })

    expect(item.codeAnalysis).toMatchObject({
      status: "inconclusive", summary: "已读片段只能证明当前返回值，无法判定历史版本。",
    })
    expect(collectCodeEvidence).toHaveBeenCalledTimes(1)
    const analysisRequest = vi.mocked(streamChat).mock.calls.find(([, messages]) => String(messages[0].content).startsWith("根据文档主张"))!
    expect(analysisRequest[4]?.structuredOutput?.name).toBe("code_conflict_result")
  })

  it("普通冲突通过适用范围复核后保留人工事项，默认不核验源码", async () => {
    const text = '---\ntags: [module/query]\n---\n一处说启用。\n一处说停用。'
    files.set("/p/wiki/rules.md", text)
    material = { ...material, revision: await contentRevision(text), text, endLine: text.split("\n").length }
    const original = vi.mocked(streamChat).getMockImplementation()!
    vi.mocked(streamChat).mockImplementation(async (config, messages, callbacks, signal, overrides) => {
      const system = String(messages[0].content)
      if (system.startsWith("你是知识库后台审阅器")) callbacks.onToken(JSON.stringify({ issues: [{
        type: "contradiction", title: "规则冲突", description: "同一条件下结论相反",
        evidence: [{ id: "page", quote: "一处说启用。" }, { id: "page", quote: "一处说停用。" }],
      }] }))
      else if (system.startsWith("你是事实适用范围复核器")) callbacks.onToken(JSON.stringify({
        decision: "conflict", reason: "同一规则下分别要求启用和停用",
      }))
      else return original(config, messages, callbacks, signal, overrides)
      callbacks.onDone()
    })
    const result = await review()
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0].codeAnalysis).toBeUndefined()
    expect(collectCodeEvidence).not.toHaveBeenCalled()
    expect(result.pending).toBeUndefined()
  })

  it("手动核验待确认段落使用继承仓库和子模块范围，保存源码与提交依据", async () => {
    const result = await reviewAndAnalyze()
    expect(result.status).toBe("complete")
    expect(result.pending).toHaveLength(1)
    expect(result.pending?.[0].codeAnalysis).toMatchObject({
      status: "complete",
      repositories: [{ repository: "/repo/api", commit: "fixed-commit", dirty: true }],
      findings: [{ citations: [{ id: "code-0-0", quote: "return true;" }] }],
    })
    expect(collectCodeEvidence).toHaveBeenCalledExactlyOnceWith("/p", "/repo/api", ["Engine"], ["src/query"], expect.any(Number), expect.any(Object))
    expect(verifyCodeEvidence).toHaveBeenCalledTimes(1)
    expect(result.issues).toEqual([])
  })

  it("无有效检索词时反馈错误，重试后只用合法且唯一的检索词", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    const plans = [["order by"], ["Engine", "group by", "Engine", "enabled"]]
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (!String(messages[0].content).includes("规划源码检索词")) return respond(...args)
      if (plans.length === 1) expect(JSON.parse(String(messages[1].content)).retry.error).toContain("源码检索规划为空")
      callbacks.onToken(JSON.stringify({ queries: plans.shift() }))
      callbacks.onDone()
    })
    const result = await reviewAndAnalyze()
    expect(plans).toHaveLength(0)
    expect(result.pending?.[0].codeAnalysis?.status).toBe("complete")
    expect(collectCodeEvidence).toHaveBeenCalledExactlyOnceWith("/p", "/repo/api", ["Engine", "enabled"], ["src/query"], expect.any(Number), expect.any(Object))
  })

  it("模型根据第一轮证据选择继续查实现", async () => {
    const respond = vi.mocked(streamChat).getMockImplementation()!
    let continued = false
    vi.mocked(streamChat).mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (continued || !String(messages[0].content).startsWith("根据文档主张")) return respond(...args)
      expect(JSON.parse(String(messages[1].content)).evidence).toHaveLength(1)
      continued = true
      callbacks.onToken(JSON.stringify({ queries: ["EngineImpl"] }))
      callbacks.onDone()
    })

    const result = await reviewAndAnalyze()

    expect(result.pending?.[0].codeAnalysis?.status).toBe("complete")
    expect(collectCodeEvidence).toHaveBeenNthCalledWith(2, "/p", "/repo/api", ["EngineImpl"], ["src/query"], expect.any(Number), expect.any(Object))
  })

  it("仓库检索超时后审阅完成，保留人工审阅项和超时备注", async () => {
    vi.mocked(collectCodeEvidence).mockRejectedValue(new Error("源码取证超时"))

    const result = await reviewAndAnalyze()

    expect(result.status).toBe("complete")
    expect(result.pending?.[0].codeAnalysis).toMatchObject({
      status: "inconclusive", summary: "源码核验超时，请人工审阅。",
    })
  })

  it("三分钟截止后返回人工审阅，保留此前取得的片段", async () => {
    vi.useFakeTimers()
    try {
      const respond = vi.mocked(streamChat).getMockImplementation()!
      let notifyModelStarted!: () => void
      const modelStarted = new Promise<void>((resolve) => { notifyModelStarted = resolve })
      vi.mocked(streamChat).mockImplementation(async (...args) => {
        if (!String(args[1][0].content).startsWith("根据文档主张")) return respond(...args)
        notifyModelStarted()
        return new Promise<void>(() => {})
      })
      const pending = reviewAndAnalyze()
      await modelStarted
      await vi.advanceTimersByTimeAsync(299_999)
      let completed = false
      void pending.then(() => { completed = true })
      await Promise.resolve()
      expect(completed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const result = await pending

      expect(result.status).toBe("complete")
      expect(result.pending?.[0].codeAnalysis).toMatchObject({
        status: "inconclusive", summary: "源码核验超时，请人工审阅。",
      })
      expect(result.pending?.[0].codeAnalysis?.evidence).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("全部源码取证请求失败时保留执行失败", async () => {
    vi.mocked(collectCodeEvidence).mockRejectedValue(new Error("仓库读取失败"))

    const result = await reviewAndAnalyze()

    expect(result.pending?.[0].codeAnalysis).toMatchObject({ status: "failed", summary: expect.stringContaining("仓库读取失败") })
    expect(verifyCodeEvidence).not.toHaveBeenCalled()
  })

  it("模型引用不存在的代码时保留失败和已取证片段", async () => {
    quote = "return false;"
    const result = await reviewAndAnalyze()
    expect(result.pending?.[0].codeAnalysis).toMatchObject({ status: "failed", summary: "源码引用不在实际消费的证据内" })
    expect(result.pending?.[0].codeAnalysis?.evidence).toHaveLength(1)
    const requests = vi.mocked(streamChat).mock.calls.filter(([, messages]) => String(messages[0].content).startsWith("根据文档主张"))
    expect(requests).toHaveLength(2)
    expect(JSON.parse(String(requests[1][1][1].content)).retry.error).toBe("源码引用不在实际消费的证据内")
  })

  it("核验期间源码变化时拒绝发布成功结论", async () => {
    vi.mocked(verifyCodeEvidence).mockResolvedValue(false)
    const result = await reviewAndAnalyze()
    expect(result.pending?.[0].codeAnalysis?.status).toBe("stale")
    expect(result.pending?.[0].codeAnalysis?.findings).toEqual([])
  })

  it("旧审阅项引文已过期时不启动检索或模型请求", async () => {
    files.set("/p/wiki/rules.md", markdown + "外部修改")
    const result = await analyzeReviewCode("/p", {
      title: "规则差异", description: "需确认",
      evidence: [{ path: material.path, revision: material.revision, text: "一处说启用", startLine: 6, endLine: 6 }],
    }, config)
    expect(result?.status).toBe("stale")
    expect(collectCodeEvidence).not.toHaveBeenCalled()
    expect(streamChat).not.toHaveBeenCalled()
  })

  it("未保存源码绑定时保留原审阅结果", async () => {
    files.delete("/p/code-sources.json")
    const result = await reviewAndAnalyze()
    expect(result.pending).toHaveLength(1)
    expect(result.pending?.[0].codeAnalysis).toBeUndefined()
    expect(collectCodeEvidence).not.toHaveBeenCalled()
  })
})
