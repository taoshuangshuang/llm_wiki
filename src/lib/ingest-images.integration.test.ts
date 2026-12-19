import { isGenerationPrompt } from "@/test-helpers/ingest-stage"
import { referenceContextFromFiles } from "@/test-helpers/reference-context"
/** 从真实入库、缓存命中和会话写入验证：来源原图留存，知识页只展示选用的配图。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string, args) => command === "wiki_reference_context" ? referenceContextFromFiles(args) : command === "retrieve_evidence" ? { status: "disabled", evidence: [], targetResults: [], execution: {} } : undefined) }))
vi.mock("@/commands/fs", () => ({
  ...realFs,
  readFileAsBase64: vi.fn(async (path: string) => ({
    base64: Buffer.from(path.slice(path.lastIndexOf("/") + 1)).toString("base64"), mimeType: "image/png",
  })),
}))
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
vi.mock("./extract-source-images", async (importOriginal) => ({
  ...await importOriginal<typeof import("./extract-source-images")>(),
  extractAndSaveSourceImages: vi.fn(),
}))
vi.mock("./image-caption-pipeline", async (importOriginal) => ({
  ...await importOriginal<typeof import("./image-caption-pipeline")>(),
  captionMarkdownImages: vi.fn(async (_path, enrichedMarkdown: string) => ({
    enrichedMarkdown, freshCaptions: 0, cachedCaptions: 0, failed: 0,
  })),
  loadCaptionCache: vi.fn(async () => new Map([["image-hash", "架构示意图"]])),
}))
vi.mock("./ingest-acceptance", () => ({
  runIngestAcceptance: vi.fn(async () => ({ report: { status: "clear", rounds: [] }, reviews: [] })),
}))

import { autoIngest } from "./ingest"
import { listIngestDocuments } from "./ingest-document"
import { captionMarkdownImages } from "./image-caption-pipeline"
import { streamChat } from "./llm-client"
import { buildImageMarkdownSection, extractAndSaveSourceImages } from "./extract-source-images"
import { useWikiStore } from "@/stores/wiki-store"

let project: Awaited<ReturnType<typeof createTempProject>>
let generationCalls = 0
let selectedImage = ""
const legacy = "---\ntype: source\nsources: [source.md]\n---\n# 已有导读\n保留人工整理的内容。"
const pagePath = "wiki/concepts/architecture.md"

beforeEach(async () => {
  vi.clearAllMocks()
  generationCalls = 0
  selectedImage = ""
  project = await createTempProject("ingest-images-without-summary")
  await writeFileRaw(`${project.path}/raw/sources/source.md`, "Architecture and component relationships.")
  await writeFileRaw(`${project.path}/wiki/sources/source.md`, legacy)
  useWikiStore.setState({
    project: { id: "images", name: "images", path: project.path }, outputLanguage: "English",
    multimodalConfig: { ...useWikiStore.getState().multimodalConfig, enabled: true, useMainLlm: true },
    mineruConfig: { ...useWikiStore.getState().mineruConfig, enabled: false },
    embeddingConfig: { ...useWikiStore.getState().embeddingConfig, enabled: false },
  })
  vi.mocked(extractAndSaveSourceImages).mockResolvedValue([{
    index: 1, page: 2, mimeType: "image/png", width: 10, height: 10, sha256: "image-hash",
    relPath: "media/source/diagram.png", absPath: `${project.path}/wiki/media/source/diagram.png`,
  }])
  vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
    const system = String(messages[0].content)
    const generation = isGenerationPrompt(system)
    if (generation) generationCalls++
    callbacks.onToken(generation
      ? `---FILE: ${pagePath}---\n---\ntype: concept\ntitle: Architecture\nsources: [source.md]\n---\n# Architecture\nComponents and relationships.\n${selectedImage}\n---END FILE---\n---FILE: wiki/sources/source.md---\n---\ntype: source\n---\nObsolete summary output.\n---END FILE---`
      : "Architecture analysis.")
    callbacks.onDone()
  })
})

afterEach(async () => {
  vi.mocked(captionMarkdownImages).mockReset()
  await project.cleanup()
})

describe("移除来源摘要后的配图契约", () => {
  it("同一 PDF 重试时复用原分块和图注，只生成未完成的子块", async () => {
    const source = `${project.path}/raw/sources/source.pdf`
    await writeFileRaw(source, [
      "## Page 1", "First page prose. ".repeat(740),
      "## Page 2", "Second page prose. ".repeat(740),
    ].join("\n\n"))
    const config = { ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize: 128000 }
    const caption = vi.mocked(captionMarkdownImages)
    caption.mockImplementationOnce(async (_path, text) => ({
      enrichedMarkdown: text.replace("![](", "![原始图注]("), freshCaptions: 1, cachedCaptions: 0, failed: 0,
    })).mockImplementationOnce(async (_path, text) => ({
      enrichedMarkdown: text.replace("![](", "![重试生成的不同图注]("), freshCaptions: 1, cachedCaptions: 0, failed: 0,
    }))
    const model = vi.mocked(streamChat)
    const respond = model.getMockImplementation()!
    let failSecondChunk = true
    model.mockImplementation(async (...args) => {
      const [, messages, callbacks] = args
      if (failSecondChunk && isGenerationPrompt(String(messages[0].content)) && JSON.stringify(messages).includes("Second page prose.")) {
        callbacks.onError?.(new Error("模拟第二块生成失败"))
        return
      }
      await respond(...args)
    })

    await expect(autoIngest(project.path, source, config)).rejects.toThrow("模拟第二块生成失败")
    const [firstPlan] = await listIngestDocuments(project.path)
    expect(firstPlan.chunks).toHaveLength(2)
    expect(firstPlan.chunks[1].main).toContain("原始图注")
    failSecondChunk = false
    model.mockClear()

    await autoIngest(project.path, source, config)

    const plans = await listIngestDocuments(project.path)
    expect(plans.map((plan) => plan.documentRunId)).toEqual([firstPlan.documentRunId])
    expect(caption).toHaveBeenCalledTimes(1)
    const generationInputs = model.mock.calls.filter(([, messages]) => isGenerationPrompt(String(messages[0].content)))
    expect(generationInputs).toHaveLength(1)
    expect(JSON.stringify(generationInputs[0][1])).toContain("原始图注")
  })

  it("PDF 已定位的图片随对应正文分块，已有引用只保留一次", async () => {
    const source = `${project.path}/raw/sources/source.pdf`
    const firstImage = "media/source/first.png"
    const secondImage = "media/source/second.png"
    await writeFileRaw(source, [
      "## Page 1", "## First section", "First page prose. ".repeat(740), `![Existing](${firstImage})`,
      "## Page 2", "## Second section", "Second page prose. ".repeat(740), "After second image.",
    ].join("\n\n"))
    vi.mocked(extractAndSaveSourceImages).mockResolvedValue([firstImage, secondImage].map((relPath, index) => ({
      index: index + 1, page: index + 1, pdfBeforeLine: 4, relPath, absPath: `${project.path}/wiki/${relPath}`,
      mimeType: "image/png", width: 10, height: 10, sha256: `image-${index}`,
    })))
    const config = { ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize: 128000 }

    await autoIngest(project.path, source, config)

    const chunkRequests = vi.mocked(streamChat).mock.calls
      .map(([, messages]) => messages[1]?.content)
      .filter((content) => Array.isArray(content) && content[0]?.type === "text" && content[0].text.includes('"chunk":'))
    const chunkInputs = chunkRequests.map((content) => {
      if (!Array.isArray(content) || content[0]?.type !== "text") throw new Error("Missing chunk input")
      return JSON.parse(content[0].text).chunk.main as string
    })
    expect(chunkRequests.map((content) => Array.isArray(content) && content
      .flatMap((block) => block.type === "image" ? [Buffer.from(block.dataBase64, "base64").toString()] : [])))
      .toEqual([["first.png"], ["second.png"]])
    expect(chunkInputs).toHaveLength(2)
    expect(chunkInputs[0]).toContain("First page prose.")
    expect(chunkInputs[0]).toContain(`![Existing](${firstImage})`)
    expect(chunkInputs[0].split(firstImage)).toHaveLength(2)
    expect(chunkInputs[0]).not.toContain(secondImage)
    expect(chunkInputs[1]).toContain("Second page prose.")
    expect(chunkInputs[1]).toContain(secondImage)
    expect(chunkInputs[1].indexOf(secondImage)).toBeLessThan(chunkInputs[1].indexOf("After second image."))
    expect(chunkInputs[1]).not.toContain("Referenced Local Images")
    const generationPolicies = vi.mocked(streamChat).mock.calls
      .map(([, messages]) => String(messages[0].content))
      .filter(isGenerationPrompt)
    expect(generationPolicies).toHaveLength(2)
    for (const policy of generationPolicies) {
      expect(policy).toContain("Markdown 表格和代码块")
      expect(policy).toContain("保留原 Markdown 图片路径")
    }
  })

  it("PDF 附图请求失败时重试同一份文字分析", async () => {
    const source = `${project.path}/raw/sources/source.pdf`
    await writeFileRaw(source, "## Page 2\n\nArchitecture and component relationships.")
    const config = { ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize: 128000 }
    vi.mocked(streamChat).mockImplementationOnce(async (_config, messages, callbacks) => {
      expect(Array.isArray(messages[1].content)).toBe(true)
      callbacks.onToken("Discard this partial analysis.")
      callbacks.onError?.(new Error("Image request rejected"))
    })

    await autoIngest(project.path, source, config)

    const [, messages] = vi.mocked(streamChat).mock.calls[1]
    expect(typeof messages[1].content).toBe("string")
    expect(messages[1].content).toContain("media/source/diagram.png")
    expect(JSON.stringify(vi.mocked(streamChat).mock.calls[2][1])).not.toContain("Discard this partial analysis.")
  })

  it("PDF 图片页码无法匹配正文时保留文末引用", async () => {
    const source = `${project.path}/raw/sources/source.pdf`
    await writeFileRaw(source, "## Page 1\n\nArchitecture and component relationships.")
    const config = { ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize: 128000 }

    await autoIngest(project.path, source, config)

    expect(vi.mocked(captionMarkdownImages).mock.calls[0]?.[1]).toContain(
      "## Referenced Local Images\n\n![](media/source/diagram.png)",
    )
  })

  it("首次入库和复导都只保留模型在正文选用的图片", async () => {
    const config = { ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize: 128000 }
    const source = `${project.path}/raw/sources/source.md`
    selectedImage = "![相关架构图](../media/source/diagram.png)"
    await writeFileRaw(`${project.path}/wiki/media/source/diagram.png`, "原图资源")
    await autoIngest(project.path, source, config)
    const first = await readFileRaw(`${project.path}/${pagePath}`)
    expect(first).toContain("../media/source/diagram.png")
    expect(first).toContain("相关架构图")
    expect(first).not.toContain("来源配图")
    expect(await readFileRaw(`${project.path}/wiki/sources/source.md`)).toBe(legacy)

    // 相同来源复导不重新生成页面。
    await autoIngest(project.path, source, config)
    expect(generationCalls).toBe(1)
    expect(await readFileRaw(`${project.path}/${pagePath}`)).toBe(first)

  })
  it("将来源站内链接展开，落盘时去掉新增的失效图片引用", async () => {
    const config = { ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize: 128000 }
    const source = `${project.path}/raw/sources/source.md`
    const sourceText = "---\nsourceConfluenceUrl: https://wiki.example.com/pages/viewpage.action?pageId=1\n---\nArchitecture and component relationships. [配置](/pages/viewpage.action?pageId=2#section)\n"
    await writeFileRaw(source, sourceText)
    selectedImage = "![流程图](media/imeta/missing.png)\n\n`![示例](media/imeta/example.png)`"

    await autoIngest(project.path, source, config)

    const generated = await readFileRaw(`${project.path}/${pagePath}`)
    expect(generated).toContain("流程图")
    expect(generated).not.toContain("media/imeta/missing.png")
    expect(generated).toContain("`![示例](media/imeta/example.png)`")
    expect(vi.mocked(streamChat).mock.calls.some(([, messages]) =>
      JSON.stringify(messages).includes("https://wiki.example.com/pages/viewpage.action?pageId=2#section"),
    )).toBe(true)
    expect(await readFileRaw(source)).toBe(sourceText)
  })
  it("QuerySchema 类长文提取多张图片，首导不追加，缓存复导仅清理可确认的旧配图区", async () => {
    const config = { ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize: 128000 }
    const source = `${project.path}/raw/sources/source.md`
    const images = Array.from({ length: 25 }, (_, j) => ({
      index: j + 1, page: j + 1, mimeType: "image/png", width: 10, height: 10, sha256: j === 0 ? "image-hash" : `asset-${j + 1}`,
      relPath: `media/source/img-${j + 1}.png`, absPath: `${project.path}/wiki/media/source/img-${j + 1}.png`,
    }))
    vi.mocked(extractAndSaveSourceImages).mockResolvedValue(images)
    selectedImage = "![动态条件关系图](../media/source/img-24.png)"
    for (const image of images) await writeFileRaw(image.absPath, "原图资源")
    await autoIngest(project.path, source, config)
    const path = `${project.path}/${pagePath}`
    const generated = await readFileRaw(path)
    expect(generated).toContain(selectedImage)
    expect(generated).not.toContain("来源配图")
    expect(generated).not.toContain("img-1.png")

    const marker = "<!-- llm-wiki:embedded-images:source -->"
    const oldAppendix = buildImageMarkdownSection(images.filter((image) => image.index !== 24)
      .map((image) => ({ ...image, relPath: `../${image.relPath}` })), new Map([["image-hash", "架构示意图"]])).trim().replace("## Embedded Images", "## 来源配图：source.md")
    const manual = "## 来源配图：手工挑选\n\n![手工保留](../media/source/img-1.png)"
    const content = `${generated.trimEnd()}\n\n${marker}\n${oldAppendix}\n${marker}\n\n${manual}\n`
    await writeFileRaw(path, content)
    await autoIngest(project.path, source, config)
    const updated = await readFileRaw(path)
    expect(generationCalls).toBe(1)
    expect(updated).toContain(selectedImage)
    expect(updated).toContain(manual)
    expect(updated).not.toContain(marker)
    expect(updated).not.toContain("img-25.png")
    expect(await readFileRaw(images[24].absPath)).toBe("原图资源")
    await autoIngest(project.path, source, config)
    expect(await readFileRaw(path)).toBe(updated)
    expect(generationCalls).toBe(1)
  })

  it("复导保留标记内已有的手写说明和代码块中的标记示例", async () => {
    const config = { ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize: 128000 }
    const source = `${project.path}/raw/sources/source.md`
    await autoIngest(project.path, source, config)
    const path = `${project.path}/${pagePath}`
    const generated = (await readFileRaw(path)).trimEnd()
    const marker = "<!-- llm-wiki:embedded-images:source -->"
    const appendix = `${marker}\n## 来源配图：source.md\n\n### Page 2\n\n![](../media/source/diagram.png)\n${marker}`
    for (const suffix of [appendix.replace("### Page 2", "手写说明。\n\n### Page 2"), "```md\n" + appendix + "\n```"]) {
      await writeFileRaw(path, `${generated}\n\n${suffix}\n`)
      await autoIngest(project.path, source, config)
      expect(await readFileRaw(path)).toContain(suffix)
    }
  })

})
