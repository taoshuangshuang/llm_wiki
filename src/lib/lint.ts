import { readFile, listDirectory } from "@/commands/fs"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { useActivityStore } from "@/stores/activity-store"
import { getFileName, getRelativePath, normalizePath } from "@/lib/path-utils"
import {
  computeStructuralLint,
  type StructuralLintFinding,
  type StructuralLintPage,
} from "@/lib/lint-structural-core"
import type { LintConfig } from "@/lib/lint-config"
import { reviewIdFor, useReviewStore, type ReviewItem } from "@/stores/review-store"
import { extractRelatedReferences, parseFrontmatter } from "@/lib/frontmatter"
import { mapWikiBodyText } from "@/lib/ingest-sanitize"
import { isReviewContentPath } from "@/lib/review-checks/types"

export interface LintResult {
  type: StructuralLintFinding["type"] | "structure" | "semantic"
  severity: "warning" | "info"
  page: string
  detail: string
  affectedPages?: string[]
  brokenTarget?: string
  suggestedTarget?: string
  suggestedSource?: string
  bodyCharCount?: number
  reviewItem?: ReviewItem
}

const SUGGESTION_TOKEN_WINDOW = 4000
const LONG_PAGE_THRESHOLD = 30_000
const LONG_PAGE_REVIEW_PREFIX = "lint:long-page:"

// ── helpers ───────────────────────────────────────────────────────────────────

function flattenMdFiles(nodes: FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      files.push(...flattenMdFiles(node.children))
    } else if (!node.is_dir && node.name.endsWith(".md")) {
      files.push(node)
    }
  }
  return files
}

function extractWikilinks(content: string): string[] {
  const links: string[] = []
  const regex = /\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(content)) !== null) {
    links.push(match[1].trim())
  }
  return links
}

function relativeToSlug(relativePath: string): string {
  // relativePath relative to wiki/ dir, e.g. "entities/foo-bar" or "queries/my-page-2024-01-01"
  return relativePath.replace(/\.md$/, "")
}

function extractTitle(content: string, fallbackPath: string): string {
  const frontmatter = content.match(/^---\s*\n([\s\S]*?)\n---/)
  if (frontmatter) {
    const title = frontmatter[1].match(/^title:\s*["']?(.+?)["']?\s*$/m)
    if (title?.[1]?.trim()) return title[1].trim()
  }
  const heading = content.match(/^#\s+(.+)$/m)
  if (heading?.[1]?.trim()) return heading[1].trim()
  return getFileName(fallbackPath)
    .replace(/\.md$/i, "")
    .replace(/[-_]+/g, " ")
}

function tokenizeForSuggestion(text: string): Set<string> {
  const tokens = new Set<string>()
  const normalized = text.normalize("NFKC").toLowerCase()
  for (const match of normalized.matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = match[0]
    if (token.length >= 2) tokens.add(token)
    if (/[\u3400-\u9fff]/u.test(token)) {
      for (const char of Array.from(token)) tokens.add(char)
    }
  }
  return tokens
}

function suggestPageSplit(content: string): StructuralLintPage["splitSuggestion"] {
  if (content.length <= LONG_PAGE_THRESHOLD) return
  const { body } = parseFrontmatter(content.replace(/^\uFEFF/, ""))
  if (body.length <= LONG_PAGE_THRESHOLD) return
  let bodyCharCount = 0
  for (const _character of body) bodyCharCount += 1
  if (bodyCharCount <= LONG_PAGE_THRESHOLD) return

  const headings = new Map<number, Set<string>>()
  mapWikiBodyText(body, (line) => {
    const heading = line.trimEnd().match(/^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?$/)
    if (heading) {
      const level = heading[1].length
      const titles = headings.get(level) ?? new Set<string>()
      if (titles.size < 6) titles.add(heading[2].slice(0, 120))
      headings.set(level, titles)
    }
    return line
  }, true)
  const sectionLevel = [...headings.keys()].sort((a, b) => a - b).find((level) => level > 1)
  const sections = sectionLevel ? headings.get(sectionLevel) : headings.get(1)
  const candidates = sections && (sectionLevel || sections.size > 1)
    ? `可先评估这些章节：${[...sections].map((section) => `「${section}」`).join("、")}。`
    : "可先梳理正文中的章节或主题边界。"
  return {
    bodyCharCount,
    detail: `正文 ${bodyCharCount.toLocaleString("en-US")} 个字符。建议沿章节边界筛选可独立使用的内容，按用途整理成独立页面，例如操作指南、参考资料或故障排查。原页可保留概述和子页入口。${candidates}请人工确认拆分范围。`,
  }
}

// ── Structural lint ───────────────────────────────────────────────────────────

export interface StructuralLintOptions {
  signal?: AbortSignal
  onProgress?: (completed: number, total: number) => void
  onPageChecked?: (page: string) => void
  config?: LintConfig
}

function runStructuralWorker(
  pages: StructuralLintPage[],
  options: StructuralLintOptions,
): Promise<StructuralLintFinding[]> {
  if (typeof Worker === "undefined") {
    return Promise.resolve(computeStructuralLint(pages, options.onProgress, options.config))
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./lint-structural.worker.ts", import.meta.url), { type: "module" })
    const abort = () => {
      worker.terminate()
      reject(new DOMException("Structural lint cancelled", "AbortError"))
    }
    if (options.signal?.aborted) {
      abort()
      return
    }
    options.signal?.addEventListener("abort", abort, { once: true })
    worker.onerror = (event) => {
      options.signal?.removeEventListener("abort", abort)
      worker.terminate()
      reject(new Error(event.message || "Structural lint worker failed"))
    }
    worker.onmessage = (event: MessageEvent<{
      type: "progress" | "done"
      completed?: number
      total?: number
      findings?: StructuralLintFinding[]
    }>) => {
      if (event.data.type === "progress") {
        options.onProgress?.(event.data.completed ?? 0, event.data.total ?? pages.length)
        return
      }
      options.signal?.removeEventListener("abort", abort)
      worker.terminate()
      resolve(event.data.findings ?? [])
    }
    worker.postMessage({ pages, config: options.config ?? {} })
  })
}

export async function runStructuralLint(
  projectPath: string,
  options: StructuralLintOptions = {},
): Promise<LintResult[]> {
  const wikiRoot = `${normalizePath(projectPath)}/wiki`
  let tree: FileNode[]
  try {
    tree = await listDirectory(wikiRoot)
  } catch {
    return []
  }

  const contentFiles = flattenMdFiles(tree).flatMap((file) => {
    const shortName = getRelativePath(file.path, wikiRoot)
    const skipLinkChecks = file.name === "index.md" || file.name === "log.md"
    const checkLength = isReviewContentPath(`wiki/${shortName}`) && shortName !== "schema.md"
    return skipLinkChecks && !checkLength ? [] : [{ file, shortName, skipLinkChecks, checkLength }]
  })

  const pages: StructuralLintPage[] = []

  for (let index = 0; index < contentFiles.length; index += 1) {
    if (options.signal?.aborted) throw new DOMException("Structural lint cancelled", "AbortError")
    const { file, shortName, skipLinkChecks, checkLength } = contentFiles[index]
    try {
      const content = await readFile(file.path)
      const slug = relativeToSlug(shortName)
      const title = extractTitle(content, shortName)
      const outlinks = skipLinkChecks ? [] : [...new Set([
        ...extractWikilinks(content),
        ...extractRelatedReferences(content),
      ])]
      const slugName = getFileName(slug)
      const tokens = skipLinkChecks ? [] : Array.from(tokenizeForSuggestion(`${title}\n${slugName}\n${content.slice(0, SUGGESTION_TOKEN_WINDOW)}`))
      const splitSuggestion = checkLength ? suggestPageSplit(content) : undefined
      pages.push({ shortName, slug, title, outlinks, tokens, skipLinkChecks, splitSuggestion })
      if (checkLength) options.onPageChecked?.(shortName)
    } catch {
      // skip unreadable files
    }
    options.onProgress?.(index + 1, contentFiles.length * 2)
  }
  return runStructuralWorker(pages, {
    ...options,
    onProgress: (completed, total) => options.onProgress?.(contentFiles.length + completed, contentFiles.length + total),
  })
}

// ── Semantic lint ─────────────────────────────────────────────────────────────

/** 将本地整理建议落为审阅项，保留已有的人工处理状态。 */
export async function projectLintFindingsToReview(
  projectPath: string,
  findings: LintResult[],
  checkedPages: ReadonlySet<string> = new Set(),
): Promise<LintResult[]> {
  const { loadStoredReviewItems, saveReviewItems } = await import("./persist")
  const reviews = new Map<LintResult, ReviewItem>()
  for (const item of findings) {
    if (item.type !== "orphan" && item.type !== "no-outlinks" && item.type !== "long-page") continue
    const longPage = item.type === "long-page"
    const title = longPage ? "长页拆分建议" : item.type === "orphan" ? "孤儿页" : "页面无出链"
    const base = {
      type: "suggestion" as const,
      logicalId: `lint:${item.type}:${item.page}`,
      evidenceVersion: "v1",
      ...(longPage ? { schemaVersion: 2 as const, historical: false } : {}),
      title: `${title}：${item.page}`,
      description: item.suggestedSource
        ? `${item.detail}（建议从 ${item.suggestedSource} 链入）`
        : item.suggestedTarget
          ? `${item.detail}（建议链向 ${item.suggestedTarget}）`
          : item.detail,
      affectedPages: [`wiki/${item.page}`],
      options: [
        { label: "在编辑器中打开", action: `open:${item.page}` },
        { label: "跳过", action: "Skip" },
      ],
    }
    reviews.set(item, { ...base, id: reviewIdFor(base), resolved: false, createdAt: Date.now() })
  }
  const currentIds = new Set([...reviews.values()].map((review) => review.id))
  const existing = checkedPages.size ? await loadStoredReviewItems(projectPath) : []
  const existingById = new Map(existing.map((review) => [review.id, review]))
  for (const review of reviews.values()) {
    review.createdAt = existingById.get(review.id)?.createdAt ?? review.createdAt
  }
  const retired = existing.filter((review) => review.type === "suggestion" && !review.historical &&
    !review.resolved && !review.hidden && !review.dismissed && !currentIds.has(review.id) &&
    review.logicalId?.startsWith(LONG_PAGE_REVIEW_PREFIX) &&
    checkedPages.has(review.logicalId.slice(LONG_PAGE_REVIEW_PREFIX.length)))
    .map((review) => ({ ...review, historical: true }))
  if (!reviews.size && !retired.length) return findings
  const updates = [...reviews.values(), ...retired]
  const saved = await saveReviewItems(projectPath, updates)
  const store = useReviewStore.getState()
  const active = normalizePath(useWikiStore.getState().project?.path ?? "") === normalizePath(projectPath)
  if (active) {
    const updatedIds = new Set(updates.map((review) => review.id))
    store.setItems([...store.items, ...saved.filter((review) => updatedIds.has(review.id))])
  }
  const resolvedIds = new Set((active ? useReviewStore.getState().items : saved)
    .filter((item) => item.resolved || item.hidden || item.dismissed).map((item) => item.id))
  // 已人工解决的发现不再回到检查列表；审阅项由归并逻辑保留解决状态。
  return findings.filter((item) => !resolvedIds.has(reviews.get(item)?.id ?? ""))
}

/** 公共审阅事项投影为 Wiki 检查卡片，原始证据及人工状态随卡片保留。 */
export function reviewItemsToLint(items: ReviewItem[]): LintResult[] {
  return items.map((item) => ({
    type: item.type === "structure" ? item.subtype === "失效引用" ? "broken-link" : "structure" : "semantic",
    severity: item.type === "suggestion" ? "info" : "warning",
    page: (item.affectedPages?.[0] ?? "").replace(/^wiki\//, ""), detail: `[${item.type}] ${item.title}\n${item.description}`,
    affectedPages: item.affectedPages?.map((path) => path.replace(/^wiki\//, "")), reviewItem: item }))
}

/** 兼容数组调用方；未完成通过带已有结果的异常表达，不能返回空数组冒充通过。 */
export class SemanticLintIncompleteError extends Error {
  constructor(message: string, readonly results: LintResult[]) { super(message) }
}

export async function runSemanticLint(projectPath: string, llmConfig: LlmConfig, signal?: AbortSignal): Promise<LintResult[]> {
  const activity = useActivityStore.getState()
  const activityId = activity.addItem({ type: "lint", title: "Wiki review", status: "running", detail: "Checking wiki modules...", filesWritten: [] })
  try {
    const { runWikiReview } = await import("./wiki-review")
    const report = await runWikiReview(normalizePath(projectPath), llmConfig, signal,
      (progress) => activity.updateItem(activityId, { detail: progress.detail }))
    signal?.throwIfAborted()
    const results = reviewItemsToLint(report.items)
    if (report.status !== "complete") throw new SemanticLintIncompleteError(report.reasons.join("；") || "Wiki 检查未完成", results)
    activity.updateItem(activityId, { status: "done", detail: `Found ${results.length} issue(s).` })
    return results
  } catch (error) {
    activity.updateItem(activityId, { status: "error", detail: error instanceof Error ? error.message : String(error) })
    throw error
  }
}
