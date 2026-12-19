import { beforeEach, describe, expect, it, vi } from "vitest"
import { fileExists, readFile, compareAndWriteFile } from "@/commands/fs"
import { streamChat } from "@/lib/llm-client"
import { parseFrontmatter } from "@/lib/frontmatter"
import type { LlmConfig } from "@/stores/wiki-store"
import { createModuleTagWriter, refreshCachedModuleTags } from "./classification"

vi.mock("@/commands/fs", () => ({ readFile: vi.fn(), compareAndWriteFile: vi.fn(), fileExists: vi.fn(async () => true) }))
vi.mock("@/lib/llm-client", () => ({ streamChat: vi.fn() }))
const schema = '## Business Modules\n```json\n{"version":1,"modules":[{"id":"query","name":"查询","description":"查询知识"}]}\n```'
const config = { provider: "openai", model: "test" } as LlmConfig
const content = "---\ntitle: A\ntags: [SQL, module/old]\n---\n旧来源保留知识\n新增来源知识"

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(fileExists).mockImplementation(async (path) => !path.endsWith("/business-modules.md") && !path.endsWith("/page-rules.md"))
  vi.mocked(readFile).mockResolvedValue(schema)
  vi.mocked(compareAndWriteFile).mockResolvedValue(undefined)
  vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
    callbacks.onToken('{"moduleIds":["query"]}')
    callbacks.onDone()
  })
})

describe("最终写入前的模块分类", () => {
  it("分类请求明确下钻、父级回退与页面类型边界", async () => {
    await (await createModuleTagWriter("/p", config))(content)
    const system = String(vi.mocked(streamChat).mock.calls[0][1][0].content)
    expect(system).toContain("逐层检查")
    expect(system).toContain("所有子模块都无法承载")
    expect(system).toContain("页面类型")
    expect(system).toContain("不得同时选择同一路径上的父模块和子模块")
  })
  it("独立字典优先于旧 schema，分类输入不带页面写作规范", async () => {
    vi.mocked(fileExists).mockResolvedValue(true)
    vi.mocked(readFile).mockImplementation(async (path) => path.endsWith("business-modules.md")
      ? schema : "## Frontmatter\nUNRELATED_PAGE_RULE")
    const result = await (await createModuleTagWriter("/p", config))(content)
    expect(parseFrontmatter(result.content).frontmatter?.tags).toContain("module/query")
    expect(vi.mocked(streamChat).mock.calls[0][4]?.structuredOutput?.name).toBe("module_classification")
    expect(readFile).not.toHaveBeenCalledWith("/p/schema.md")
    expect(vi.mocked(streamChat).mock.calls[0][1][0].content).not.toContain("UNRELATED_PAGE_RULE")
  })

  it("独立字典非空但缺少章节时报告配置错误，不静默关闭分类", async () => {
    vi.mocked(fileExists).mockResolvedValue(true)
    vi.mocked(readFile).mockResolvedValue("malformed module configuration")
    const result = await (await createModuleTagWriter("/p", config))(content)
    expect(result.warnings[0]).toContain("配置无效")
    expect(parseFrontmatter(result.content).frontmatter?.tags).toContain("module/unclassified")
    expect(streamChat).not.toHaveBeenCalled()
  })

  it("分类完整最终正文，不把历史模块标签作为分类依据", async () => {
    const classify = await createModuleTagWriter("/p", config)
    const result = await classify(content)
    const [, messages] = vi.mocked(streamChat).mock.calls[0]
    expect(messages[0].content).toContain("description")
    expect(messages[1].content).toContain("旧来源保留知识")
    expect(messages[1].content).toContain("新增来源知识")
    expect(messages[1].content).not.toContain("module/old")
    expect(parseFrontmatter(result.content).frontmatter?.tags).toEqual(["SQL", "module/query"])
  })
  it("分类遵守入库思考设置，不继承聊天的深度思考", async () => {
    const classify = await createModuleTagWriter("/p", {
      ...config, reasoning: { mode: "max" }, ingestReasoning: { mode: "off" },
    })
    const result = await classify(content)
    expect(vi.mocked(streamChat).mock.calls[0][4]?.reasoning).toEqual({ mode: "off" })
    expect(parseFrontmatter(result.content).body).toBe(parseFrontmatter(content).body)
    expect(parseFrontmatter(result.content).frontmatter?.tags).toEqual(["SQL", "module/query"])
  })
  it("未配置模块字典的项目完全保留原内容，不增加模型调用", async () => {
    vi.mocked(readFile).mockResolvedValue("## Page Types\n| concept | wiki/concepts |")
    const classify = await createModuleTagWriter("/p", config)
    expect(await classify(content)).toEqual({ content, warnings: [] })
    expect(streamChat).not.toHaveBeenCalled()
  })
  it("无效字典进入未分类，并报告配置错误，不丢弃正文", async () => {
    vi.mocked(readFile).mockResolvedValue("## Business Modules\n```json\n{}\n```")
    const result = await (await createModuleTagWriter("/p", config))(content)
    expect(parseFrontmatter(result.content).frontmatter?.tags).toEqual(["SQL", "module/unclassified"])
    expect(result.content).toContain("旧来源保留知识")
    expect(result.warnings[0]).toContain("配置无效")
    expect(streamChat).not.toHaveBeenCalled()
  })
  it.each(["invalid json", '{"moduleIds":["invented"]}', '{"moduleIds":[]}'])(
    "不能归类时替换旧业务标签为未分类：%s", async (response) => {
      vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
        callbacks.onToken(response); callbacks.onDone()
      })
      const result = await (await createModuleTagWriter("/p", config))(content)
      expect(parseFrontmatter(result.content).frontmatter?.tags).toEqual(["SQL", "module/unclassified"])
      expect(result.content).toContain("新增来源知识")
    },
  )
  it("分类协议错误反馈给模型，忽略修复结果中的未知模块", async () => {
    vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken('{"moduleIds":"query"}')
      callbacks.onDone()
    }).mockImplementationOnce(async (_config, messages, callbacks) => {
      expect(JSON.parse(String(messages[1].content)).retry.error).toContain("moduleIds 字符串数组")
      callbacks.onToken('{"moduleIds":["invented","query"]}')
      callbacks.onDone()
    })

    const result = await (await createModuleTagWriter("/p", { ...config, strictJsonSchema: true }))(content)
    expect(parseFrontmatter(result.content).frontmatter?.tags).toEqual(["SQL", "module/query"])
    expect(result.warnings).toEqual([expect.stringContaining("invented")])
    expect(streamChat).toHaveBeenCalledTimes(2)
    for (const call of vi.mocked(streamChat).mock.calls) expect(call[4]?.structuredOutput?.name).toBe("module_classification")
  })
  it("取消时不转为未分类，不继续保存页面", async () => {
    const controller = new AbortController()
    vi.mocked(streamChat).mockImplementation(async () => { controller.abort() })
    const classify = await createModuleTagWriter("/p", config, controller.signal)
    await expect(classify(content)).rejects.toThrow()
    expect(compareAndWriteFile).not.toHaveBeenCalled()
  })
  it("网络失败时保留正文，进入未分类并提供告警", async () => {
    vi.mocked(streamChat).mockRejectedValue(new Error("network unavailable"))
    const result = await (await createModuleTagWriter("/p", config))(content)
    expect(parseFrontmatter(result.content).frontmatter?.tags).toEqual(["SQL", "module/unclassified"])
    expect(result.content).toContain("新增来源知识")
    expect(result.warnings[0]).toContain("network unavailable")
  })
  it("未启用字典的缓存命中不读取页面或调用模型", async () => {
    vi.mocked(readFile).mockResolvedValue("# Wiki Schema")
    expect(await refreshCachedModuleTags("/p", ["wiki/concepts/a.md"], config)).toEqual({ updated: 0, warnings: [] })
    expect(readFile).toHaveBeenCalledTimes(1)
    expect(streamChat).not.toHaveBeenCalled()
  })
  it("缓存命中保留有效模块，既不调用模型也不提交维护", async () => {
    vi.mocked(readFile).mockImplementation(async path => path.endsWith("schema.md") ? schema : content.replace("module/old", "module/query"))
    expect(await refreshCachedModuleTags("/p", ["wiki/concepts/a.md"], config)).toEqual({ updated: 0, warnings: [] })
    expect(streamChat).not.toHaveBeenCalled()
    expect(compareAndWriteFile).not.toHaveBeenCalled()
  })
  it("缓存命中补齐失效分类，跳过系统索引且只写入合法项目路径", async () => {
    vi.mocked(readFile).mockImplementation(async (path) => path.endsWith("schema.md") ? schema : content)
    const result = await refreshCachedModuleTags("/p", ["wiki/concepts/a.md", "wiki/index.md", "wiki/../outside.md"], config)
    expect(result.updated).toBe(1)
    expect(compareAndWriteFile).toHaveBeenCalledTimes(1)
    expect(vi.mocked(compareAndWriteFile).mock.calls[0][1]).toBe("wiki/concepts/a.md")
    expect(vi.mocked(compareAndWriteFile).mock.calls[0][3]).not.toContain("module/old")
  })
})
