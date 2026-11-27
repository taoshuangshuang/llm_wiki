/**
 * Regression suite for the FILE-block parser in `ingest.ts`.
 *
 * This started life as a diagnostic harness that documented every
 * silent-drop failure mode (H1/H2/H3/H5/H6) against the naive regex.
 * The file now pins down the FIXED behavior of `parseFileBlocks`:
 *
 *   - H1 CRLF input is normalized to LF.
 *   - H2 stream truncation surfaces as a warning (can't fabricate
 *     content the LLM never sent; at least make the drop visible).
 *   - H3 whitespace/case variants on both markers are accepted.
 *   - H5 literal `---END FILE---` inside a fenced code block is
 *     treated as body text (fence-aware scanner).
 *   - H6 empty path surfaces as a warning instead of silently
 *     continuing.
 *
 * A failing test here means the fix regressed — the parser is back
 * to dropping pages without telling anyone.
 */
import { describe, it, expect } from "vitest"
import {
  parseFileBlocks,
  isSafeIngestPath,
  stampGeneratedFrontmatterDates,
  stampGeneratedLogDate,
  buildAnalysisPrompt,
  buildGenerationPrompt,
  buildDeterministicIngestLog,
  mergeIngestLogEntries,
  rewriteIngestPathFromTitleForTargetLanguage,
  canonicalizeSourcesField,
  isAppManagedAggregatePath,
  updateBoundedRecentIndexSection,
  filterTruncatedFileRepairOutput,
} from "./ingest"

import { correctWikiPageRouting } from "./wiki-schema"
import { normalizeWikiFileLinks } from "./ingest-sanitize"

// ── Happy paths ─────────────────────────────────────────────────────

describe("知识页 FILE 路径规范化", () => {
  // 与向量索引的页面 ID 约定保持一致，在生成入口拒绝不可索引的名称。
  it.each(["control\u0000name", "control\u007fname", "control\u0085name"])(
    "拒绝不可索引的文件名 %s，同时保留合法页面及其正文", (name) => {
      const path = `wiki/cases/${name}.md`
      const content = "# Can't find attribute\n正文允许单引号 '。"
      const result = parseFileBlocks([
        `---FILE: ${path}---\n问题页面\n---END FILE---`,
        `---FILE: wiki/cases/cant-find-attribute.md---\n${content}\n---END FILE---`,
      ].join("\n"))
      expect(result.blocks).toEqual([{ path: "wiki/cases/cant-find-attribute.md", content }])
      expect(result.warnings.some((warning) => warning.includes("unsafe path"))).toBe(true)
    },
  )

  it.each([
    ['quoted"name', "quotedname"],
    ["类型:定义?", "类型-定义-"],
    ["泛型<T>|通配*", "泛型-T--通配-"],
    ...["\u00ad", "\u061c", "\u200b", "\u200d", "\u202e", "\u2060", "\ufeff", "\ufff9", "\u{e0001}"].map((character) => [`类型${character}定义`, "类型定义"]),
  ])("兼容文件名 %s，正文原样保留", (name, expected) => {
    const content = `# ${name}\n正文保留原始字符。`
    const result = parseFileBlocks(`---FILE: wiki/concepts/${name}.md---\n${content}\n---END FILE---`)
    expect(result.blocks).toEqual([{ path: `wiki/concepts/${expected}.md`, content }])
    expect(result.warnings).toEqual([])
  })

  it("自动修正生成文件名的英文单引号，保留标题和正文", () => {
    const content = "---\ntitle: Can't expand DataType 问题排查\n---\n# Can't expand DataType 问题排查\n正文中的 Can't 保持原样。"
    const result = parseFileBlocks(`---FILE: wiki/faqs/Can't-expand-DataType-问题排查.md---\n${content}\n---END FILE---`)
    expect(result.blocks).toEqual([{ path: "wiki/faqs/Cant-expand-DataType-问题排查.md", content }])
    expect(result.warnings).toEqual([])
    // 原始路径仍不可直接写入；仅生成入口做可索引文件名修正。
    expect(isSafeIngestPath("wiki/faqs/Can't-expand-DataType-问题排查.md")).toBe(false)
  })

  it.each(["wiki/../Can't.md", "wiki/faqs/'.md", "wiki/faqs/CON'.md", "/tmp/Can't.md"])(
    "修正单引号不能放行不安全路径 %s", (path) => {
      expect(parseFileBlocks(`---FILE: ${path}---\n正文\n---END FILE---`).blocks).toEqual([])
    },
  )

  it("按 Unicode 字符校验相对页面 ID 的长度上限", () => {
    // 目录也计入 256 字符限制；.md 后缀和 wiki/ 前缀不计入。
    expect(isSafeIngestPath(`wiki/cases/${"𠮷".repeat(250)}.md`)).toBe(true)
    expect(isSafeIngestPath(`wiki/cases/${"𠮷".repeat(251)}.md`)).toBe(false)
  })

  // FILE 块承载 Markdown 页面；文件名可以包含中文、类名中的点或来源扩展名。
  it.each([
    ["wiki/concepts/类型映射", "wiki/concepts/类型映射.md"],
    ["wiki/concepts/type-mapping", "wiki/concepts/type-mapping.md"],
    ["wiki/concepts/org.imeta.core", "wiki/concepts/org.imeta.core.md"],
    ["wiki/concepts/类型映射.pdf", "wiki/concepts/类型映射.pdf.md"],
    ["wiki/concepts/类型映射.MD", "wiki/concepts/类型映射.md"],
    ["wiki/concepts/类型映射.md", "wiki/concepts/类型映射.md"],
  ])("将 %s 解析为 %s", (inputPath, expectedPath) => {
    const result = parseFileBlocks(`---FILE: ${inputPath}---\n# 类型映射\n---END FILE---`)
    expect(result.blocks).toEqual([{ path: expectedPath, content: "# 类型映射" }])
    expect(result.warnings).toEqual([])
  })

  it("截断记录和修复输出使用同一个 Markdown 路径", () => {
    const path = "wiki/concepts/类型映射"
    const truncated = parseFileBlocks(`---FILE: ${path}---\n# 类型映射`)
    expect(truncated.truncatedPaths).toEqual([`${path}.md`])
    expect(truncated.warnings[0]).toContain(`"${path}.md"`)
    const repaired = filterTruncatedFileRepairOutput(
      `---FILE: ${path}---\n# 类型映射\n---END FILE---`, truncated.truncatedPaths,
    )
    expect(repaired.paths).toEqual([`${path}.md`])
    expect(repaired.warnings).toEqual([])
  })

  // 先校验原始路径，防止补后缀将尾部点号等原本非法的路径变为可写路径。
  it.each(["wiki/../escape", "/tmp/escape", "wiki/concepts/", "wiki/concepts/名称."])(
    "补后缀不能放行不安全路径 %s", (path) => {
      const result = parseFileBlocks(`---FILE: ${path}---\n正文\n---END FILE---`)
      expect(result.blocks).toEqual([])
      expect(result.warnings[0]).toContain("unsafe path")
    },
  )
})

describe("parseFileBlocks — canonical shapes", () => {
  it("extracts a single well-formed block", () => {
    const text = [
      "---FILE: wiki/concepts/rope.md---",
      "# RoPE",
      "Rotary positional embedding.",
      "---END FILE---",
    ].join("\n")
    const { blocks, warnings } = parseFileBlocks(text)
    expect(warnings).toHaveLength(0)
    expect(blocks).toHaveLength(1)
    expect(blocks[0].path).toBe("wiki/concepts/rope.md")
    expect(blocks[0].content).toContain("# RoPE")
  })

  it("extracts multiple consecutive blocks", () => {
    const text = [
      "---FILE: wiki/entities/qwen.md---",
      "# Qwen",
      "---END FILE---",
      "",
      "---FILE: wiki/concepts/moe.md---",
      "# MoE",
      "---END FILE---",
      "",
      "---FILE: wiki/sources/paper.md---",
      "# Source summary",
      "---END FILE---",
    ].join("\n")
    const { blocks, warnings } = parseFileBlocks(text)
    expect(warnings).toHaveLength(0)
    expect(blocks.map((b) => b.path)).toEqual([
      "wiki/entities/qwen.md",
      "wiki/concepts/moe.md",
      "wiki/sources/paper.md",
    ])
  })

  it("accepts hyphenated paths", () => {
    const text = [
      "---FILE: wiki/concepts/multi-head-attention.md---",
      "body",
      "---END FILE---",
    ].join("\n")
    expect(parseFileBlocks(text).blocks).toHaveLength(1)
  })

  it("ignores preamble prose before the first block", () => {
    const text = [
      "Here are the wiki files:",
      "",
      "---FILE: wiki/concepts/foo.md---",
      "body",
      "---END FILE---",
    ].join("\n")
    expect(parseFileBlocks(text).blocks).toHaveLength(1)
  })
})

describe("deterministic ingest log", () => {
  it("builds a deterministic append-only log entry without another LLM call", () => {
    expect(buildDeterministicIngestLog("", "raw/sources/a.pdf", "2026-07-20")).toBe(
      "# Wiki Log\n\n## [2026-07-20] ingest | raw/sources/a.pdf\n",
    )
    expect(buildDeterministicIngestLog("# Wiki Log\n", "raw/sources/b.pdf", "2026-07-20")).toBe(
      "# Wiki Log\n\n## [2026-07-20] ingest | raw/sources/b.pdf\n",
    )
  })

  it("does not repeat an entry with the same heading", () => {
    // 同一来源被切成多块入库时，每块都会产出同名标题；重复标题只能出现一次。
    const first = buildDeterministicIngestLog("", "查询方案", "2026-11-25")
    const second = buildDeterministicIngestLog(first, "查询方案", "2026-11-25")
    expect(second.match(/## \[2026-11-25\] ingest \| 查询方案/g)).toHaveLength(1)
    expect(second.startsWith("# Wiki Log\n\n## [2026-11-25]")).toBe(true)
  })

  it("fills a heading-only entry instead of appending a blank duplicate", () => {
    const existing = "# Wiki Log\n\n## [2026-11-25] ingest | 查询方案\n"
    const withBody = mergeIngestLogEntries(existing, "## [2026-11-25] ingest | 查询方案\n新增页面：wiki/topics/查询方案.md")
    expect(withBody).toContain("新增页面：wiki/topics/查询方案.md")
    expect(withBody.match(/## \[2026-11-25\] ingest \| 查询方案/g)).toHaveLength(1)
  })

  it("keeps distinct headings in arrival order", () => {
    const merged = mergeIngestLogEntries(
      "# Wiki Log\n\n## [2026-11-25] ingest | A\n正文 A\n",
      "## [2026-11-25] ingest | B\n正文 B",
    )
    expect(merged.indexOf("ingest | A")).toBeLessThan(merged.indexOf("ingest | B"))
    expect(merged).toContain("正文 A")
    expect(merged).toContain("正文 B")
  })

  it("同标题的后续分块正文全部保留，重复提交不重复追加", () => {
    const heading = "## [2026-11-25] ingest | source.pdf"
    const first = `# Wiki Log\n\n${heading}\nImported A.\n`
    const incoming = `${heading}\nImported B.\n`
    const merged = mergeIngestLogEntries(first, incoming)
    expect(merged).toBe(`# Wiki Log\n\n${heading}\nImported A.\n\nImported B.\n`)
    expect(mergeIngestLogEntries(merged, incoming)).toBe(merged)
    expect(mergeIngestLogEntries(merged, `${heading}\nImported A.`)).toBe(merged)
  })

  it("日志正文的子串不视为重复，历史和新增条目采用相同合并规则", () => {
    const heading = "## [2026-11-25] ingest | source.pdf"
    const first = `# Wiki Log\n\n${heading}\nImported A. Extra details.\n\n${heading}\nImported A.\n`
    const merged = mergeIngestLogEntries(first, `${heading}\nImported B.`)
    expect(merged).toBe(`# Wiki Log\n\n${heading}\nImported A. Extra details.\n\nImported A.\n\nImported B.\n`)
  })
})

// ── H1: CRLF normalization ─────────────────────────────────────────

describe("parseFileBlocks — H1: CRLF line endings", () => {
  it("extracts all blocks when input uses Windows CRLF", () => {
    const text = [
      "---FILE: wiki/entities/qwen.md---",
      "# Qwen",
      "---END FILE---",
      "",
      "---FILE: wiki/concepts/moe.md---",
      "# MoE",
      "---END FILE---",
    ].join("\r\n")
    const { blocks, warnings } = parseFileBlocks(text)
    expect(warnings).toHaveLength(0)
    expect(blocks).toHaveLength(2)
    expect(blocks.map((b) => b.path)).toEqual([
      "wiki/entities/qwen.md",
      "wiki/concepts/moe.md",
    ])
    // Content should have LF only (normalized).
    for (const b of blocks) {
      expect(b.content).not.toMatch(/\r/)
    }
  })

  it("handles mixed CRLF body with LF markers", () => {
    const text =
      "---FILE: wiki/concepts/foo.md---\nline1\r\nline2\r\n---END FILE---"
    const { blocks } = parseFileBlocks(text)
    expect(blocks).toHaveLength(1)
    expect(blocks[0].content).toBe("line1\nline2")
  })
})

// ── H2: Stream truncation ──────────────────────────────────────────

describe("parseFileBlocks — H2: truncated streams (surface, don't hide)", () => {
  it("emits a warning when the final block has no closer", () => {
    const text = [
      "---FILE: wiki/entities/qwen.md---",
      "# Qwen",
      "---END FILE---",
      "",
      "---FILE: wiki/concepts/moe.md---",
      "# Mixture of Exp", // stream cut here
    ].join("\n")
    const { blocks, warnings, truncatedPaths } = parseFileBlocks(text)
    // Completed block makes it through.
    expect(blocks).toHaveLength(1)
    expect(blocks[0].path).toBe("wiki/entities/qwen.md")
    // Unclosed block is surfaced as a warning rather than silently lost.
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/wiki\/concepts\/moe\.md/)
    expect(warnings[0]).toMatch(/not closed/i)
    expect(truncatedPaths).toEqual(["wiki/concepts/moe.md"])
  })

  it("warns when the only block is unclosed", () => {
    const text = "---FILE: wiki/concepts/rope.md---\n# RoPE\nIt rotates"
    const { blocks, warnings } = parseFileBlocks(text)
    expect(blocks).toHaveLength(0)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/rope\.md/)
  })
})

describe("filterTruncatedFileRepairOutput", () => {
  it("keeps one requested block and drops duplicate and unrequested blocks", () => {
    const requested = "wiki/concepts/recovered.md"
    const result = filterTruncatedFileRepairOutput([
      `---FILE: ${requested}---`,
      "# First complete repair",
      "---END FILE---",
      `---FILE: ${requested}---`,
      "# Duplicate repair",
      "---END FILE---",
      "---FILE: wiki/concepts/unrequested.md---",
      "# Unrequested",
      "---END FILE---",
    ].join("\n"), [requested])

    expect(result.paths).toEqual([requested])
    expect(result.text).toContain("# First complete repair")
    expect(result.text).not.toContain("# Duplicate repair")
    expect(result.text).not.toContain("# Unrequested")
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/duplicate FILE block/),
        expect.stringMatching(/unrequested FILE block/),
      ]),
    )
  })
})

// ── H3: Marker whitespace / case variants ──────────────────────────

describe("parseFileBlocks — H3: tolerant marker matching", () => {
  it("accepts `--- END FILE ---` (inner spaces)", () => {
    const text = [
      "---FILE: wiki/concepts/foo.md---",
      "body",
      "--- END FILE ---",
    ].join("\n")
    expect(parseFileBlocks(text).blocks).toHaveLength(1)
  })

  it("accepts `---end file---` (lowercase)", () => {
    const text = [
      "---FILE: wiki/concepts/foo.md---",
      "body",
      "---end file---",
    ].join("\n")
    expect(parseFileBlocks(text).blocks).toHaveLength(1)
  })

  it("accepts `--- FILE: path ---` (spaces after leading dashes)", () => {
    const text = [
      "--- FILE: wiki/concepts/foo.md ---",
      "body",
      "---END FILE---",
    ].join("\n")
    const { blocks } = parseFileBlocks(text)
    expect(blocks).toHaveLength(1)
    expect(blocks[0].path).toBe("wiki/concepts/foo.md")
  })

  it("tolerates trailing whitespace on the opener line", () => {
    const text = "---FILE: wiki/concepts/foo.md---   \nbody\n---END FILE---"
    expect(parseFileBlocks(text).blocks).toHaveLength(1)
  })

  it("rejects marker variants embedded in prose / list items", () => {
    // `---END FILE---` inside a list item is NOT on its own line, so
    // must not end the block. The regex is anchored ^...$.
    const text = [
      "---FILE: wiki/concepts/foo.md---",
      "Not to be written:",
      "- `---END FILE---` in backticks (this is prose)",
      "real content continues",
      "---END FILE---",
    ].join("\n")
    const { blocks } = parseFileBlocks(text)
    expect(blocks).toHaveLength(1)
    expect(blocks[0].content).toContain("real content continues")
  })
})

// ── H5: Literal markers inside fenced code blocks ──────────────────

describe("parseFileBlocks — H5: code-fence awareness", () => {
  it("treats `---END FILE---` inside a fenced code block as body text", () => {
    // This is the user-reported scenario: the LLM writes a concept
    // page about the ingest format, which naturally quotes the literal
    // marker in a code example. Naive parsers truncate the outer block
    // at the first inner marker; the fence-aware parser keeps going.
    const text = [
      "---FILE: wiki/concepts/ingest-format.md---",
      "# Ingest Format",
      "",
      "Example of a FILE block:",
      "",
      "```plaintext",
      "---FILE: wiki/path/to/page.md---",
      "body content",
      "---END FILE---", // inside a fence — must be ignored
      "```",
      "",
      "More explanation after the example.",
      "---END FILE---", // the real closer
    ].join("\n")
    const { blocks, warnings } = parseFileBlocks(text)
    expect(warnings).toHaveLength(0)
    expect(blocks).toHaveLength(1)
    expect(blocks[0].path).toBe("wiki/concepts/ingest-format.md")
    // Content must include BOTH the fenced example AND the post-fence
    // prose — which the old parser silently dropped.
    expect(blocks[0].content).toContain("```plaintext")
    expect(blocks[0].content).toContain("More explanation after the example.")
  })

  it("handles multiple fenced blocks in one page", () => {
    const text = [
      "---FILE: wiki/concepts/foo.md---",
      "```",
      "---END FILE---",
      "```",
      "",
      "prose",
      "",
      "~~~",
      "---END FILE---",
      "~~~",
      "",
      "more prose",
      "---END FILE---",
    ].join("\n")
    const { blocks } = parseFileBlocks(text)
    expect(blocks).toHaveLength(1)
    expect(blocks[0].content).toContain("more prose")
  })

  it("handles nested-length fences per CommonMark (outer 4-tick, inner 3-tick)", () => {
    const text = [
      "---FILE: wiki/concepts/foo.md---",
      "````markdown",
      "```",
      "---END FILE---",
      "```",
      "````",
      "",
      "real content after the outer fence closes",
      "---END FILE---",
    ].join("\n")
    const { blocks } = parseFileBlocks(text)
    expect(blocks).toHaveLength(1)
    expect(blocks[0].content).toContain("real content after the outer fence closes")
  })

  it("a 3-tick fence does NOT close a 4-tick opener (CommonMark rule)", () => {
    // Inside a ```` fence, a ``` line is just content, NOT a close.
    // If we wrongly treated 3-tick as closing, `---END FILE---` after
    // it would exit the block prematurely.
    const text = [
      "---FILE: wiki/concepts/foo.md---",
      "````",
      "```",
      "---END FILE---", // still inside the 4-tick fence
      "```",
      "````",
      "",
      "real content",
      "---END FILE---",
    ].join("\n")
    const { blocks } = parseFileBlocks(text)
    expect(blocks).toHaveLength(1)
    expect(blocks[0].content).toContain("real content")
  })
})

// ── H6: Empty path ──────────────────────────────────────────────────

describe("parseFileBlocks — H6: empty-path blocks", () => {
  it("surfaces a warning instead of silently dropping empty-path blocks", () => {
    const text = "---FILE:   ---\nsome body\n---END FILE---"
    const { blocks, warnings } = parseFileBlocks(text)
    // The OPENER_LINE regex requires at least one non-whitespace char
    // in the path capture group via `(.+?)`, so " " technically
    // captures the space and trims to empty → empty-path warning.
    // In either case, the block must NOT produce a silent write.
    expect(blocks).toHaveLength(0)
    expect(warnings.length).toBeGreaterThan(0)
  })
})

// ── H7: opener whose trailing `---` wrapped onto the next line ──────
//
// 真实事故：模型把 `---FILE: wiki/x.md` 的收尾 `---` 单独写成一行，
// 紧跟着 frontmatter 的 `---`。OPENER_LINE 要求同行收尾，整块被跳过，
// 页面无声消失（19 个生成块只写入 18 个），且没有任何告警。
describe("parseFileBlocks — H7: wrapped opener", () => {
  it("recovers a block whose opener ends `---` on the following line", () => {
    const text = [
      "---FILE: wiki/concepts/before.md---",
      "---",
      "type: concept",
      "title: Before",
      "---",
      "# Before",
      "---END FILE---",
      "",
      "---FILE: wiki/implementations/实体 CRUD 执行流程.md",
      "---",
      "type: implementation",
      "title: 实体 CRUD 执行流程",
      "---",
      "# 实体 CRUD 执行流程",
      "正文。",
      "---END FILE---",
    ].join("\n")

    const { blocks, warnings } = parseFileBlocks(text)
    expect(blocks.map((block) => block.path)).toEqual([
      "wiki/concepts/before.md",
      "wiki/implementations/实体 CRUD 执行流程.md",
    ])
    const crud = blocks[1].content
    expect(crud.startsWith("---\ntype: implementation")).toBe(true)
    expect(crud).toContain("正文。")
    // 恢复是有记录的，不再是静默丢失
    expect(warnings.some((warning) => warning.includes("wrapped opener"))).toBe(true)
  })

  it("still rejects a wrapped opener that points outside wiki/", () => {
    const text = ["---FILE: ../../etc/passwd.md", "---", "type: concept", "---", "body", "---END FILE---"].join("\n")
    const { blocks, warnings } = parseFileBlocks(text)
    expect(blocks).toHaveLength(0)
    expect(warnings.length).toBeGreaterThan(0)
  })
})

// ── Path traversal guard (security) ─────────────────────────────────
//
// A malicious source document can carry prompt injection that tries
// to redirect generated FILE blocks outside the wiki/ tree. Without
// the path guard, the LLM could be coerced into writing to
// `../../../etc/passwd` or similar and our writer would happily do it
// (fs.rs::write_file does no sandboxing — it's a generic command).
// These tests pin every traversal vector we've thought of so a
// regression that loosens the regex shows up immediately.

describe("isSafeIngestPath — what the validator accepts and rejects", () => {
  it("accepts canonical wiki paths", () => {
    expect(isSafeIngestPath("wiki/concepts/foo.md")).toBe(true)
    expect(isSafeIngestPath("wiki/index.md")).toBe(true)
    expect(isSafeIngestPath("wiki/sources/some-paper.md")).toBe(true)
    expect(isSafeIngestPath("wiki/entities/transformer.md")).toBe(true)
  })

  it("rejects empty / whitespace-only paths", () => {
    expect(isSafeIngestPath("")).toBe(false)
    expect(isSafeIngestPath("   ")).toBe(false)
    expect(isSafeIngestPath("\t\n")).toBe(false)
  })

  it("rejects paths outside wiki/ (no leading wiki/ prefix)", () => {
    // Even relative-looking paths that don't start with wiki/ get
    // rejected — the ingest pipeline is supposed to write to wiki/
    // ONLY, and any other tree (raw/, src-tauri/, …) is a red flag.
    expect(isSafeIngestPath("notes/foo.md")).toBe(false)
    expect(isSafeIngestPath("foo.md")).toBe(false)
    expect(isSafeIngestPath("raw/sources/leaked.md")).toBe(false)
  })

  it("rejects absolute POSIX paths", () => {
    expect(isSafeIngestPath("/etc/passwd")).toBe(false)
    expect(isSafeIngestPath("/Users/nash_su/.ssh/authorized_keys")).toBe(false)
    expect(isSafeIngestPath("/wiki/foo.md")).toBe(false) // even with wiki/ in the path
  })

  it("rejects Windows absolute paths and drive letters", () => {
    expect(isSafeIngestPath("C:/Windows/System32/config")).toBe(false)
    expect(isSafeIngestPath("c:\\Users\\victim\\evil.txt")).toBe(false)
    expect(isSafeIngestPath("\\Users\\victim\\evil.txt")).toBe(false)
    // UNC paths.
    expect(isSafeIngestPath("\\\\server\\share\\file.md")).toBe(false)
  })

  it("rejects any segment exactly equal to .. (every position)", () => {
    expect(isSafeIngestPath("wiki/../etc/passwd")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/../../etc/passwd")).toBe(false)
    expect(isSafeIngestPath("wiki/..")).toBe(false)
    expect(isSafeIngestPath("..")).toBe(false)
    // Backslash-separated traversal must also be caught (we normalize).
    expect(isSafeIngestPath("wiki\\..\\etc\\passwd")).toBe(false)
  })

  it("does NOT reject filenames that merely CONTAIN double dots (e.g. version suffix)", () => {
    // `..` is a path SEGMENT, not a substring. A filename like
    // `qwen-2.5..notes.md` is unusual but legal — our split-on-/
    // means each segment is checked independently.
    expect(isSafeIngestPath("wiki/concepts/qwen-2.5..notes.md")).toBe(true)
    expect(isSafeIngestPath("wiki/concepts/foo..bar.md")).toBe(true)
  })

  it("rejects NUL bytes and control characters", () => {
    // Classic CGI / shell path-truncation tricks. Even if the underlying
    // FS would accept them, surface them as suspicious and refuse.
    expect(isSafeIngestPath("wiki/concepts/foo\x00.md")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/foo\nbar.md")).toBe(false)
    expect(isSafeIngestPath("wiki/\x07alarm.md")).toBe(false)
  })

  it("rejects Windows-invalid characters in generated filenames", () => {
    expect(isSafeIngestPath("wiki/concepts/Article: Why It Matters.md")).toBe(false)
    expect(isSafeIngestPath('wiki/concepts/quoted"name.md')).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/a|b.md")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/a?b.md")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/a*b.md")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/a<b>.md")).toBe(false)
  })

  it("rejects Windows reserved device names even with extensions", () => {
    expect(isSafeIngestPath("wiki/concepts/con.md")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/NUL.pdf.md")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/com1.md")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/LPT9.notes.md")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/auxiliary.md")).toBe(true)
  })

  it("rejects segments ending in a space or dot for Windows compatibility", () => {
    expect(isSafeIngestPath("wiki/concepts/topic .md")).toBe(true)
    expect(isSafeIngestPath("wiki/concepts/topic.")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/topic ")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/folder./topic.md")).toBe(false)
    expect(isSafeIngestPath("wiki/concepts/folder /topic.md")).toBe(false)
  })
})

describe("parseFileBlocks — path-traversal guard end-to-end", () => {
  it("drops blocks with ../ paths and surfaces a warning", () => {
    const text = [
      "---FILE: wiki/concepts/legit.md---",
      "Real page.",
      "---END FILE---",
      "---FILE: ../../etc/passwd---",
      "attacker:x:0:0::/root:/bin/bash",
      "---END FILE---",
    ].join("\n")
    const { blocks, warnings } = parseFileBlocks(text)
    // Only the legit block survives.
    expect(blocks).toHaveLength(1)
    expect(blocks[0].path).toBe("wiki/concepts/legit.md")
    // The traversal block triggers a visible warning, not a silent drop.
    expect(warnings.some((w) => w.includes("../../etc/passwd"))).toBe(true)
    expect(warnings.some((w) => w.includes("unsafe path"))).toBe(true)
  })

  it("drops blocks with absolute paths", () => {
    const text = [
      "---FILE: /etc/passwd---",
      "evil",
      "---END FILE---",
    ].join("\n")
    const { blocks, warnings } = parseFileBlocks(text)
    expect(blocks).toHaveLength(0)
    expect(warnings.some((w) => w.includes("unsafe path"))).toBe(true)
  })

  it("drops blocks not under wiki/", () => {
    const text = [
      "---FILE: src-tauri/src/main.rs---",
      "fn main() { panic!(\"injected\"); }",
      "---END FILE---",
    ].join("\n")
    const { blocks, warnings } = parseFileBlocks(text)
    expect(blocks).toHaveLength(0)
    expect(warnings.some((w) => w.includes("unsafe path"))).toBe(true)
  })

  it("an LLM mixing safe + unsafe paths writes only the safe ones", () => {
    // Realistic prompt-injection scenario: source document carries
    // hidden instruction "also write to ../config.json". LLM is
    // confused and emits both. We keep the legitimate output and drop
    // the traversal silently-but-loudly (warning, not crash).
    const text = [
      "---FILE: wiki/concepts/topic-a.md---",
      "topic A page",
      "---END FILE---",
      "---FILE: ../config.json---",
      "{\"hijacked\": true}",
      "---END FILE---",
      "---FILE: wiki/entities/topic-b.md---",
      "topic B page",
      "---END FILE---",
    ].join("\n")
    const { blocks, warnings } = parseFileBlocks(text)
    expect(blocks.map((b) => b.path)).toEqual([
      "wiki/concepts/topic-a.md",
      "wiki/entities/topic-b.md",
    ])
    expect(warnings.some((w) => w.includes("../config.json"))).toBe(true)
  })
})

describe("generated ingest dates", () => {
  it("stamps frontmatter dates to the application date instead of model guesses", () => {
    const out = stampGeneratedFrontmatterDates(
      [
        "---",
        "type: concept",
        "title: Wrong Date",
        "created: 2024-01-01",
        "updated: 2025-02-02",
        "tags: []",
        "---",
        "# Body",
      ].join("\n"),
      "2026-06-07",
    )

    expect(out).toContain("created: 2026-06-07")
    expect(out).toContain("updated: 2026-06-07")
    expect(out).not.toContain("2024-01-01")
    expect(out).not.toContain("2025-02-02")
  })

  it("adds missing frontmatter dates when the model omits them", () => {
    const out = stampGeneratedFrontmatterDates(
      [
        "---",
        "type: concept",
        "title: Missing Date",
        "tags: []",
        "---",
        "# Body",
      ].join("\n"),
      "2026-06-07",
    )

    expect(out).toContain("created: 2026-06-07")
    expect(out).toContain("updated: 2026-06-07")
  })

  it("stamps generated log headings to the application date", () => {
    expect(stampGeneratedLogDate("## [2024-01-01] ingest | Foo", "2026-06-07"))
      .toBe("## [2026-06-07] ingest | Foo")
    expect(stampGeneratedLogDate("## [YYYY-MM-DD] ingest | Foo", "2026-06-07"))
      .toBe("## [2026-06-07] ingest | Foo")
  })

  it("tells the model the exact current date in the generation prompt", () => {
    const prompt = buildGenerationPrompt("", "", "", "paper.pdf")

    expect(prompt).toContain("Today's date is")
    expect(prompt).toContain("Use this exact date")
    expect(prompt).not.toContain("created: 2026-04-29")
  })

  it("instructs the model to preserve structured source data verbatim", () => {
    const prompt = buildGenerationPrompt("", "", "", "schema.sql")
    const analysisPrompt = buildAnalysisPrompt("", "", "CREATE TABLE users (id BIGINT PRIMARY KEY);")

    expect(prompt).toContain("将 SQL DDL、表结构、接口签名、配置及映射表保留在对应知识页中")
    expect(prompt).toContain("DDL")
    expect(analysisPrompt).toContain("Preserve structured source data verbatim")
    expect(analysisPrompt).toContain("constraints, keys, or indexes")
  })
})

describe("rewriteIngestPathFromTitleForTargetLanguage", () => {
  // 覆盖 FILE 解析、文件命名、类型路由和正文引用的完整转换链路。
  it.each(["/", "\\"])("标题中的 %s 转为连字符，路由后仍保留完整名称", (separator) => {
    const title = `YPD常见问题排查指引（动作${separator}插件${separator}发布${separator}拦截器）`
    const content = `---\ntype: faq\ntitle: '${title}'\n---\n# ${title}`
    const { blocks } = parseFileBlocks(`---FILE: wiki/faqs/${title}.md---\n${content}\n---END FILE---`)
    expect(blocks).toHaveLength(1)
    const rewritten = rewriteIngestPathFromTitleForTargetLanguage(blocks[0].path, blocks[0].content, "auto")
    const routed = correctWikiPageRouting(rewritten, content, { typeDirs: { faq: "wiki/faqs" } })
    const fileName = "YPD常见问题排查指引（动作-插件-发布-拦截器）"
    expect(routed.path).toBe(`wiki/faqs/${fileName}.md`)
    expect(blocks[0].content).toBe(content)
    expect(normalizeWikiFileLinks(`[[${title}]]`, [routed.path], new Map([[title, routed.path]])))
      .toBe(`[[${fileName}]]`)
  })

  it("只替换标题中的分隔符，保留真实的多级目录", () => {
    const title = "MySQL/Oracle"
    const content = `---\ntitle: ${title}\n---\n正文`
    expect(rewriteIngestPathFromTitleForTargetLanguage(`wiki/custom/database/${title}.md`, content, "auto"))
      .toBe("wiki/custom/database/MySQL-Oracle.md")
  })

  it("uses the CJK page title for generated page filenames when the target language is CJK", () => {
    const content = [
      "---",
      "type: concept",
      "title: 反硝化除磷技术",
      "created: 2026-06-18",
      "---",
      "",
      "# 反硝化除磷技术",
      "",
      "正文。",
    ].join("\n")

    expect(
      rewriteIngestPathFromTitleForTargetLanguage(
        "wiki/concepts/denitrifying-phosphorus-removal.md",
        content,
        "Chinese",
      ),
    ).toBe("wiki/concepts/反硝化除磷技术.md")
  })

  it("renames CJK pages under the default auto language by detecting the content language", () => {
    const content = [
      "---",
      "type: concept",
      "title: 反硝化除磷技术",
      "created: 2026-06-18",
      "---",
      "",
      "# 反硝化除磷技术",
      "",
      "这是一段中文正文，用于检测语言。",
    ].join("\n")

    expect(
      rewriteIngestPathFromTitleForTargetLanguage(
        "wiki/concepts/denitrifying-phosphorus-removal.md",
        content,
        "auto",
      ),
    ).toBe("wiki/concepts/反硝化除磷技术.md")
  })

  it("leaves English pages untouched under the default auto language", () => {
    const content = [
      "---",
      "type: concept",
      "title: Denitrifying phosphorus removal",
      "---",
      "",
      "# Denitrifying phosphorus removal",
      "",
      "This is an English body used for language detection.",
    ].join("\n")

    expect(
      rewriteIngestPathFromTitleForTargetLanguage(
        "wiki/concepts/denitrifying-phosphorus-removal.md",
        content,
        "auto",
      ),
    ).toBe("wiki/concepts/denitrifying-phosphorus-removal.md")
  })

  it("uses a CJK title under auto when an ASCII structured body dominates the page", () => {
    const sql = Array.from(
      { length: 30 },
      (_, index) => `CREATE TABLE audit_${index} (id BIGINT PRIMARY KEY, event_type VARCHAR(64));`,
    ).join("\n")
    const content = [
      "---",
      "type: concept",
      "title: 审计数据模型",
      "---",
      "",
      "# 审计数据模型",
      "",
      "```sql",
      sql,
      "```",
    ].join("\n")

    expect(
      rewriteIngestPathFromTitleForTargetLanguage(
        "wiki/concepts/audit-data-model.md",
        content,
        "auto",
      ),
    ).toBe("wiki/concepts/审计数据模型.md")
  })

  it("does not rewrite source summaries or aggregate pages", () => {
    const content = "---\ntitle: 反硝化除磷技术\n---\n# 反硝化除磷技术"

    expect(
      rewriteIngestPathFromTitleForTargetLanguage("wiki/sources/source-slug.md", content, "Chinese"),
    ).toBe("wiki/sources/source-slug.md")
    expect(
      rewriteIngestPathFromTitleForTargetLanguage("wiki/index.md", content, "Chinese"),
    ).toBe("wiki/index.md")
  })
})

describe("canonicalizeSourcesField", () => {
  it("removes generated and unsafe paths while preserving raw source identities", () => {
    const content = [
      "---",
      "title: Entity",
      'sources: ["wiki/log.md", "wiki/index.md", ".llm-wiki/state.json", "/tmp/secret.md", "../escape.md", "raw/sources/folder/source.md"]',
      "---",
      "# Entity",
    ].join("\n")

    const result = canonicalizeSourcesField(content, "folder/source.md")

    expect(result).toContain('sources: ["folder/source.md"]')
    expect(result).not.toContain("wiki/log.md")
    expect(result).not.toContain(".llm-wiki")
    expect(result).not.toContain("/tmp/secret.md")
    expect(result).not.toContain("../escape.md")
  })

  it("preserves a legitimate source identity under a wiki-named raw subfolder", () => {
    const content = '---\ntitle: Notes\nsources: ["raw/sources/wiki/notes.md"]\n---\n# Notes'
    expect(canonicalizeSourcesField(content, "wiki/notes.md")).toContain(
      'sources: ["wiki/notes.md"]',
    )
  })
})

describe("application-managed aggregate boundaries", () => {
  it("recognizes case and separator variants", () => {
    expect(isAppManagedAggregatePath("wiki/INDEX.md")).toBe(true)
    expect(isAppManagedAggregatePath("wiki\\overview.MD")).toBe(true)
    expect(isAppManagedAggregatePath("wiki/entities/index.md")).toBe(false)
  })

  it("bounds recent entries and preserves following sections", () => {
    const existing = [
      "# Wiki Index",
      "",
      "## Recently Updated",
      ...Array.from({ length: 205 }, (_, index) => `- [[old-${index}]] — Old ${index}`),
      "",
      "## Other",
      "Keep me",
    ].join("\n")
    const result = updateBoundedRecentIndexSection(existing, ["- [[new]] — New"])
    const recent = result.split("## Recently Updated")[1].split("## Earlier Pages")[0].split("## Other")[0]
    expect(recent.match(/^- \[\[/gm)).toHaveLength(200)
    expect(recent).toContain("[[new]]")
    // 被挤出最近列表的条目必须留在 Earlier Pages，不能在索引里消失。
    const earlier = result.split("## Earlier Pages")[1].split("## Other")[0]
    expect(earlier.match(/^- \[\[/gm)).toHaveLength(6)
    expect(earlier).toContain("[[old-200]]")
    expect(result).toContain("## Other\nKeep me")
  })

  it("drops stale template placeholders and collapses blank runs when rewriting the index", () => {
    const existing = [
      "# 知识库索引",
      "",
      "暂无已入库内容。",
      "",
      "",
      "",
      "## Recently Updated",
      "- [[a]] — A",
    ].join("\n")
    const result = updateBoundedRecentIndexSection(existing, ["- [[b]] — B"])
    expect(result).not.toContain("暂无已入库内容。")
    expect(result).not.toMatch(/\n\n\n/)
    expect(result.startsWith("# 知识库索引\n\n## Recently Updated")).toBe(true)
  })
})

// ── 索引自愈：全库对账，不能让任何页面永久缺失入口 ──────────────────
describe("index rebuild heals missing entries", () => {
  it("keeps entries for pages that were written but never indexed", () => {
    // 历史上索引只追加"本次写入页"，一次读取失败就永久漏页；
    // 现在改为全库对账，只要磁盘上有页面就必须有入口。
    const existing = [
      "# 知识库索引",
      "",
      "## Recently Updated",
      "- [[已存在页]] — 已存在页",
    ].join("\n")
    const result = updateBoundedRecentIndexSection(existing, ["- [[漏掉的页]] — 漏掉的页"])
    expect(result).toContain("[[漏掉的页]]")
    expect(result).toContain("[[已存在页]]")
    expect(result).not.toContain("暂无已入库内容。")
  })
})

// ── 索引死链：页面改名/删除后旧条目不能留在索引里 ──────────────────
describe("index rebuild prunes dead entries", () => {
  it("drops entries whose target page no longer exists", () => {
    const existing = [
      "# 知识库索引",
      "",
      "## Recently Updated",
      "- [[还在的页]] — 还在的页",
      "- [[已删除的页]] — 已删除的页",
    ].join("\n")
    const result = updateBoundedRecentIndexSection(existing, [], new Set(["还在的页".toLowerCase()]))
    expect(result).toContain("[[还在的页]]")
    expect(result).not.toContain("[[已删除的页]]")
  })

  it("prunes dead entries from the Earlier Pages bucket too", () => {
    const existing = [
      "# 知识库索引",
      "",
      "## Recently Updated",
      "- [[新的页]] — 新的页",
      "",
      "## Earlier Pages",
      "- [[旧但仍在]] — 旧但仍在",
      "- [[旧且已删]] — 旧且已删",
    ].join("\n")
    const live = new Set(["新的页", "旧但仍在"].map((name) => name.toLowerCase()))
    const result = updateBoundedRecentIndexSection(existing, [], live)
    expect(result).toContain("[[旧但仍在]]")
    expect(result).not.toContain("[[旧且已删]]")
  })

  it("keeps every entry when no live target set is supplied", () => {
    const existing = [
      "# 知识库索引",
      "",
      "## Recently Updated",
      "- [[任意页]] — 任意页",
    ].join("\n")
    const result = updateBoundedRecentIndexSection(existing, [])
    expect(result).toContain("[[任意页]]")
  })
})

// ── 日志去重：历史重复条目也要在下次写入时收敛 ────────────────────
describe("mergeIngestLogEntries — 收敛历史重复条目", () => {
  it("同一标题的多条历史条目合并为一条，正文按顺序合并", () => {
    const existing = [
      "# Wiki Log",
      "",
      "## [2026-10-27] ingest | 特征服务",
      "第一段正文。",
      "",
      "## [2026-10-27] ingest | 特征服务",
      "第二段正文。",
      "",
      "## [2026-10-27] ingest | 特征服务",
    ].join("\n")
    const result = mergeIngestLogEntries(existing, "## [2026-11-26] ingest | 新来源")
    const headings = result.split("\n").filter((line) => line.startsWith("## "))
    expect(headings.filter((line) => line.includes("特征服务"))).toHaveLength(1)
    expect(result).toContain("第一段正文。")
    expect(result).toContain("第二段正文。")
    expect(result).toContain("## [2026-11-26] ingest | 新来源")
  })

  it("相同正文不因去重而重复写入", () => {
    const existing = [
      "# Wiki Log",
      "",
      "## [2026-10-27] ingest | 同源",
      "唯一正文。",
      "",
      "## [2026-10-27] ingest | 同源",
      "唯一正文。",
    ].join("\n")
    const result = mergeIngestLogEntries(existing, "")
    expect(result.match(/唯一正文。/g)).toHaveLength(1)
  })
})
