import { describe, it, expect, beforeEach } from "vitest"
import {
  buildReviewSuggestionPrompt,
  buildAnalysisPrompt,
  buildChunkAnalysisSystemPrompt,
  buildGenerationPrompt,
  buildTruncatedFileRepairPrompt,
  buildPageMergeSystemPrompt,
  computeIngestGenerationMaxTokens,
  computeIngestAnalysisMaxTokens,
  computeIngestReviewMaxTokens,
  computeIngestSourceBudget,
  formatIngestWarningLogEntry,
  splitSourceIntoSemanticChunks,
} from "./ingest"
import { useWikiStore } from "@/stores/wiki-store"

beforeEach(() => {
  useWikiStore.getState().setOutputLanguage("auto")
})

describe("工单导入来源", () => {
  it("常规分析、分块分析和生成均以已确认的根因归并", () => {
    for (const prompt of [
      buildAnalysisPrompt("", ""),
      buildChunkAnalysisSystemPrompt("", "", "", ""),
      buildGenerationPrompt("", "", "", "202603.md"),
    ]) {
      expect(prompt).toContain("根因实质相同即可合并")
      expect(prompt).toContain("处理办法的差异按工单保留")
      expect(prompt).toContain("证据不足以确认共同根因")
    }
  })

  it("在分析、生成、截断修复和合并时保留案例对应的原始工单号", () => {
    expect(buildAnalysisPrompt("", "")).toContain("GXFW-132203 是工单号，1 是条目序号")
    expect(buildChunkAnalysisSystemPrompt("", "", "", "")).toContain("可用其继承的标题定位工单")
    expect(buildGenerationPrompt("", "", "", "202603.md")).toContain("（工单：原始工单号）")
    expect(buildTruncatedFileRepairPrompt([], "202603.md", {
      schema: "", purpose: "", analysis: "", sourceContext: "", maxContextSize: undefined,
    }).system).toContain("（工单：原始工单号）")
    expect(buildPageMergeSystemPrompt()).toContain("新增稿为同一案例提供可明确对应的工单号时，应补入正文")
  })

  it("跨条目、分块和旧页汇总同一问题的全部工单号", () => {
    expect(buildChunkAnalysisSystemPrompt("", "", "", "")).toContain("按根因累加全部已确认的工单号并去重")
    expect(buildGenerationPrompt("", "", "", "202603.md")).toContain("在该问题旁汇总全部对应工单号，去重后逐个列出")
    expect(buildPageMergeSystemPrompt()).toContain("已有工单号和新增工单号合并去重并全部保留")
  })
})

describe("buildAnalysisPrompt language directive", () => {
  it("injects the user's explicit language setting", () => {
    useWikiStore.getState().setOutputLanguage("Chinese")
    const prompt = buildAnalysisPrompt("purpose", "index", "english source content")
    expect(prompt).toContain("MANDATORY OUTPUT LANGUAGE: Chinese")
  })

  it("uses user setting even when source is in a different language", () => {
    useWikiStore.getState().setOutputLanguage("Japanese")
    const prompt = buildAnalysisPrompt("", "", "这段内容是中文")
    expect(prompt).toContain("MANDATORY OUTPUT LANGUAGE: Japanese")
    expect(prompt).not.toContain("OUTPUT LANGUAGE: Chinese")
  })

  it("auto mode falls back to detecting source content language", () => {
    useWikiStore.getState().setOutputLanguage("auto")
    const prompt = buildAnalysisPrompt("", "", "これは日本語の文章です")
    expect(prompt).toContain("MANDATORY OUTPUT LANGUAGE: Japanese")
  })

  it("auto mode with empty source defaults to English", () => {
    useWikiStore.getState().setOutputLanguage("auto")
    const prompt = buildAnalysisPrompt("", "", "")
    expect(prompt).toContain("MANDATORY OUTPUT LANGUAGE: English")
  })

  it("contains structural analysis sections", () => {
    const prompt = buildAnalysisPrompt("", "", "")
    expect(prompt).toContain("## 候选知识页面")
    expect(prompt).toContain("## 来源内部知识关系")
    expect(prompt).toContain("## 主要论点与发现")
    expect(prompt).toContain("## 建议")
  })

  it("requires claims to stay attached to their named subject", () => {
    const prompt = buildAnalysisPrompt("", "", "")
    expect(prompt).toContain("每条论断具体针对哪个具名主题")
    expect(prompt).toContain("论断、限制或评价转移给另一个主题")
  })

  it("applies a significance and canonical-name threshold to entities", () => {
    const prompt = buildAnalysisPrompt("", "", "")

    expect(prompt).toContain("独立成页必须有明确的主要用途")
    expect(prompt).toContain("独立阅读或复用价值")
    expect(prompt).toContain("有依据的相关事实保留在本次适当知识新稿中")
    expect(prompt).toContain("无法判断主要用途或匹配类型时")
    expect(prompt).toContain("Page-worthy: yes")
    expect(prompt).toContain("以源内容中的原始拼写为准")
    expect(prompt).toContain("绝不杜撰或按发音猜测名称")
    expect(prompt).not.toContain("central vs. peripheral")
  })

  it("injects the project schema so analysis can recommend custom-typed pages", () => {
    const schema = "## Page Types\n| goal | wiki/goals/ | Outcomes |\n| habit | wiki/habits/ | Behaviours |"
    const prompt = buildAnalysisPrompt("", "", "", schema)
    expect(prompt).toContain("## 项目页面规范")
    expect(prompt).toContain("wiki/goals/")
    // Recommendations guidance must mention schema-defined types
    expect(prompt).toContain("wiki/habits/")
  })

  it("常规上下文为空时也保留模板标题，不再包裹判空条件", () => {
    const prompt = buildAnalysisPrompt("", "", "")
    expect(prompt).toContain("## 项目页面规范")
    expect(prompt).not.toContain("{{#schema_context}}")
  })

  it("does not invent schema content not present in the source", () => {
    const prompt = buildAnalysisPrompt("", "", "", "| goal | wiki/goals/ | x |")
    expect(prompt).toContain("不用兜底掩盖证据不足")
  })
})

describe("ingest warning log formatting", () => {
  it("records all warnings with timestamp and source identity", () => {
    const entry = formatIngestWarningLogEntry(
      "book.pdf",
      ["FILE block was truncated", "Aggregate repair failed"],
      new Date("2026-06-30T01:02:03.000Z"),
    )

    expect(entry).toContain("## 2026-06-30T01:02:03.000Z | book.pdf")
    expect(entry).toContain("1. FILE block was truncated")
    expect(entry).toContain("2. Aggregate repair failed")
  })
})

describe("buildGenerationPrompt language directive", () => {
  it("injects the user's explicit language setting", () => {
    useWikiStore.getState().setOutputLanguage("Chinese")
    const prompt = buildGenerationPrompt("schema", "purpose", "index", "source.pdf")
    expect(prompt).toContain("MANDATORY OUTPUT LANGUAGE: Chinese")
  })

  it("honors Vietnamese setting", () => {
    useWikiStore.getState().setOutputLanguage("Vietnamese")
    const prompt = buildGenerationPrompt("", "", "", "file.pdf")
    expect(prompt).toContain("MANDATORY OUTPUT LANGUAGE: Vietnamese")
  })

  it("auto mode detects from source content", () => {
    useWikiStore.getState().setOutputLanguage("auto")
    const prompt = buildGenerationPrompt("", "", "", "file.pdf", undefined, "这是中文源文档内容")
    expect(prompt).toContain("MANDATORY OUTPUT LANGUAGE: Chinese")
  })

  it("includes the source filename in output instructions", () => {
    const prompt = buildGenerationPrompt("", "", "", "my-paper.pdf")
    expect(prompt).toContain("my-paper.pdf")
  })

  it("tells the model to keep generated filenames aligned with the output language", () => {
    useWikiStore.getState().setOutputLanguage("Chinese")
    const prompt = buildGenerationPrompt("", "", "", "source.pdf")

    expect(prompt).toContain("文件名依据输出语言下的标题生成")
    expect(prompt).toContain("中文、日文和韩文保留原文字")
  })

  it("preserves technical proper nouns instead of translating them into the output language", () => {
    useWikiStore.getState().setOutputLanguage("Chinese")
    const prompt = buildGenerationPrompt("", "", "", "source.pdf")

    expect(prompt).toContain("专有名称、代码标识、技术术语")
    expect(prompt).toContain("GPT-5")
    expect(prompt).toContain("Transformer")
    expect(prompt).toContain("规范原文")
    expect(prompt).toContain("路径不直接使用 URL、引用字符串或完整论文标题")
    // 完整语言规则只保留一处；专有名称和技术术语保留来源写法。
    expect(prompt).toContain("来源已有的通行译名")
    expect(prompt).not.toContain("No exceptions — not even for page names")
  })

  it("tells generation to preserve subject and source boundaries", () => {
    const prompt = buildGenerationPrompt("", "", "", "source.pdf")

    expect(prompt).toContain("论断、限制、评价和比较归属于来源明确描述的主题")
    expect(prompt).toContain("不能仅因共享术语而混写事实")
    expect(prompt).toContain("跨主题比较写清对象和来源")
  })

  it("requires standalone entity pages to establish identity without promoting incidental mentions", () => {
    const prompt = buildGenerationPrompt("", "", "", "source.pdf")

    expect(prompt).toContain("按分析中依据充分的 `Page-worthy: yes` 候选逐页写稿")
    expect(prompt).toContain("有依据但不单独成页的事实放在相关页面的章节")
    expect(prompt).toContain("实体或概念页先说明“是什么”")
    expect(prompt).not.toContain("stable, high-confidence public knowledge")
    expect(prompt).toContain("仅依据来源与项目规范组织新稿")
    expect(prompt).toContain("来源无法确认主体身份时，将相关事实纳入已有候选的适当章节")
    expect(prompt).toContain("沿用分析确认的标题和分工")
    expect(prompt).toContain("只根据 main 中的原文成页，auxiliary_context 仅用于理解上下文")
    expect(prompt).not.toMatch(/Final Global Digest|final_global_digest|chunk_analysis_notes/)
  })

  it("defers long-source entity significance decisions to the global digest", () => {
    const prompt = buildChunkAnalysisSystemPrompt("", "", "", "long source")
    const chunkStart = prompt.indexOf("## Chunk Analysis")
    const digestStart = prompt.indexOf("## Updated Global Digest")
    const entityRules = prompt.indexOf("候选知识页面处理规则：")

    expect(chunkStart).toBeGreaterThanOrEqual(0)
    expect(digestStart).toBeGreaterThan(chunkStart)
    expect(entityRules).toBeGreaterThan(digestStart)
    expect(prompt).toContain("仅凭当前分块无法确定用途或类型时")
    expect(prompt).toContain("合并同主题、同用途的候选")
    expect(prompt).toContain("支持分块")
    expect(prompt).toContain("Page-worthy: yes")
  })

  it("makes project schema routing authoritative over default entity and concept folders", () => {
    const prompt = buildGenerationPrompt(
      "Use wiki/people/ for people. Use wiki/technologies/ for technical methods.",
      "",
      "",
      "source.pdf",
    )
    expect(prompt).toContain("## 项目规范与页面分类")
    expect(prompt).toContain("类型边界以 schema 原文为准")
    expect(prompt).toContain("frontmatter type 与 FILE 目录保持一致")
    expect(prompt).toContain("Use wiki/people/ for people. Use wiki/technologies/ for technical methods.")
    expect(prompt).not.toContain("Entity pages in wiki/entities/ for key entities")
  })

  it("respects user setting regardless of source content language", () => {
    useWikiStore.getState().setOutputLanguage("English")
    const prompt = buildGenerationPrompt("", "", "", "x.pdf", undefined, "私は日本語の文章を書きます")
    expect(prompt).toContain("MANDATORY OUTPUT LANGUAGE: English")
    expect(prompt).not.toContain("OUTPUT LANGUAGE: Japanese")
  })
})

describe("analysis + generation prompt consistency", () => {
  // Both stages MUST declare the same target language — otherwise the wiki
  // files generated in stage 2 may disagree with the analysis from stage 1.
  it("both stages declare the same language for a given setting", () => {
    useWikiStore.getState().setOutputLanguage("Korean")
    const analysis = buildAnalysisPrompt("", "", "")
    const generation = buildGenerationPrompt("", "", "", "f.pdf")
    expect(analysis).toContain("MANDATORY OUTPUT LANGUAGE: Korean")
    expect(generation).toContain("MANDATORY OUTPUT LANGUAGE: Korean")
  })

  it("both stages in auto mode agree on detected language from source", () => {
    useWikiStore.getState().setOutputLanguage("auto")
    const korean = "이것은 한국어 문장입니다"
    const analysis = buildAnalysisPrompt("", "", korean)
    const generation = buildGenerationPrompt("", "", "", "f.pdf", undefined, korean)
    expect(analysis).toContain("MANDATORY OUTPUT LANGUAGE: Korean")
    expect(generation).toContain("MANDATORY OUTPUT LANGUAGE: Korean")
  })
})

describe("page merge prompt", () => {
  it("keeps comparisons attribution-exact instead of folding them into the main subject", () => {
    const prompt = buildPageMergeSystemPrompt()
    expect(prompt).toContain("输入只是内部材料容器，不代表修订版或相互竞争的版本")
    expect(prompt).toContain("任一输入都可能为了对比或交代背景而提及其他主题")
    expect(prompt).toContain("保持这些对比的归属精确无误")
    expect(prompt).toContain("不得将其混入关于主页面主题的论断中")
    expect(prompt).toContain("优先保持其分离")
    expect(prompt).toContain("仅当支持文件明确无歧义时，才将论断归属于真实的源文件名")
    expect(prompt).toContain("否则不得猜测")
    expect(prompt).toContain("绝不创建关于合并输入本身的对比章节/表格")
    expect(prompt).toContain("绝不杜撰 URL")
    expect(prompt).not.toContain("describe the same entity")
  })
})

describe("旧审阅模板兼容与搜索词规则移除", () => {
  it("旧审阅模板保留来源材料，不再注入搜索词生成规则", () => {
    const prompt = buildReviewSuggestionPrompt(
      "A private cognitive-analysis project",
      "- [[attention-filter]]",
      "internal-notes.md",
      "AF is the project's attention-filter signal.",
      "The pipeline dispatches AF events between internal modules.",
      "---FILE: wiki/concepts/attention-filter.md---",
      128_000,
    )

    expect(prompt).not.toContain("project-local vocabulary")
    expect(prompt).not.toContain("Never emit a bare ambiguous term as a web query")
    expect(prompt).not.toContain("Do not substitute a popular public meaning")
    expect(prompt).not.toContain("{{研究搜索词生成规则}}")
    expect(prompt).toContain("AF is the project's attention-filter signal")
  })

  it("keeps formal reviews and web query generation out of the page generation path", () => {
    const prompt = buildGenerationPrompt(
      "A private cognitive-analysis project",
      "- [[attention-filter]]",
      "Project overview",
      "internal-notes.md",
      "AF is the project's attention-filter signal.",
    )

    expect(prompt).toContain("本阶段只输出完整 FILE 块")
    expect(prompt).not.toContain("OPTIONS: Create Page")
    expect(prompt).not.toContain("SEARCH:")
  })
})

describe("long-source ingest planning", () => {
  it.each([
    ["目录点线", `查询方案${".".repeat(2100)}45`],
    ["连续中英文标点", `？！${".!?。！？".repeat(400)}结束`],
    ["短句后接超长句", `开头。${"甲".repeat(2400)}。结尾。`],
    ["超长标题", `# ${"查询方案".repeat(600)}`],
  ])("细分%s时保留全部非空白字符及其顺序", (_scenario, content) => {
    // 模拟分析截断后的减半细分，校验公开输出契约，不依赖内部切分步骤。
    const target = Math.floor(content.length / 2)
    const chunks = splitSourceIntoSemanticChunks(content, target, 80)

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((chunk) => chunk.main.length <= target * 1.25)).toBe(true)
    expect(chunks.map((chunk) => chunk.main).join("").replace(/\s/g, ""))
      .toBe(content.replace(/\s/g, ""))
  })

  it("各文本阶段输出最多 65,536 tokens，剩余空间不足时缩减", () => {
    for (const context of [64_000, 128_000, 256_000, 1_000_000]) {
      for (const input of [2_000, 20_000]) {
        const expected = Math.min(65_536, Math.floor((context - input - 1024) / 4))
        expect(computeIngestGenerationMaxTokens(context, input)).toBe(expected)
        expect(computeIngestAnalysisMaxTokens(context, input)).toBe(expected)
        expect(computeIngestReviewMaxTokens(context, input)).toBe(expected)
      }
    }
    expect(computeIngestGenerationMaxTokens(undefined)).toBe(65_536)
    expect(() => computeIngestGenerationMaxTokens(4096, 4096)).toThrow("Insufficient context capacity")
  })

  it("scales source budget from the configured context window instead of a fixed 50k cap", () => {
    const small = computeIngestSourceBudget(64_000, 8_000)
    const large = computeIngestSourceBudget(1_000_000, 8_000)

    // 40% 留给输出，小窗口扣除固定材料和分析余量后更早触发分块。
    expect(small).toBe(14_400)
    expect(large).toBeGreaterThan(200_000)
    expect(large).toBeLessThanOrEqual(300_000)
  })

  it("splits long sources on heading and paragraph boundaries with overlap", () => {
    const content = [
      "# Chapter One",
      "",
      "A".repeat(1200),
      "",
      "B".repeat(1200),
      "",
      "## Section Two",
      "",
      "C".repeat(1200),
      "",
      "D".repeat(1200),
    ].join("\n")

    const chunks = splitSourceIntoSemanticChunks(content, 1800, 200)

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0].headingPath).toBe("Chapter One")
    expect(chunks.some((chunk) => chunk.headingPath.includes("Section Two"))).toBe(true)
    expect(chunks[1].overlapBefore.length).toBeGreaterThan(0)
    expect(chunks[1].main.startsWith(chunks[0].main.slice(-200))).toBe(false)
  })

  it("keeps a table in one chunk instead of splitting it at the char budget", () => {
    // 复现真实问题：PDF 提取出的伪标题 "## Page N" 不能当作小节边界，
    // 否则同一张字段表会被页码行切成两半，后续分块就"看不到"自己的前半张表。
    const table = [
      "| 字段 | 含义 | 说明 |",
      "|---|---|---|",
      ...Array.from({ length: 60 }, (_, index) => `| f${index} | 含义${index} | 说明${index} |`),
    ].join("\n")
    const content = [
      "# 8. 查询方案",
      "",
      "## Page 14",
      "",
      "8.2.4 查询方案关联（QueryJoin）",
      "",
      table,
      "",
      "## Page 15",
      "",
      "8.2.5 查询方案分组（QueryGroupby）",
      "",
      "分组只有 name 一个字段。",
    ].join("\n")

    const chunks = splitSourceIntoSemanticChunks(content, 1200, 80)
    const firstRowChunk = chunks.findIndex((chunk) => chunk.main.includes("| f0 |"))
    const lastRowChunk = chunks.findIndex((chunk) => chunk.main.includes("| f59 |"))
    expect(firstRowChunk).toBeGreaterThanOrEqual(0)
    expect(firstRowChunk).toBe(lastRowChunk)
  })

  it("still breaks an oversized single section instead of emitting one giant chunk", () => {
    const content = ["# 巨大小节", "", "A".repeat(4000)].join("\n")
    const chunks = splitSourceIntoSemanticChunks(content, 1200, 80)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.map((chunk) => chunk.main).join("").replace(/\s/g, ""))
      .toBe(content.replace(/\s/g, ""))
  })

  it("treats bare numbered lines as section boundaries (PDF text has no # headings)", () => {
    // PDF 抽取的正文把小节写成普通行："8.2.8 查询方案条件项（QueryCondition）"。
    // 不识别它，8.2.8 的字段表就会和 8.2.9 粘成一块，切成两半后谁也读不全。
    const opRows = Array.from({ length: 90 }, (_, index) => `op${index} 含义${index}`).join("\n")
    const content = [
      "8.2.7 查询方案条件组（QueryConditionGroup）",
      "",
      "op 操作符 and 并且，or 或者。",
      "",
      "8.2.8 查询方案条件项（QueryCondition）",
      "",
      "字段 含义 说明",
      opRows,
      "",
      "8.2.9 公式表达式语法",
      "",
      "常量（const）",
    ].join("\n")

    const chunks = splitSourceIntoSemanticChunks(content, 1_000, 80)
    const headChunk = chunks.findIndex((chunk) => chunk.main.includes("8.2.8 查询方案条件项"))
    const tailChunk = chunks.findIndex((chunk) => chunk.main.includes("op89 含义89"))
    expect(headChunk).toBeGreaterThanOrEqual(0)
    // 8.2.8 的字段表不能与其标题分离到两块
    expect(headChunk).toBe(tailChunk)
    // 8.2.9 应在新块开头，而不是继续粘在 8.2.8 的表后面
    const constChunk = chunks.findIndex((chunk) => chunk.main.includes("常量（const）"))
    expect(constChunk).toBeGreaterThanOrEqual(0)
    expect(constChunk).not.toBe(tailChunk)
  })
})

describe("拆页与历史版本约束", () => {
  it("uses planned pages and preserves legacy framing in the generation prompt", () => {
    const prompt = buildGenerationPrompt("", "", "", "source.pdf")
    expect(prompt).toContain("按分析中依据充分的 `Page-worthy: yes` 候选逐页写稿")
    expect(prompt).toContain("历史版本定框")
    expect(prompt).toContain("legacy")
  })

  it("按对象和主要用途组织，字段、步骤和约束随文保留", () => {
    const prompt = buildGenerationPrompt("", "", "", "source.pdf")
    expect(prompt).toContain("正文按用途组织结构、步骤、约束和示例")
    expect(prompt).toContain("沿用分析确认的标题和分工")
    expect(prompt).not.toContain("1000 个非空白字符")
  })

  it("injects the same limits into the chunk analysis prompt", () => {
    const prompt = buildChunkAnalysisSystemPrompt("", "", "", "long source")
    expect(prompt).toContain("只有具备独立阅读或引用价值才拆页")
    expect(prompt).toContain("历史版本定框")
  })

  it("keeps version attribution when merging material from an older release", () => {
    const prompt = buildPageMergeSystemPrompt()
    expect(prompt).toContain("历史版本")
    expect(prompt).toContain("版本 X")
  })
})
