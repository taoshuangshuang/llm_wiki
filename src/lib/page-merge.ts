/**
 * Merge a wiki page that the LLM just generated with whatever's
 * already on disk. Solves silent data loss across re-ingests where
 * a second source contributes content to the same entity / concept
 * page.
 *
 * Architecture: pure logic, LLM call injected as a parameter.
 * Production wires this up against `streamChat`; tests use mocks.
 *
 * Three layers of protection:
 *   1. Frontmatter array fields (sources / tags / related) — always
 *      union-merged at the application layer regardless of whether
 *      the LLM is involved. Zero-cost, deterministic.
 *   2. Body — if old and new bodies differ, ask the LLM to produce
 *      a coherent merge. Sanity-checked on length and structure
 *      before accepting.
 *   3. Locked frontmatter fields (type / title / created) — even if
 *      the LLM rewrote them, the existing values are forced back.
 *      type/title shifting breaks wikilinks; created is a one-time
 *      stamp.
 *
 * 合并失败保护：模型失败或结果校验不通过时抛错，调用方保留旧页并
 * 交给入库队列重试，不以新稿正文回退覆盖。单来源修订替换仍可备份。
 */
import { parseFrontmatter } from "./frontmatter"
import { mergeArrayFieldsIntoContent, parseFrontmatterArray, writeFrontmatterArray } from "./sources-merge"
import { normalizeMalformedWikilinks } from "./ingest-sanitize"

/** Frontmatter array fields unioned across re-ingests. */
const UNION_FIELDS = ["sources", "tags", "related"] as const

/**
 * Frontmatter scalar fields whose existing value MUST survive an
 * ingest, even if the LLM emits a different value:
 *   - type: changing it would re-categorize the page across folders;
 *     the wiki schema isn't designed for that.
 *   - title: every wikilink that resolves to this page goes through
 *     `[[slug]]` keyed off the slug, but the displayed title is the
 *     `title` field — silently rewriting it would break user mental
 *     maps and any prose that references the title verbatim.
 *   - created: a one-time stamp; an "updated" stamp is computed
 *     separately.
 */
const LOCKED_FIELDS = ["type", "title", "created"] as const

/**
 * Body length safety threshold. If the LLM's merged body is shorter
 * than 70% of the longer of (existing body, incoming body), reject
 * the merge — the LLM almost certainly stripped content rather than
 * legitimately deduplicating. 0.7 allows for ~30% legitimate dedup
 * compression while catching obvious truncation / lazy summaries.
 * 长度统一按非空白字符统计，避免表格对齐空格、缩进及换行造成误判；
 * 该比例仅用于检测异常缩减，不能证明字段和事实完整保留。
 */
const BODY_SHRINK_THRESHOLD = 0.7
const HTTP_URL_RE = /https?:\/\/[^\s<>"'\])]+/gi

/** 模型已返回但正文不可信，调用方保留原页和草稿以待重试。 */
export class MergeQualityError extends Error {}

// 两种 API 都要求关闭额外字段。所有字段必填，未使用的字段用 null 表示。
export const PAGE_MERGE_OUTPUT_SCHEMA = {
  name: "page_merge",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["status", "reason", "content", "edits", "unresolvedConflict"],
    properties: {
      status: { type: "string", enum: ["merged", "unchanged", "patch", "deferred", "failed", "use-incoming"] },
      reason: { type: ["string", "null"], description: "判断依据。仅旧 merged 协议允许缺省理由。" },
      content: { type: ["string", "null"], description: "merged 或 use-incoming 的完整页面，其余状态填 null。" },
      edits: {
        type: ["array", "null"],
        description: "patch 或 deferred 的局部修改，其余状态填 null。",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["targetId", "newText"],
          properties: { targetId: { type: "string" }, newText: { type: "string" } },
        },
      },
      unresolvedConflict: {
        type: ["object", "null"],
        description: "deferred 的双方正文逐字引文，无此证据时填 null。",
        additionalProperties: false,
        required: ["existingQuote", "incomingQuote"],
        properties: { existingQuote: { type: "string" }, incomingQuote: { type: "string" } },
      },
    },
  },
}

export interface MergeDecision {
  status: "merged" | "unchanged" | "deferred" | "use-incoming" | "legacy"
  content: string
  reason?: string
}

/** Recover the observed early closing brace, without dropping the model's reason. */
export function recoverTrailingMergeReason(json: string): MergeDecision | undefined {
  const suffix = /,\s*"reason"\s*:\s*"(?:[^"\\]|\\[\s\S])*"\s*\}$/.exec(json)
  if (!suffix) return
  try {
    const body = JSON.parse(json.slice(0, suffix.index))
    if (body?.status !== "merged" || typeof body.content !== "string" || Object.keys(body).length !== 2) return
    const { reason } = JSON.parse("{" + suffix[0].slice(1))
    if (typeof reason !== "string" || !reason.trim()) return
    return { status: "merged", content: body.content, reason }
  } catch {
    return undefined
  }
}

const MERGE_HEADER = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/

/** 编号绑定本次合并快照的正文行，保留原偏移，不把编号写入 Markdown。 */
export function pageMergeTargets(existing: string) {
  const header = existing.match(MERGE_HEADER)?.[0]
  const targets = new Map<string, { start: number; text: string }>()
  if (!header) return targets
  for (const match of existing.slice(header.length).matchAll(/[^\r\n]+/g)) {
    if (match[0].trim()) targets.set(`p${targets.size + 1}`, { start: header.length + match.index, text: match[0] })
  }
  return targets
}

/** 行摘要用于定位，不能将其当作完整正文回写。 */
export function mergeTargetPreview(text: string): string {
  return text.length > 48 ? text.slice(0, 32) + "…" + text.slice(-12) : text
}

/** 每次请求单独构造枚举。服务端不支持结构化输出时，仍由客户端按相同编号表校验。 */
export function pageMergeSchema(ids: string[]) {
  if (!ids.length) return PAGE_MERGE_OUTPUT_SCHEMA
  const output = structuredClone(PAGE_MERGE_OUTPUT_SCHEMA)
  Object.assign(output.schema.properties.edits.items.properties.targetId, { enum: ids })
  return output
}

/** 所有改动先按同一快照校验，校验全部通过后一次拼接。旧协议只允许精确唯一命中。 */
export function applyPageMergeEdits(existing: string, edits: unknown, additionsOnly = false): string {
  const header = existing.match(MERGE_HEADER)?.[0]
  if (!header || !Array.isArray(edits) || !edits.length) throw new MergeQualityError("页面合并缺少有效正文修改")
  const targets = pageMergeTargets(existing)
  const seen = new Set<string>()
  const replacements: { start: number; end: number; text: string }[] = []
  for (const [index, edit] of edits.entries()) {
    const label = `页面合并第 ${index + 1} 项`
    if (!edit || typeof edit.newText !== "string") throw new MergeQualityError(`${label}缺少替换正文`)
    let start: number
    let text: string
    if ("targetId" in edit) {
      const target = targets.get(edit.targetId)
      if (!target || "oldText" in edit) throw new MergeQualityError(`${label}编号无效，请使用本轮正文编号：${String(edit.targetId).slice(0, 48)}`)
      if (seen.has(edit.targetId)) throw new MergeQualityError(`${label}重复使用编号 ${edit.targetId}，请合并为一项`)
      seen.add(edit.targetId)
      start = target.start
      text = target.text
      const preview = mergeTargetPreview(text)
      if (preview !== text && edit.newText.includes(preview) && !text.includes(preview)) {
        throw new MergeQualityError(`${label}误用了 ${edit.targetId} 的摘要，请根据 content 完整原行修改`)
      }
    } else {
      text = edit.oldText
      if (typeof text !== "string" || !text.trim()) throw new MergeQualityError(`${label}缺少正文编号`)
      if (text === edit.newText) continue
      // 旧模板偶尔连同数组字段一起返回。仅忽略确实属于页头且由程序合并的字段。
      const field = /^(sources|tags|related):[^\r\n]*$/.exec(text)?.[1]
      if (field && header.split(/\r?\n/).includes(text) && !existing.slice(header.length).includes(text)
        && edit.newText.startsWith(field + ":") && !/[\r\n]/.test(edit.newText)) continue
      start = existing.indexOf(text, header.length)
      if (start < 0 || existing.indexOf(text, start + 1) >= 0) {
        throw new MergeQualityError(`${label}原文${start < 0 ? "不在正文中" : "匹配多处"}，请改用正文编号：${text.slice(0, 96)}`)
      }
    }
    if (text === edit.newText) continue
    if (additionsOnly && !edit.newText.includes(text)) throw new MergeQualityError("暂缓合并只允许保留旧片段的增补")
    replacements.push({ start, end: start + text.length, text: edit.newText })
  }
  if (!replacements.length) throw new MergeQualityError("页面合并没有实际修改，已覆盖时请返回 unchanged")
  replacements.sort((a, b) => a.start - b.start)
  let offset = 0
  let result = ""
  for (const edit of replacements) {
    if (edit.start < offset) throw new MergeQualityError("页面合并的正文修改范围重叠")
    result += existing.slice(offset, edit.start) + edit.text
    offset = edit.end
  }
  return result + existing.slice(offset)
}

export interface MergeFn {
  /**
   * Implements the LLM-call portion of the merge. Receives the
   * existing on-disk content and the incoming new content (already
   * array-field-merged); returns the LLM's full proposed merged
   * file (frontmatter + body) as a string.
   */
  (
    existingContent: string,
    incomingContent: string,
    sourceFileName: string,
    signal?: AbortSignal,
  ): Promise<string | MergeDecision>
}

export interface MergePageOptions {
  /** Source filename being ingested — passed through to the merger. */
  sourceFileName: string
  /** Wiki-relative page path (e.g. wiki/entities/foo.md). Used only
   *  for log messages today; the file write itself is the caller's
   *  responsibility. */
  pagePath: string
  /** Abort signal forwarded to the merger. */
  signal?: AbortSignal
  /** 单来源修订替换前的尽力备份；失败不影响既有替换行为。 */
  backup?: (existingContent: string) => Promise<void>
  /** Date provider for the `updated` field. Injectable for
   *  deterministic tests. Defaults to today's UTC date. */
  today?: () => string
  /**
   * Replace the old body after a corrected source is regenerated, while
   * retaining union fields, locked metadata, and a recovery backup.
   */
  replaceExistingBody?: boolean
  /** 合并决策作为业务事件由调用方持久化，旧协议不推断为没有歧义。 */
  onDecision?: (decision: MergeDecision) => Promise<void>
}

export async function mergePageContent(
  newContent: string,
  existingContent: string | null,
  merger: MergeFn,
  opts: MergePageOptions,
): Promise<string> {
  // Fast path 1: brand-new page.
  if (!existingContent) return normalizeMalformedWikilinks(dropSelfReferences(newContent, opts.pagePath))

  // Fast path 2: byte-identical — re-ingest of the same source file
  // with no actual change. Stable reference helps callers.
  if (newContent === existingContent) return normalizeMalformedWikilinks(existingContent)

  // Step 1 — always-on: union the array frontmatter fields.
  const arrayMerged = mergeArrayFieldsIntoContent(
    newContent,
    existingContent,
    [...UNION_FIELDS],
  )

  // Fast path 3: bodies are identical (only frontmatter array-fields
  // differed). The array merge has already produced the right output;
  // skip the LLM.
  const oldParsed = parseFrontmatter(existingContent)
  const arrayMergedParsed = parseFrontmatter(arrayMerged)
  if (opts.replaceExistingBody) {
    await tryBackup(opts, existingContent)
    let replacement = arrayMerged
    for (const field of LOCKED_FIELDS) {
      const existingValue = oldParsed.frontmatter?.[field]
      if (typeof existingValue === "string" && existingValue !== "") {
        replacement = setFrontmatterScalar(replacement, field, existingValue)
      }
    }
    return normalizeMalformedWikilinks(dropSelfReferences(setFrontmatterScalar(
      replacement,
      "updated",
      (opts.today ?? defaultToday)(),
    ), opts.pagePath))
  }
  if (oldParsed.body.trim() === arrayMergedParsed.body.trim()) {
    let identicalBody = arrayMerged
    for (const field of LOCKED_FIELDS) {
      const existingValue = oldParsed.frontmatter?.[field]
      if (typeof existingValue === "string" && existingValue !== "") {
        identicalBody = setFrontmatterScalar(identicalBody, field, existingValue)
      }
    }
    return normalizeMalformedWikilinks(dropSelfReferences(identicalBody, opts.pagePath))
  }

  // Step 2 — ask the merger to produce a unified body.
  // 所有目标采用同一失败策略：透传异常，不提供可覆盖旧页的回退内容。
  const response = await merger(
    existingContent,
    arrayMerged,
    opts.sourceFileName,
    opts.signal,
  )
  const decision: MergeDecision = typeof response === "string" ? { status: "legacy", content: response, reason: "旧合并协议未明确返回内容歧义判断" } : response
  await opts.onDecision?.(decision)
  if (decision.status === "use-incoming") {
    throw new MergeQualityError(decision.reason || "合并未保留旧页，拒绝以新增稿覆盖")
  }

  if (decision.status === "unchanged") {
    return mergeArrayFieldsIntoContent(existingContent, arrayMerged, ["sources"])
  }
  if (decision.status === "deferred" && decision.content === existingContent) return existingContent

  let llmOutput = decision.content

  // Sanity 1: LLM output must parse as a frontmatter-bearing wiki
  // page. No-frontmatter output would silently corrupt the page.
  const llmParsed = parseFrontmatter(llmOutput)
  if (llmParsed.frontmatter === null) {
    throw new MergeQualityError(`页面合并结果缺少有效 frontmatter：${opts.pagePath}`)
  }

  // Sanity 2: body length. Reject obvious truncation / lazy summary.
  // 仅调整校验计数，不修改正文中的空白，保留表格、代码块等原始格式。
  const [oldBodyLen, newBodyLen, llmBodyLen] = [oldParsed.body, arrayMergedParsed.body, llmParsed.body]
    .map((body) => body.replace(/\s/g, "").length)
  const minThreshold = (decision.status === "deferred" ? oldBodyLen : Math.max(oldBodyLen, newBodyLen)) * BODY_SHRINK_THRESHOLD
  if (llmBodyLen < minThreshold) {
    throw new MergeQualityError(`页面合并结果正文缩减过多：${opts.pagePath}（${llmBodyLen} < ${minThreshold.toFixed(0)} 非空白字符）`)
  }

  llmOutput = removeIntroducedReservedExampleUrls(
    llmOutput,
    existingContent,
    arrayMerged,
  )

  // Step 3 — apply deterministic post-processing: lock fields back
  // to existing values, force array fields to the union, set
  // updated to today.
  let final = llmOutput
  for (const field of LOCKED_FIELDS) {
    const existingValue = oldParsed.frontmatter?.[field]
    if (typeof existingValue === "string" && existingValue !== "") {
      final = setFrontmatterScalar(final, field, existingValue)
    }
  }
  // Re-apply union merges on top of the LLM's frontmatter using
  // arrayMerged (which is already existing+incoming union) as the
  // reference. The LLM may have output a subset of array values —
  // defensively re-union against BOTH sides so neither contributor
  // is dropped, regardless of which side the LLM chose to echo.
  final = mergeArrayFieldsIntoContent(final, arrayMerged, [...UNION_FIELDS])
  // Updated is always today on a successful merge.
  const todayFn = opts.today ?? defaultToday
  final = setFrontmatterScalar(final, "updated", todayFn())

  return normalizeMalformedWikilinks(
    dropSelfReferences(stripBodyWikilinkPathPrefixes(
      stripMergeScaffolding(final, [existingContent, arrayMerged]),
    ), opts.pagePath),
  )
}

/**
 * `related:` 里出现本页自己的文件名是无效自引用（模型合并时常把承载页原样抄回）。
 * 只看文件名不比较目录，大小写不敏感——模型常改写首字母大小写。
 */
function dropSelfReferences(content: string, pagePath: string): string {
  if (!pagePath) return content
  const own = pagePath.slice(pagePath.lastIndexOf("/") + 1).replace(/\.md$/i, "").toLowerCase()
  if (!own) return content
  const related = parseFrontmatterArray(content, "related")
  if (!related.some((entry) => entry.trim().toLowerCase() === own)) return content
  return writeFrontmatterArray(content, "related", related.filter((entry) => entry.trim().toLowerCase() !== own))
}

interface ReservedUrlMatch {
  canonical: string
  raw: string
  start: number
  end: number
}

function reservedExampleUrls(content: string): ReservedUrlMatch[] {
  const urls: ReservedUrlMatch[] = []
  for (const match of content.matchAll(HTTP_URL_RE)) {
    if (match.index === undefined) continue
    const raw = match[0].replace(/[.,;:!?]+$/, "")
    try {
      const parsed = new URL(raw)
      const host = parsed.hostname.replace(/\.$/, "").toLowerCase()
      if (["example.com", "example.org", "example.net"].some(
        (domain) => host === domain || host.endsWith(`.${domain}`),
      )) urls.push({
        canonical: parsed.toString(),
        raw,
        start: match.index,
        end: match.index + raw.length,
      })
    } catch {
      // Invalid URLs are left to the ordinary Markdown/content validators.
    }
  }
  return urls
}

function removeIntroducedReservedExampleUrls(
  output: string,
  existing: string,
  incoming: string,
): string {
  const inputUrls = new Set([
    ...reservedExampleUrls(existing).map((match) => match.canonical),
    ...reservedExampleUrls(incoming).map((match) => match.canonical),
  ])
  const introduced = reservedExampleUrls(output)
    .filter((match) => !inputUrls.has(match.canonical))
  if (introduced.length === 0) return output
  console.warn("[page-merge] removed invented reserved example-domain URL(s) from merge output")
  const introducedUrls = new Set(introduced.map((match) => match.canonical))
  const frontmatter = output.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  const prefix = frontmatter?.[0] ?? ""
  const body = output.slice(prefix.length)
  let fence: { marker: string; length: number } | null = null
  const cleanedBody = body.split(/(\r?\n)/).map((part) => {
    if (/^\r?\n$/.test(part)) return part
    const marker = part.match(/^ {0,3}(`{3,}|~{3,})/)
    if (marker) {
      if (!fence) fence = { marker: marker[1][0], length: marker[1].length }
      else if (
        marker[1][0] === fence.marker &&
        marker[1].length >= fence.length &&
        part.slice(marker[0].length).trim() === ""
      ) fence = null
      return part
    }
    if (fence || /^(?: {4}|\t)/.test(part)) return part

    const shouldRemove = (raw: string): boolean => {
      try {
        return introducedUrls.has(new URL(raw.replace(/[.,;:!?]+$/, "")).toString())
      } catch {
        return false
      }
    }
    let line = part.replace(
      /!?\[([^\]\r\n]+)\]\((https?:\/\/[^\s<>")]+)(?:\s+["'][^"']*["'])?\)/gi,
      (whole, label: string, url: string) => shouldRemove(url) ? label : whole,
    )
    line = line.replace(/<(https?:\/\/[^\s<>]+)>/gi, (whole, url: string) => (
      shouldRemove(url) ? "" : whole
    ))
    line = line.replace(HTTP_URL_RE, (url) => shouldRemove(url) ? "" : url)
    if (/^\s*\[[^\]]+\]:\s*$/.test(line) || /^\s*[-*+]\s*$/.test(line)) return ""
    return line.replace(/[ \t]+$/, "")
  }).join("")
  return `${prefix}${cleanedBody}`
}

export function stripMergeScaffolding(
  content: string,
  protectedInputs: string[] = [],
): string {
  const frontmatter = content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  const prefix = frontmatter?.[0] ?? ""
  const body = content.slice(prefix.length)
  let fence: { marker: string; length: number } | null = null
  const label = "(?:现有|新生成|新|原始|旧|已有)(?:内容|版本|材料)(?:的?(?:定义|说明|描述))?|(?:补充材料|此前收集的材料)|(?:existing|newly generated|new|original|old|incoming|additional|previously collected) (?:content|version|material)(?: (?:definition|description))?"
  const sourceNote = new RegExp(
    `^[ \\t]*(?:[-*][ \\t]*)?\\*?[（(]?[ \\t]*(?:来源|source)[ \\t]*[:：][ \\t]*(?:${label})[ \\t]*[）)]?\\*?[ \\t]*$`,
    "i",
  )
  const bracketedSuffix = new RegExp(`[ \\t]*[（(【][ \\t]*(?:${label})[ \\t]*[）)】][ \\t]*$`, "i")
  const bareSuffix = new RegExp(`^(#{1,6}\\s+.+?)[ \\t]+[-—:][ \\t]*(?:${label})[ \\t]*$`, "i")
  const protectedLines = new Set(
    protectedInputs.flatMap((input) => input.split(/\r?\n/).map((line) => line.trim())),
  )
  const protectedHeadings = new Set(
    protectedInputs.flatMap((input) => input.split(/\r?\n/))
      .map((line) => line.match(/^#{1,6}\s+(.+?)\s*$/)?.[1])
      .filter((heading): heading is string => Boolean(heading)),
  )
  const cleanedBody = body.replace(/.*(?:\r?\n|$)/g, (line) => {
    const lineContent = line.replace(/\r?\n$/, "")
    const newline = line.slice(lineContent.length)
    const marker = lineContent.match(/^ {0,3}(`{3,}|~{3,})/)
    if (marker) {
      if (!fence) fence = { marker: marker[1][0], length: marker[1].length }
      else if (
        marker[1][0] === fence.marker &&
        marker[1].length >= fence.length &&
        lineContent.slice(marker[0].length).trim() === ""
      ) fence = null
      return line
    }
    if (fence || /^(?: {4}|\t)/.test(lineContent)) return line
    if (protectedLines.has(lineContent.trim())) return line
    if (sourceNote.test(lineContent)) return ""
    if (!/^#{1,6}\s+/.test(lineContent)) return line
    const headingText = lineContent.replace(/^#{1,6}\s+/, "").trim()
    if (protectedHeadings.has(headingText)) return line
    const withoutBracket = lineContent.replace(bracketedSuffix, "")
    const withoutBare = withoutBracket.replace(bareSuffix, "$1")
    return `${withoutBare}${newline}`
  })
  return `${prefix}${cleanedBody}`
}

/**
 * Normalize page links after an LLM merge without touching frontmatter,
 * prose paths, code examples, or Obsidian image/file embeds.
 *
 * Project schemas route pages into directories on disk, but cross-page links
 * use bare slugs. Older page bodies may still contain targets such as
 * `[[clients/foo-overview]]`; merge prompts intentionally preserve existing
 * links, so the application must repair those targets deterministically.
 */
export function stripBodyWikilinkPathPrefixes(content: string): string {
  const frontmatter = content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  if (!frontmatter) return content

  const body = content.slice(frontmatter[0].length)
  if (!body.includes("[[")) return content

  const normalizedBody = normalizeWikilinksOutsideCode(body)

  return `${frontmatter[0]}${normalizedBody}`
}

function normalizeWikilinksOutsideCode(body: string): string {
  let fence: { marker: "`" | "~"; length: number } | null = null

  return body.replace(/.*(?:\r?\n|$)/g, (line) => {
    const content = line.replace(/\r?\n$/, "")
    const markerMatch = content.match(/^ {0,3}(`{3,}|~{3,})/)
    if (markerMatch) {
      const marker = markerMatch[1][0] as "`" | "~"
      const length = markerMatch[1].length
      if (!fence) fence = { marker, length }
      else if (
        marker === fence.marker &&
        length >= fence.length &&
        content.slice(markerMatch[0].length).trim() === ""
      ) {
        fence = null
      }
      return line
    }
    if (fence || /^(?: {4}|\t)/.test(content)) return line

    return replaceOutsideInlineCode(line)
  })
}

function replaceOutsideInlineCode(text: string): string {
  let output = ""
  let cursor = 0

  while (cursor < text.length) {
    const opening = text.indexOf("`", cursor)
    if (opening < 0) return output + replaceWikilinkPrefixes(text.slice(cursor))

    output += replaceWikilinkPrefixes(text.slice(cursor, opening))
    let runEnd = opening + 1
    while (text[runEnd] === "`") runEnd += 1
    const delimiter = text.slice(opening, runEnd)
    const closing = text.indexOf(delimiter, runEnd)
    if (closing < 0) {
      // An unmatched run is ordinary Markdown text, not an inline code span.
      output += replaceWikilinkPrefixes(text.slice(opening, runEnd))
      cursor = runEnd
      continue
    }

    output += text.slice(opening, closing + delimiter.length)
    cursor = closing + delimiter.length
  }

  return output
}

const PAGE_WIKILINK_RE = /\[\[([^\]|\n]+)(?:\|([^\]\n]*))?\]\]/g

function replaceWikilinkPrefixes(text: string): string {
  return text.replace(
    PAGE_WIKILINK_RE,
    (match, rawTarget: string, rawAlias: string | undefined, offset: number) => {
      if (offset > 0 && text[offset - 1] === "!") return match
      const preceding = text.slice(0, offset).match(/\\+$/)?.[0].length ?? 0
      if (preceding % 2 === 1) return match

      const target = rawTarget.trim()
      const normalizedTarget = bareWikilinkTarget(target)
      if (normalizedTarget === target) return match

      const alias = rawAlias === undefined ? "" : `|${rawAlias}`
      return `[[${normalizedTarget}${alias}]]`
    },
  )
}

function bareWikilinkTarget(target: string): string {
  if (!target || target.startsWith("#")) return target
  // URI-like targets are not wiki page paths.
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return target

  const fragmentIndex = target.indexOf("#")
  const pageTarget = fragmentIndex >= 0 ? target.slice(0, fragmentIndex) : target
  const fragment = fragmentIndex >= 0 ? target.slice(fragmentIndex) : ""
  const normalizedPath = pageTarget.replace(/\\/g, "/")
  if (!normalizedPath.includes("/")) return target

  const leaf = normalizedPath.split("/").pop()
  if (!leaf) return target
  const extensionIndex = leaf.lastIndexOf(".")
  if (extensionIndex > 0 && leaf.slice(extensionIndex).toLowerCase() !== ".md") {
    return target
  }

  return `${leaf}${fragment}`
}

async function tryBackup(
  opts: MergePageOptions,
  existingContent: string,
): Promise<void> {
  if (!opts.backup) return
  try {
    await opts.backup(existingContent)
  } catch (err) {
    console.warn(
      `[page-merge] backup failed for ${opts.pagePath}: ${err instanceof Error ? err.message : err}`,
    )
  }
}

function defaultToday(): string {
  return new Date().toISOString().slice(0, 10)
}

/**
 * Set a scalar frontmatter field to `value` in the inline form
 * `field: value`. If the field already exists in the frontmatter,
 * the line is replaced in place. If it doesn't, the field is
 * appended at the end of the frontmatter block.
 *
 * Keeps the rest of the document unchanged. Returns content
 * unchanged if it has no frontmatter at all.
 *
 * Quoting: the value is written verbatim; the caller is
 * responsible for quoting if the value contains characters that
 * would otherwise break YAML parsing (`:` etc). Today's callers
 * pass plain identifiers and ISO dates so this hasn't been an
 * issue.
 */
function setFrontmatterScalar(
  content: string,
  fieldName: string,
  value: string,
): string {
  const fmMatch = content.match(/^(---\n)([\s\S]*?)(\n---)/)
  if (!fmMatch) return content
  const [, openDelim, fmBody, closeDelim] = fmMatch
  const escapedName = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const newLine = `${fieldName}: ${value}`

  // Only match scalar form (no `[`, no `\n  -`). Array-form fields
  // are handled by sources-merge.
  const lineRe = new RegExp(`^${escapedName}:\\s*(?!\\[)([^\\n]*)`, "m")
  if (lineRe.test(fmBody)) {
    const rewritten = fmBody.replace(lineRe, newLine)
    return `${openDelim}${rewritten}${closeDelim}${content.slice(fmMatch[0].length)}`
  }
  // Field absent — append.
  const rewritten = `${fmBody}\n${newLine}`
  return `${openDelim}${rewritten}${closeDelim}${content.slice(fmMatch[0].length)}`
}
