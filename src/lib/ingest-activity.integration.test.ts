/** 验证自动入库异常结束活动，并保留每次尝试的失败原因。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, realFs, writeFileRaw } from "@/test-helpers/fs-temp"

vi.mock("@/commands/fs", () => realFs)
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
vi.mock("./extract-source-images", async (importOriginal) => ({
  ...await importOriginal<typeof import("./extract-source-images")>(),
  extractAndSaveSourceImages: vi.fn(),
}))
vi.mock("./image-caption-pipeline", async (importOriginal) => ({
  ...await importOriginal<typeof import("./image-caption-pipeline")>(),
  captionMarkdownImages: vi.fn(),
}))

import { autoIngest } from "./ingest"
import { streamChat } from "./llm-client"
import { extractAndSaveSourceImages } from "./extract-source-images"
import { captionMarkdownImages } from "./image-caption-pipeline"
import { useWikiStore } from "@/stores/wiki-store"
import { useActivityStore } from "@/stores/activity-store"

let project: Awaited<ReturnType<typeof createTempProject>>
beforeEach(async () => {
  vi.resetAllMocks()
  project = await createTempProject("ingest-activity-errors")
  await writeFileRaw(`${project.path}/raw/sources/source.md`, "Architecture and component relationships.")
  useActivityStore.setState({ items: [] })
  useWikiStore.setState({
    project: { id: "activity", name: "activity", path: project.path }, outputLanguage: "English",
    multimodalConfig: { ...useWikiStore.getState().multimodalConfig, enabled: true, useMainLlm: true },
    mineruConfig: { ...useWikiStore.getState().mineruConfig, enabled: false },
    embeddingConfig: { ...useWikiStore.getState().embeddingConfig, enabled: false },
  })
  vi.mocked(extractAndSaveSourceImages).mockResolvedValue([{
    index: 1, page: 2, mimeType: "image/png", width: 10, height: 10, sha256: "image-hash",
    relPath: "media/source/diagram.png", absPath: `${project.path}/wiki/media/source/diagram.png`,
  }])
})
afterEach(async () => { await project.cleanup() })

describe("自动入库活动异常状态", () => {
  it.each(["callback", "throw"])("图片处理后正文分析失败时结束活动并显示原因，重试不残留转圈记录（%s）", async (failureMode) => {
    const error = new Error('HTTP 429: Too Many Requests — {"error":{"code":"1113","message":"余额不足或无可用资源包,请充值。"}}')
    vi.mocked(captionMarkdownImages).mockImplementation(async (_path, content, _config, options) => {
      options?.onProgress?.(35, 35)
      return { enrichedMarkdown: content, freshCaptions: 0, cachedCaptions: 0, failed: 35 }
    })
    vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
      expect(useActivityStore.getState().items[0].detail).toBe("Captioning images... 35/35")
      if (failureMode === "throw") throw error
      callbacks.onError(error)
    })
    const unrelatedId = useActivityStore.getState().addItem({ type: "query", title: "Other task", status: "running", detail: "Querying...", filesWritten: [] })
    const config = { ...useWikiStore.getState().llmConfig, model: "test", apiKey: "test", maxContextSize: 128000 }
    for (let attempt = 1; attempt <= 2; attempt++) {
      await expect(autoIngest(project.path, `${project.path}/raw/sources/source.md`, config)).rejects.toThrow(error.message)
      const items = useActivityStore.getState().items
      const attempts = items.filter((item) => item.type === "ingest")
      expect(attempts).toHaveLength(attempt)
      for (const item of attempts) {
        expect(item.status).toBe("error")
        expect(item.detail).toContain(error.message)
      }
      expect(items.find((item) => item.id === unrelatedId)?.status).toBe("running")
    }
  })

})
