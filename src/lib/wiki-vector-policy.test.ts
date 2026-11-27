import { describe, expect, it } from "vitest"
import { isWikiVectorPageId } from "./wiki-vector-policy"

describe("Wiki 向量索引文件范围", () => {
  it.each(["index", "nested/INDEX", "log", "overview", "schema", "purpose", "page-rules",
    "business-modules", "INGEST_PROMPTS", "AGENTS", "README", "config", "settings",
    "schema/types", "prompts/generate", "media/caption", ".llm-wiki/config", "nested/.cache/page"])
    ("跳过结构与配置文件 %s", (id) => expect(isWikiVectorPageId(id)).toBe(false))
  it.each(["concepts/领域schema公共配置", "cases/配置迁移失败", "interfaces/查询接口", "sources/原始说明"])
    ("保留知识正文 %s", (id) => expect(isWikiVectorPageId(id)).toBe(true))
})
