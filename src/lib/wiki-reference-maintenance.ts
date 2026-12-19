/** 入库后的确定性引用维护：复用关系索引，只修改有明确目标映射的引用。 */
import { invoke } from "@tauri-apps/api/core"
import { compareAndWriteFile, readFile } from "@/commands/fs"
import { parseFrontmatterArray, writeFrontmatterArray } from "./sources-merge"
import { extractRelatedReferences } from "./frontmatter"
import { mapWikiBodyText, normalizeWikiFileLinks } from "./ingest-sanitize"
import { commitIngestPage, contentRevision } from "./ingest-run"
import type { RetrievalRelation } from "./evidence-retrieval"
import type { PageCheckIssue, ReviewMaterial } from "./review-checks/types"
import { normalizeHeadingAnchor, splitWikilinkTarget } from "./wikilink-anchor"

interface ReferencePage { path: string; names: string[] }
export interface ReferenceContext { pages: ReferencePage[]; affectedPaths: string[]; relations: RetrievalRelation[] }

/** 关系索引独立于向量索引；目标不存在时仍可按原始引用查找来源页。 */
export function referenceContext(projectPath: string, paths: string[], targets: string[] = []): Promise<ReferenceContext> {
  return invoke("wiki_reference_context", { projectPath, paths, targets })
}

const canonical = (target: string) => target.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^wiki\//, "").replace(/\.md$/i, "")
const stem = (path: string) => canonical(path).split("/").pop()!
const safePath = (path: string) => /^wiki\/.+\.md$/.test(path) && !/[\\:\x00-\x1f]/.test(path) && path.split("/").every((part) => part && !part.startsWith("."))
const withoutVersionBrackets = (name: string) => canonical(name).replace(/(?:\((\d{4,8})\)|（(\d{4,8})）)$/, "$1$2")

function redirectNames(name: string): string[] {
  const bare = withoutVersionBrackets(name)
  const suffix = bare.match(/(?<!\d)(\d{4,8})$/)?.[1]
  if (!suffix) return [name]
  const prefix = bare.slice(0, -suffix.length)
  return [name, bare, `${prefix}(${suffix})`, `${prefix}（${suffix}）`]
}

/** 唯一名称才可解析；重名不猜测，也不通过语义相似度替换引用。 */
function resolver(pages: ReferencePage[]) {
  return (target: string, from: string): string | undefined => {
    if (!target.trim()) return from
    const key = canonical(target)
    const exact = pages.find((page) => canonical(page.path) === key)
    if (exact) return exact.path
    const matches = pages.filter((page) => stem(page.path) === key || page.names.includes(target.trim()))
    return matches.length === 1 ? matches[0].path : undefined
  }
}

/** 章节支持原始标题和常见 Markdown 锚点，比较忽略大小写、空白与全半角差异；代码示例中的标题不算章节。 */
export function hasWikiSection(content: string, anchor: string): boolean {
  let decoded = anchor
  try { decoded = decodeURIComponent(anchor) } catch { /* 非法编码按原文比较。 */ }
  const headings = new Set<string>()
  let visible = ""
  mapWikiBodyText(content, (segment) => { visible += segment; return segment }, true)
  const titles = [
    ...[...visible.matchAll(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm)].map((match) => match[1]),
    ...[...visible.matchAll(/^([^\n]+)\r?\n {0,3}(?:=+|-+)[ \t]*$/gm)].map((match) => match[1]),
  ]
  const counts = new Map<string, number>()
  for (const heading of titles) {
    const title = heading.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*_~`]/g, "").trim()
    const slug = title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-")
    const count = counts.get(slug) ?? 0
    counts.set(slug, count + 1)
    headings.add(normalizeHeadingAnchor(title))
    headings.add(normalizeHeadingAnchor(count ? `${slug}-${count}` : slug))
  }
  if (decoded.startsWith("^")) return visible.split("\n").some((line) => line.trimEnd().endsWith(` ${decoded}`) || line.trim() === decoded)
  const key = normalizeHeadingAnchor(decoded)
  return !!key && headings.has(key)
}

/** 返回目前确实可打开的入站定位，旧库已经损坏的引用留给格式检查。 */
export async function referencedWikiAnchors(projectPath: string, path: string, content: string): Promise<string[]> {
  const context = await referenceContext(projectPath, [path], [path])
  return [...new Set(context.relations.flatMap((relation) =>
    relation.toPath === path && relation.anchor && hasWikiSection(content, relation.anchor) ? [relation.anchor] : [],
  ))].sort()
}

/** 未知目标保留原文；正文和 related 使用同一套引用提取约定。 */
export function wikiReferences(content: string): string[] {
  const references = extractRelatedReferences(content)
  mapWikiBodyText(content, (segment) => {
    for (const match of segment.matchAll(/(?<!!)\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]/g)) references.push(match[1].trim())
    return segment
  })
  return [...new Set(references)]
}

/** 调用方持有项目提交锁；目标先落盘，引用方提交使用版本比较和入库恢复记录。 */
export async function maintainWikiReferences(
  projectPath: string, writtenPaths: string[], redirects: ReadonlyMap<string, string>, runId?: string,
  onChanged?: (path: string) => void,
): Promise<string[]> {
  const context = await referenceContext(projectPath, writtenPaths, [...new Set([...redirects.keys()].flatMap(redirectNames))])
  const paths = context.pages.map((page) => page.path)
  const resolve = resolver(context.pages)
  const mapping = new Map<string, string>()
  for (const [from, initial] of redirects) {
    if (context.pages.some((page) => canonical(page.path) === canonical(from) || !canonical(from).includes("/") && stem(page.path) === canonical(from))) continue // A 仍存在（包括重名路径），其原有引用保持不变。
    let target = initial
    const seen = new Set([canonical(from)])
    while (!paths.includes(target) && (redirects.has(target) || redirects.has(canonical(target)) || redirects.has(stem(target)))) {
      if (seen.has(canonical(target))) throw new Error("引用重定向存在循环")
      seen.add(canonical(target))
      target = redirects.get(target) ?? redirects.get(canonical(target)) ?? redirects.get(stem(target))!
    }
    if (!safePath(target) || !paths.includes(target)) throw new Error(`引用重定向目标不存在：${target}`)
    mapping.set(canonical(from), target)
  }
  const liveNames = new Set(context.pages.flatMap((page) =>
    [page.path, stem(page.path), ...page.names].map(withoutVersionBrackets)))
  const variants = new Map<string, string | null>()
  for (const [from, target] of mapping) {
    const key = withoutVersionBrackets(from)
    if (liveNames.has(key)) continue
    if (!variants.has(key)) variants.set(key, target)
    else if (variants.get(key) !== target) variants.set(key, null)
  }
  const titles = new Map<string, string>()
  for (const page of context.pages) for (const name of page.names) if (resolve(name, "") === page.path) titles.set(name, page.path)
  const targetContents = new Map<string, string>()
  for (const target of new Set(mapping.values())) targetContents.set(target, await readFile(`${projectPath}/${target}`))
  const changed: string[] = []
  try {
    for (const path of new Set([...writtenPaths, ...context.affectedPaths])) {
      if (!safePath(path)) continue
      const before = await readFile(`${projectPath}/${path}`)
      const indexedRevision = context.relations.find((edge) => edge.fromPath === path)?.fromRevision
      if (indexedRevision && indexedRevision !== await contentRevision(before)) throw new Error(`引用来源已变化，请刷新后重试：${path}`)
      const rewrite = (raw: string): string => {
        const hash = raw.indexOf("#")
        const name = hash < 0 ? raw : raw.slice(0, hash)
        const target = mapping.get(canonical(name)) ?? variants.get(withoutVersionBrackets(name))
        if (!target) return raw
        const anchor = hash < 0 ? "" : raw.slice(hash + 1)
        if (anchor && !hasWikiSection(targetContents.get(target)!, anchor)) return raw
        return `${paths.filter((path) => stem(path) === stem(target)).length === 1 ? stem(target) : canonical(target)}${anchor ? `#${anchor}` : ""}`
      }
      let after = mapWikiBodyText(before, (segment) => segment.replace(
        /(?<!!)\[\[([^\]\n|]+)(\|[^\]\n]*)?\]\]/g,
        (match, target: string, alias = "") => {
          const replacement = rewrite(target.trim())
          return replacement === target.trim() ? match : `[[${replacement}${alias}]]`
        },
      ))
      const related = parseFrontmatterArray(after, "related")
      const redirected = related.map(rewrite)
      if (redirected.some((entry, index) => entry !== related[index])) after = writeFrontmatterArray(after, "related", redirected)
      if (writtenPaths.includes(path)) after = normalizeWikiFileLinks(after, paths, titles, (target, anchor) => {
        const text = targetContents.get(target)
        return text === undefined || hasWikiSection(text, anchor)
      })
      // 在目标归一化后去除自引用，以覆盖指向本页的旧标题和路径写法。
      const normalizedRelated = parseFrontmatterArray(after, "related")
      const self = stem(path).toLowerCase()
      const updated = [...new Set(normalizedRelated)].filter((entry) => entry.trim().toLowerCase() !== self)
      if (updated.length !== normalizedRelated.length) after = writeFrontmatterArray(after, "related", updated)
      if (before === after) continue
      // 写入前再次核对目标，不能依据已被并发替换的章节执行降级。
      for (const [target, content] of targetContents) if (await readFile(`${projectPath}/${target}`) !== content) throw new Error(`引用目标已变化：${target}`)
      if (runId) await commitIngestPage(projectPath, runId, path, before, after, `maintenance-links-${(await contentRevision(after)).slice(7)}`, "maintenance")
      else await compareAndWriteFile(projectPath, path, before, after)
      if (targetContents.has(path)) targetContents.set(path, after)
      changed.push(path); onChanged?.(path)
    }
  } finally {
    if (changed.length) await referenceContext(projectPath, changed)
  }
  return changed
}

/** 格式阶段记录缺失目标及定位，避免生成占位页或猜测映射。 */
export async function inspectWikiReferences(projectPath: string, pages: ReviewMaterial[]): Promise<PageCheckIssue[]> {
  if (!pages.length) return []
  const context = await referenceContext(projectPath, pages.map((page) => page.path))
  const resolve = resolver(context.pages)
  const issues: PageCheckIssue[] = []
  const reported = new Set<string>()
  const targetContents = new Map(pages.map((page) => [page.path, page.text]))
  for (const page of pages) for (const reference of wikiReferences(page.text)) {
    const { page: name, anchor } = splitWikilinkTarget(reference)
    const fullTarget = resolve(reference, page.path)
    const target = fullTarget ?? resolve(name, page.path)
    if (fullTarget) continue
    if (target && anchor) {
      if (!targetContents.has(target)) targetContents.set(target, await readFile(`${projectPath}/${target}`))
      if (hasWikiSection(targetContents.get(target)!, anchor)) continue
    } else if (target) continue
    const key = `${page.path}\0${target ? reference : name}`
    if (reported.has(key)) continue
    reported.add(key)
    issues.push({ kind: "structure", manual: true, description: target ? `失效引用 [[${reference}]]：目标章节或块不存在` : `失效引用 [[${name}]]：目标页面不存在或名称不唯一`, sourceEvidence: "", pageEvidence: target ? reference : name, pages: [page.path] })
  }
  return issues
}
