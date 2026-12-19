/**
 * Tests for the page-merge layer that decides what content to write
 * when an ingest produces a wiki page that already exists on disk.
 *
 * The merger function (LLM call) is injected so these tests run
 * deterministically without hitting any model. A separate real-llm
 * test suite exercises the wired-up production path against the
 * actual generation model.
 */
import { describe, it, expect, vi } from "vitest"
import { mergeTargetPreview, pageMergeTargets, pageMergeSchema, applyPageMergeEdits, mergePageContent, recoverTrailingMergeReason, stripMergeScaffolding } from "./page-merge"

const PAGE = (fm: string, body: string) => `---\n${fm}\n---\n\n${body}`

const FIXED_TODAY = () => "2026-04-30"

describe("合并响应末尾游离的 reason", () => {
  const content = PAGE("title: 已有内容", '保留原文。示例：},"reason":"解释"}')
  const closed = JSON.stringify({ status: "merged", content })
  const reason = '关键差异未裁决。保留引号 "与换行"\n。'

  it("只恢复末尾的合法字符串并保留原正文", () => {
    expect(recoverTrailingMergeReason(closed + ' , "reason" : ' + JSON.stringify(reason) + " }"))
      .toEqual({ status: "merged", content, reason })
  })

  it.each([
    [closed + ', "reason": "截断', "截断的说明"],
    [closed + ', "reason": false}', "非字符串说明"],
    [closed + ', "reason": "说明", "extra": true}', "额外字段"],
    [closed + '\n{"reason": "说明"}', "第二个对象"],
    [JSON.stringify({ status: "merged", content, reason }) + ', "reason": "覆盖原说明"}', "重复说明"],
    ['{"status":"merged","content":null}, "reason":"说明"}', "无效正文"],
  ])("拒绝修补 %s（%s）", (value) => {
    expect(recoverTrailingMergeReason(value)).toBeUndefined()
  })
})

describe("局部正文合并", () => {
  const old = PAGE("title: 旧内容", "## 方法\n旧内容\n\n## 约束\n保留本节。")

  it("以编号区分重复表格行，保留反引号、空行和 CRLF，跳过无变化项", () => {
    const row = "| `pager` | 分页 | `pageIndex`、`pageSize` |"
    const header = "---\r\nsources: [old.md]\r\ntags: [query]\r\n---\r\n"
    const page = header + row + "\r\n\r\n" + row + "\r\n"
    const changed = row.replace("分页", "分页参数")
    expect([...pageMergeTargets(page).keys()]).toEqual(["p1", "p2"])
    expect(applyPageMergeEdits(page, [{ targetId: "p1", newText: row }, { targetId: "p2", newText: changed }]))
      .toBe(header + row + "\r\n\r\n" + changed + "\r\n")
  })

  it("兼容旧回复的页头数组与无变化项，不丢弃有效正文，也不覆盖页头", () => {
    const page = PAGE("sources: [old.md]\ntags: [query]", "旧事实")
    expect(applyPageMergeEdits(page, [
      { oldText: "sources: [old.md]", newText: "sources: [other.md]" },
      { oldText: "tags: [query]", newText: "tags: [other]" },
      { oldText: "目前子查询仅支持条件里的 in 操作。", newText: "目前子查询仅支持条件里的 in 操作。" },
      { oldText: "旧事实", newText: "旧事实及例外" },
    ])).toBe(page + "及例外")
  })

  it("暂缓修改必须保留目标原文，纯空操作和无效编号不能冒充成功", () => {
    const patch = { targetId: "p2", newText: "新结论" }
    expect(() => applyPageMergeEdits(old, [patch], true)).toThrow("只允许保留")
    expect(() => applyPageMergeEdits(old, [{ ...patch, newText: "旧内容" }])).toThrow("没有实际修改")
    expect(() => applyPageMergeEdits(old, [patch, patch])).toThrow("重复使用")
    expect(() => applyPageMergeEdits(old, [patch, { ...patch, targetId: "p5" }])).toThrow("第 2 项编号无效")
    expect(() => applyPageMergeEdits(old, [{ ...patch, oldText: "旧内容" }])).toThrow("编号无效")
    expect(() => applyPageMergeEdits(old, [patch, { oldText: "旧内容", newText: "另一个结论" }])).toThrow("重叠")
  })

  it("拒绝把长行索引中的省略摘要写回正文", () => {
    const line = "详细条件及例外。".repeat(16)
    const page = PAGE("title: 长行", line)
    expect(() => applyPageMergeEdits(page, [{ targetId: "p1", newText: mergeTargetPreview(line) + "补充" }])).toThrow("摘要")
  })

  it("每页独立限制可选编号，长页仍执行本地边界校验", () => {
    const ids = Array.from({ length: 1094 }, (_, i) => "p" + (i + 1))
    const schema = (keys: string[]) => pageMergeSchema(keys).schema.properties.edits.items.properties.targetId
    expect(schema(["p1"])).toEqual({ type: "string", enum: ["p1"] })
    expect(schema(ids)).toEqual({ type: "string", enum: ids })
    const page = PAGE("title: 长页", ids.join("\n"))
    expect(() => applyPageMergeEdits(page, [{ targetId: "p1095", newText: "越界" }])).toThrow("编号无效")
  })

  it("仅编辑命中片段，按原文位置合并并保留元数据和无关正文", () => {
    const edited = applyPageMergeEdits(old, [
      { oldText: "保留本节。", newText: "保留本节。\n新增一个条件。" },
      { oldText: "旧内容", newText: "更新后的事实" },
    ])
    expect(edited).toBe(PAGE("title: 旧内容", "## 方法\n更新后的事实\n\n## 约束\n保留本节。\n新增一个条件。"))
  })

  it.each([
    [{ oldText: "title: 旧内容", newText: "title: 篡改" }],
    [{ oldText: "## 方法", newText: "## 一" }, { oldText: "方法\n旧内容", newText: "事实" }],
    [{ oldText: "不存在的片段", newText: "补充" }],
  ])("拒绝不能安全应用的修改", (...edits) => {
    expect(() => applyPageMergeEdits(old, edits)).toThrow("页面合并")
  })
})

const baseOpts = {
  sourceFileName: "doc-B.pdf",
  pagePath: "wiki/entities/foo.md",
  today: FIXED_TODAY,
}

// ──────────────────────────────────────────────────────────────────
// Fast paths — no LLM call should happen
// ──────────────────────────────────────────────────────────────────

describe("mergePageContent — fast paths", () => {
  it("returns newContent when existingContent is null (new page)", async () => {
    const merger = vi.fn()
    const out = await mergePageContent(
      PAGE('type: entity\ntitle: Foo\nsources: ["doc.pdf"]', "body"),
      null,
      merger,
      baseOpts,
    )
    expect(out).toContain('sources: ["doc.pdf"]')
    expect(merger).not.toHaveBeenCalled()
  })

  it("returns existingContent when both contents are byte-identical", async () => {
    const merger = vi.fn()
    const c = PAGE("type: entity\ntitle: Foo", "body")
    const out = await mergePageContent(c, c, merger, baseOpts)
    expect(out).toBe(c)
    expect(merger).not.toHaveBeenCalled()
  })

  it("repairs malformed citations on an otherwise byte-identical page", async () => {
    const merger = vi.fn()
    const content = PAGE("type: entity\ntitle: Foo", "Evidence [[1]].")
    const out = await mergePageContent(content, content, merger, baseOpts)
    expect(out).toContain("Evidence [1].")
    expect(merger).not.toHaveBeenCalled()
  })

  it("skips LLM when bodies are identical (only sources differ)", async () => {
    // Re-ingest of the same file from a different source just adds
    // its source filename — body is byte-identical. Don't waste an
    // LLM call on this.
    const merger = vi.fn()
    const existing = PAGE(
      'type: entity\ntitle: Foo\nsources: ["a.pdf"]',
      "same body",
    )
    const incoming = PAGE(
      'type: entity\ntitle: Foo\nsources: ["b.pdf"]',
      "same body",
    )
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain('sources: ["a.pdf", "b.pdf"]')
    expect(out).toContain("same body")
    expect(merger).not.toHaveBeenCalled()
  })
})

describe("mergePageContent — corrected single-source replacement", () => {
  it("replaces only the body while preserving metadata, arrays, and backup", async () => {
    const existing = PAGE(
      'type: entity\ntitle: Stable title\ncreated: 2025-01-01\nupdated: 2025-01-02\nsources: ["doc.pdf"]\ntags: [manual]\nrelated: [kept-link]',
      "obsolete source wording plus a manual-era body",
    )
    const incoming = PAGE(
      'type: concept\ntitle: Changed title\ncreated: 2026-01-01\nsources: ["doc.pdf"]\ntags: [generated]\nrelated: [new-link]',
      "corrected source wording",
    )
    const merger = vi.fn()
    const backup = vi.fn().mockResolvedValue(undefined)

    const out = await mergePageContent(incoming, existing, merger, {
      ...baseOpts,
      replaceExistingBody: true,
      backup,
    })

    expect(out).toContain("corrected source wording")
    expect(out).not.toContain("obsolete source wording")
    expect(out).toContain("type: entity")
    expect(out).toContain("title: Stable title")
    expect(out).toContain("created: 2025-01-01")
    expect(out).toContain("updated: 2026-04-30")
    expect(out).toMatch(/tags:\s*\[\s*"manual",\s*"generated"\s*\]/)
    expect(out).toMatch(/related:\s*\[\s*"kept-link",\s*"new-link"\s*\]/)
    expect(backup).toHaveBeenCalledWith(existing)
    expect(merger).not.toHaveBeenCalled()
  })

  it("keeps normal merge behavior for a page with another source", async () => {
    const existing = PAGE(
      'type: entity\ntitle: Shared\nsources: ["doc.pdf", "other.pdf"]',
      "other source contribution",
    )
    const incoming = PAGE(
      'type: entity\ntitle: Shared\nsources: ["doc.pdf"]',
      "corrected doc contribution",
    )
    const merger = vi.fn().mockResolvedValue(PAGE(
      'type: entity\ntitle: Shared\nsources: ["doc.pdf", "other.pdf"]',
      "other source contribution and corrected doc contribution retained together",
    ))

    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(merger).toHaveBeenCalledOnce()
    expect(out).toContain("other source contribution")
    expect(out).toContain("corrected doc contribution")
  })
})

// ──────────────────────────────────────────────────────────────────
// LLM merge happy path
// ──────────────────────────────────────────────────────────────────

it("同主题材料没有有效增量时只补来源，保留正文、更新日期和原有相关页", async () => {
  const old = PAGE('type: entity\ntitle: Foo\nupdated: 2026-04-01\nrelated: [rule]\nsources: ["doc-A.pdf"]', "已有完整说明。")
  const draft = PAGE('type: entity\ntitle: Foo\nrelated: [duplicate]\nsources: ["doc-B.pdf"]', "已有说明的改写。")
  const merge = vi.fn().mockResolvedValue({ status: "unchanged", reason: "定义均已覆盖", content: old })
  const out = await mergePageContent(draft, old, merge, baseOpts)
  expect(out).toContain('sources: ["doc-A.pdf", "doc-B.pdf"]')
  expect(out).toContain("updated: 2026-04-01")
  expect(out).toContain("related: [rule]")
  expect(out).toContain("已有完整说明。")
})

describe("mergePageContent — LLM merge", () => {
  it("calls the merger when bodies differ and uses the merged output", async () => {
    const existing = PAGE(
      'type: entity\ntitle: Accumulibacter\ncreated: 2026-04-09\ntags: [microbiology, ebpr]\nrelated: [dpao, vfa]\nsources: ["doc-A.pdf"]',
      "## Anaerobic Phase\n\nDescription from doc A.\n\n## Denitrification\n\nMore from doc A.",
    )
    const incoming = PAGE(
      'type: entity\ntitle: Accumulibacter\ncreated: 2026-04-30\ntags: [paos, propionate]\nrelated: [pha]\nsources: ["doc-B.pdf"]',
      "## Carbon Source Preferences\n\nDescription from doc B.\n\n## Acetate vs Propionate\n\nMore from doc B.",
    )
    const mergedBody = "## Anaerobic Phase\n\nDescription from doc A.\n\n## Denitrification\n\nMore from doc A.\n\n## Carbon Source Preferences\n\nDescription from doc B.\n\n## Acetate vs Propionate\n\nMore from doc B."
    const merger = vi.fn().mockResolvedValue(
      PAGE(
        // LLM might also output frontmatter — we'll override locked fields.
        'type: entity\ntitle: Accumulibacter\ncreated: 2026-04-09\ntags: [paos, propionate]\nrelated: [pha]\nsources: ["doc-B.pdf"]',
        mergedBody,
      ),
    )
    const out = await mergePageContent(incoming, existing, merger, baseOpts)

    expect(merger).toHaveBeenCalledOnce()

    // Body uses LLM-merged version
    expect(out).toContain("Anaerobic Phase")
    expect(out).toContain("Carbon Source Preferences")

    // Locked fields preserved from existing
    expect(out).toContain("title: Accumulibacter")
    expect(out).toContain("created: 2026-04-09")
    expect(out).toContain("type: entity")

    // updated forced to today
    expect(out).toContain("updated: 2026-04-30")

    // Array fields are unions
    expect(out).toMatch(/sources:\s*\[\s*"doc-A.pdf",\s*"doc-B.pdf"\s*\]/)
    expect(out).toMatch(/tags:\s*\[\s*"microbiology",\s*"ebpr",\s*"paos",\s*"propionate"\s*\]/)
    expect(out).toMatch(/related:\s*\[\s*"dpao",\s*"vfa",\s*"pha"\s*\]/)
  })

  it("preserves locked title even if LLM rewrote it", async () => {
    // Title changes break wikilinks — never accept LLM-rewritten title.
    const existing = PAGE("type: entity\ntitle: Accumulibacter", "old body content here")
    const incoming = PAGE("type: entity\ntitle: Accumulibacter", "very different new body here")
    const merger = vi.fn().mockResolvedValue(
      PAGE("type: entity\ntitle: ACCUMULIBACTER (renamed)", "merged body that is reasonably long enough to pass the threshold check"),
    )
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain("title: Accumulibacter")
    expect(out).not.toContain("ACCUMULIBACTER (renamed)")
  })

  it("preserves locked type even if LLM changed it", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "original body content")
    const incoming = PAGE("type: entity\ntitle: Foo", "new content from another source")
    const merger = vi.fn().mockResolvedValue(
      PAGE("type: concept\ntitle: Foo", "merged body that is long enough to clear the seventy percent threshold"),
    )
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain("type: entity")
    expect(out).not.toContain("type: concept")
  })

  it("normalizes malformed citations introduced by the merge model", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "Existing detailed evidence for the topic.")
    const incoming = PAGE("type: entity\ntitle: Foo", "Incoming detailed evidence for the topic.")
    const merger = vi.fn().mockResolvedValue(PAGE(
      "type: entity\ntitle: Foo",
      "Existing and incoming evidence are retained [[1]] with sources [[2], [3]].",
    ))

    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain("retained [1] with sources [2], [3].")
  })

  it("strips internal version labels from accepted merged content", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "Existing detailed evidence for the topic.")
    const incoming = PAGE("type: entity\ntitle: Foo", "Incoming detailed evidence for the topic.")
    const merger = vi.fn().mockResolvedValue(PAGE(
      "type: entity\ntitle: Foo",
      "## Classification（新生成版本）\n\nRetained evidence.\n\n*（来源：现有版本）*",
    ))
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain("## Classification")
    expect(out).not.toMatch(/新生成版本|现有版本/)
  })

  it("removes reserved example-domain URLs invented by the merge model", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "Existing detailed evidence for the topic.")
    const incoming = PAGE("type: entity\ntitle: Foo", "Incoming detailed evidence for the topic.")
    const merger = vi.fn().mockResolvedValue(PAGE(
      "type: entity\ntitle: Foo",
      "Existing and incoming evidence retained in detail.\n\n## References\n- https://example.com/version1",
    ))
    const backup = vi.fn().mockResolvedValue(undefined)
    const out = await mergePageContent(incoming, existing, merger, { ...baseOpts, backup })
    expect(out).toContain("Existing and incoming evidence retained in detail.")
    expect(out).not.toContain("example.com")
    expect(backup).not.toHaveBeenCalled()
  })

  it("removes only the invented URL range and preserves legitimate longer URLs", async () => {
    const legitimate = "https://example.com/docs/v1/guide"
    const existing = PAGE("type: entity\ntitle: Foo", `Existing evidence at ${legitimate}.`)
    const incoming = PAGE("type: entity\ntitle: Foo", "Incoming detailed evidence for the topic.")
    const merger = vi.fn().mockResolvedValue(PAGE(
      "type: entity\ntitle: Foo",
      `Existing evidence at ${legitimate}.\n\nIncoming detailed evidence.\n\n[Invented citation](https://example.com/docs/v1)`,
    ))
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain(legitimate)
    expect(out).toContain("Invented citation")
    expect(out).not.toContain("[Invented citation]()")
    expect(out).not.toContain("https://example.com/docs/v1)")
  })

  it("preserves lookalike domains while removing reserved subdomains", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "Existing detailed evidence for the topic.")
    const incoming = PAGE("type: entity\ntitle: Foo", "Incoming detailed evidence for the topic.")
    const merger = vi.fn().mockResolvedValue(PAGE(
      "type: entity\ntitle: Foo",
      [
        "Existing and incoming evidence retained in detail.",
        "https://notexample.com/reference",
        "https://example.com.evil.test/reference",
        "<https://docs.example.org/invented>",
      ].join("\n"),
    ))
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain("https://notexample.com/reference")
    expect(out).toContain("https://example.com.evil.test/reference")
    expect(out).not.toContain("docs.example.org")
    expect(out).not.toContain("<>")
  })

  it("preserves version-labelled headings that were already in source material", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "## 旧版本\n\nHistorical product edition details.")
    const incoming = PAGE("type: entity\ntitle: Foo", "Incoming detailed evidence for the topic.")
    const merger = vi.fn().mockResolvedValue(PAGE(
      "type: entity\ntitle: Foo",
      "## 旧版本\n\nHistorical product edition details.\n\n## Analysis（新生成版本）\n\nIncoming detailed evidence.",
    ))
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain("## 旧版本")
    expect(out).toContain("## Analysis\n")
    expect(out).not.toContain("Analysis（新生成版本）")
  })

  it("preserves legitimate version headings when the model changes heading depth", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "## iPhone 12 (old version)\n\nHistorical product details.")
    const incoming = PAGE("type: entity\ntitle: Foo", "Incoming detailed evidence for the topic.")
    const merger = vi.fn().mockResolvedValue(PAGE(
      "type: entity\ntitle: Foo",
      "### iPhone 12 (old version)\n\nHistorical product details.\n\nIncoming detailed evidence.",
    ))
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain("### iPhone 12 (old version)")
  })

  it("cleans invented Markdown URL forms without changing fenced examples", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "Existing detailed evidence for the topic.")
    const incoming = PAGE("type: entity\ntitle: Foo", "Incoming detailed evidence for the topic.")
    const merger = vi.fn().mockResolvedValue(PAGE(
      "type: entity\ntitle: Foo",
      [
        "Existing and incoming evidence retained in detail.",
        "![diagram](https://example.com/image.png)",
        "[citation](https://example.org/page \"Title\")",
        "[1]: https://example.net/reference",
        "- https://example.com/bare",
        "```sh",
        "curl https://api.example.com/example",
        "```",
      ].join("\n"),
    ))
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain("diagram")
    expect(out).toContain("citation")
    expect(out).not.toContain("!diagram")
    expect(out).not.toContain("[citation](")
    expect(out).not.toMatch(/^\[1\]:\s*$/m)
    expect(out).not.toMatch(/^[-*+]\s*$/m)
    expect(out).toContain("curl https://api.example.com/example")
  })

  it("strips directory prefixes from merged body wikilinks only", async () => {
    const existing = PAGE(
      "type: entity\ntitle: Foo",
      "Existing notes link to [[clients/foo-overview]] and contain enough detail for merging.",
    )
    const incoming = PAGE(
      "type: entity\ntitle: Foo",
      "Incoming notes add a second detailed observation about the same subject.",
    )
    const mergedBody = [
      "Existing and incoming notes are retained with additional context.",
      "See [[clients/foo-overview]], [[concepts/bar#Details|Bar details]], and [[windows\\baz]].",
      "Keep the ordinary path clients/foo-overview unchanged.",
      "Keep the embed ![[media/charts/plot.png]] unchanged.",
      "Keep inline code `[[examples/inline-link]]` unchanged.",
      "Keep multi-backtick code ``[[examples/multi-backtick]]`` unchanged.",
      "```md",
      "[[examples/fenced-link]]",
      "```not-a-closing-fence",
      "[[examples/still-fenced-link]]",
      "```",
      "~~~md",
      "[[examples/tilde-fenced-link]]",
      "~~~",
      "    [[examples/indented-code-link]]",
      "Keep escaped \\[[examples/escaped-link]] unchanged.",
      "Keep URI-like [[https://developer.mozilla.org/wiki/page]] targets unchanged.",
      "Keep attachment [[attachments/report.pdf]] targets unchanged.",
    ].join("\n")
    const merger = vi.fn().mockResolvedValue(
      PAGE("type: entity\ntitle: Foo", mergedBody),
    )

    const out = await mergePageContent(incoming, existing, merger, baseOpts)

    expect(out).toContain("[[foo-overview]]")
    expect(out).toContain("[[bar#Details|Bar details]]")
    expect(out).toContain("[[baz]]")
    expect(out).not.toContain("[[clients/foo-overview]]")
    expect(out).toContain("ordinary path clients/foo-overview unchanged")
    expect(out).toContain("![[media/charts/plot.png]]")
    expect(out).toContain("`[[examples/inline-link]]`")
    expect(out).toContain("``[[examples/multi-backtick]]``")
    expect(out).toContain("[[examples/fenced-link]]")
    expect(out).toContain("[[examples/still-fenced-link]]")
    expect(out).toContain("[[examples/tilde-fenced-link]]")
    expect(out).toContain("    [[examples/indented-code-link]]")
    expect(out).toContain("\\[[examples/escaped-link]]")
    expect(out).toContain("[[https://developer.mozilla.org/wiki/page]]")
    expect(out).toContain("[[attachments/report.pdf]]")
  })
})

describe("stripMergeScaffolding", () => {
  it("removes source-version notes and heading labels without changing factual prose", () => {
    const input = [
      "## 分类标准（新生成版本）",
      "",
      "事实内容。",
      "",
      "*（来源：原始版本）*",
      "",
      "### GAP-3 — 旧版本",
    ].join("\n")
    expect(stripMergeScaffolding(input)).toBe([
      "## 分类标准",
      "",
      "事实内容。",
      "",
      "",
      "### GAP-3",
    ].join("\n"))
  })

  it.each([
    "The threshold (threshold = 0.5) remains factual.",
    "Values (gold standard) hold.",
    "The model (original paper by Smith) reported 90%.",
    "该方法（原始数据集）准确率 90%。",
    "[[page (old version)]]",
    "```js\nfoo(old_value)\n```",
    "---\ntitle: Foo (old)\nsources: [report (original).pdf]\n---\nBody",
    "## 旧版本",
  ])("preserves non-scaffolding content byte-identically: %s", (input) => {
    expect(stripMergeScaffolding(input)).toBe(input)
  })
})

// ──────────────────────────────────────────────────────────────────
// 合并失败或结果不合格时抛错，由调用方保留旧页并交给队列重试。
// ──────────────────────────────────────────────────────────────────

describe("mergePageContent — 合并失败保护", () => {
  it.each(["existing", "incoming"])("表格仅压缩排版空白时允许合并：%s", async (paddedSide) => {
    // 两份输入包含相同字段；大量对齐空格、制表符和换行不代表额外知识。
    const compact = "| 字段 | 类型 | 说明 |\n|---|---|---|\n| id | String | 唯一标识 |"
    const padded = compact.replace(/ \|/g, `${" ".repeat(80)}\t|`) + "\n\n\u3000"
    const existing = PAGE("type: entity\ntitle: Foo", paddedSide === "existing" ? padded : compact)
    const incoming = PAGE("type: entity\ntitle: Foo", paddedSide === "incoming" ? padded : compact)
    const merger = vi.fn().mockResolvedValue(PAGE("type: entity\ntitle: Foo", compact))

    const result = await mergePageContent(incoming, existing, merger, baseOpts)

    expect(merger).toHaveBeenCalledOnce()
    expect(result).toContain(compact)
  })

  it("大量空白不能掩盖合并稿实际删除正文", async () => {
    // 输出长度即使被空格补足，丢失大部分正文时仍必须拒绝覆盖旧页。
    const existing = PAGE("type: entity\ntitle: Foo", "必须保留的字段说明。".repeat(100))
    const incoming = PAGE("type: entity\ntitle: Foo", "新增字段说明。".repeat(100))
    const merger = vi.fn().mockResolvedValue(PAGE("type: entity\ntitle: Foo", "摘要" + " \t\n".repeat(1000)))

    await expect(mergePageContent(incoming, existing, merger, baseOpts))
      .rejects.toThrow("正文缩减过多")
  })

  it("模型报错时透传异常，不返回会覆盖旧页的新稿", async () => {
    const existing = PAGE(
      'type: entity\ntitle: Foo\ntags: [old]\nsources: ["a.pdf"]',
      "old body content",
    )
    const incoming = PAGE(
      'type: entity\ntitle: Foo\ntags: [new]\nsources: ["b.pdf"]',
      "new body content",
    )
    const merger = vi.fn().mockRejectedValue(new Error("LLM rate limited"))
    await expect(mergePageContent(incoming, existing, merger, baseOpts))
      .rejects.toThrow("LLM rate limited")
  })

  it("rejects LLM output that shrinks body below 70% of max(old, new)", async () => {
    const longBody = "long body content ".repeat(200) // ~3600 chars
    const existing = PAGE("type: entity\ntitle: Foo", longBody)
    const incoming = PAGE("type: entity\ntitle: Foo", "incoming body that is also pretty long " + longBody)
    const merger = vi.fn().mockResolvedValue(
      PAGE("type: entity\ntitle: Foo", "tiny merged body"),
    )
    // 输出过短时拒绝整份合并稿，不能回退为仅包含新来源的正文。
    await expect(mergePageContent(incoming, existing, merger, baseOpts))
      .rejects.toThrow("正文缩减过多")
  })

  it("rejects LLM output that has no frontmatter at all", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "old body content here")
    const incoming = PAGE("type: entity\ntitle: Foo", "new body content here")
    const merger = vi.fn().mockResolvedValue(
      "raw markdown with no frontmatter at all and definitely no opening triple-dash",
    )
    await expect(mergePageContent(incoming, existing, merger, baseOpts))
      .rejects.toThrow("frontmatter")
  })

  it("合并失败不依赖备份成功，直接拒绝提供覆盖内容", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "old body")
    const incoming = PAGE("type: entity\ntitle: Foo", "new body")
    const backup = vi.fn().mockResolvedValue(undefined)
    const merger = vi.fn().mockRejectedValue(new Error("network error"))
    await expect(mergePageContent(incoming, existing, merger, {
      ...baseOpts,
      backup,
    })).rejects.toThrow("network error")
    expect(backup).not.toHaveBeenCalled()
  })

  it("does not call backup when LLM merge succeeds", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "old body")
    const incoming = PAGE("type: entity\ntitle: Foo", "new body content")
    const backup = vi.fn().mockResolvedValue(undefined)
    const merger = vi.fn().mockResolvedValue(
      PAGE("type: entity\ntitle: Foo", "merged body that is long enough to clear the threshold check"),
    )
    await mergePageContent(incoming, existing, merger, {
      ...baseOpts,
      backup,
    })
    expect(backup).not.toHaveBeenCalled()
  })

  it("单来源修订替换仍允许备份失败，不改变正常替换行为", async () => {
    const existing = PAGE("type: entity\ntitle: Foo", "old body")
    const incoming = PAGE("type: entity\ntitle: Foo", "new body content")
    const backup = vi.fn().mockRejectedValue(new Error("disk full"))
    const merger = vi.fn()

    // Should still resolve — backup error must not propagate
    const out = await mergePageContent(incoming, existing, merger, {
      ...baseOpts,
      backup,
      replaceExistingBody: true,
    })
    expect(out).toContain("new body content")
    expect(merger).not.toHaveBeenCalled()
  })
})

// ──────────────────────────────────────────────────────────────────
// related 自引用：合并时模型常把承载页自身抄进 related
// ──────────────────────────────────────────────────────────────────
describe("mergePageContent — related 自引用", () => {
  it("新页把自身文件名写进 related 时被删除", async () => {
    const merger = vi.fn()
    const out = await mergePageContent(
      PAGE('type: legacy\ntitle: Foo\nrelated: ["Bar", "foo"]', "body"),
      null,
      merger,
      { ...baseOpts, pagePath: "wiki/legacy/foo.md" },
    )
    expect(out).toContain('related: ["Bar"]')
    expect(merger).not.toHaveBeenCalled()
  })

  it("合并结果保留他页引用，仅去掉自身", async () => {
    const existing = PAGE('type: legacy\ntitle: Foo\nrelated: ["Bar"]', "old body")
    const incoming = PAGE('type: legacy\ntitle: Foo\nrelated: ["Bar", "Foo"]', "new body content")
    const merger = vi.fn().mockResolvedValue(
      PAGE('type: legacy\ntitle: Foo\nrelated: ["Bar", "Foo"]', "old body\n\nnew body content"),
    )
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).toContain('"Bar"')
    expect(out).not.toContain('"Foo"')
  })

  it("正文相同的快速路径同样清理自身引用", async () => {
    const merger = vi.fn()
    const existing = PAGE('type: legacy\ntitle: Foo\nrelated: ["Bar"]', "same body")
    const incoming = PAGE('type: legacy\ntitle: Foo\nrelated: ["Bar", "Foo"]', "same body")
    const out = await mergePageContent(incoming, existing, merger, baseOpts)
    expect(out).not.toContain('"Foo"')
    expect(merger).not.toHaveBeenCalled()
  })
})
