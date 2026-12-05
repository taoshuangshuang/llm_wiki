/**
 * Embedding pipeline — standard RAG flow.
 *
 *   1. chunkWikiMarkdown(content)        (src/lib/text-chunker.ts)
 *   2. for each chunk:
 *        fetchEmbedding(title + heading_path + chunk_text)
 *        with auto-halve retry on "input too long" errors
 *   3. vector_upsert_chunks(page_id, [{chunk_index, chunk_text,
 *      heading_path, embedding}, …])
 *
 * Search:
 *   1. fetchEmbedding(query)
 *   2. vector_search_chunks(query_emb, topK × 3)
 *   3. group by page_id, max-pool primary score + weighted tail sum
 *   4. return top-K pages, outer API-compatible with the old per-page
 *      `{id, score}[]` shape; matched chunks available on the
 *      optional `matchedChunks` field for future UI surfacing.
 *
 * Provider HTTP is executed by the Rust `embedding_fetch` command so
 * CORS-unfriendly endpoints keep working while the core embedding
 * transport is shared by UI and backend callers.
 */

import { readFile, listDirectory } from "@/commands/fs"
import { invoke } from "@tauri-apps/api/core"
import type { EmbeddingConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { normalizePath } from "@/lib/path-utils"
import { chunkWikiMarkdown, contextualizeWikiChunk, type Chunk } from "@/lib/text-chunker"
import { parseFrontmatter } from "@/lib/frontmatter"
import { clampUserConcurrency } from "@/lib/concurrency-limits"
import { isWikiVectorPageId } from "@/lib/wiki-vector-policy"
import { wikiPageIdError } from "@/lib/wiki-page-id"

// ── Error surfacing ──────────────────────────────────────────────────────

/**
 * Most recent embedding failure description, so Settings → Embedding
 * can show the user WHY vector search fell back to BM25 instead of
 * silently dropping to keyword match. Cleared on any successful
 * embed.
 */
let lastEmbeddingError: string | null = null
let embeddingFailureVersion = 0
const INCREMENTAL_OPTIMIZE_PAGE_THRESHOLD = 20
const incrementalOptimizeCounts = new Map<string, number>()

export function getLastEmbeddingError(): string | null {
  return lastEmbeddingError
}

export function resetEmbeddingOptimizeAccountingForTests(): void {
  incrementalOptimizeCounts.clear()
  attemptedLegacyVectorCleanup.clear()
  legacyStemOwnerCounts.clear()
  embeddingFailureVersion = 0
  lastEmbeddingError = null
}

// ── fetchEmbedding with auto-halve retry ────────────────────────────────

/**
 * Heuristic: does this error response look like an "input too long /
 * exceeds model context / payload too large" rejection? True for all
 * the phrasings we've seen from OpenAI, LM Studio, llama.cpp,
 * Ollama, and Azure. Safer to over-match than under-match — a false
 * positive just means a retry at half size, which will still succeed
 * on a real auth/model-id error (it won't) or just log the same error.
 */
export function looksLikeOversizeError(httpStatus: number, body: string): boolean {
  if (httpStatus === 413) return true
  const lower = body.toLowerCase()
  return (
    lower.includes("too long") ||
    lower.includes("maximum context") ||
    lower.includes("max_tokens") ||
    lower.includes("max tokens") ||
    lower.includes("context length") ||
    lower.includes("token limit") ||
    lower.includes("exceeds") ||
    lower.includes("input length")
  )
}

/**
 * POST one embedding request; on an oversize rejection, halve the text
 * and retry up to `maxRetries` times. Returns null on definitive
 * failure (auth, network, dim mismatch, retries exhausted) with a
 * human-readable reason left in `lastEmbeddingError`.
 *
 * The returned vector represents the (possibly truncated) text that
 * actually got through. Chunker config should be tuned to minimise
 * truncation — this is a safety net, not the main line of defence.
 */
export async function fetchEmbedding(
  text: string,
  cfg: EmbeddingConfig,
  maxRetries = 3,
): Promise<number[] | null> {
  if (!cfg.endpoint) return null
  const failureVersionAtStart = embeddingFailureVersion
  try {
    const embedding = await invoke<number[]>("embedding_fetch", {
      text,
      cfg,
      maxRetries,
    })
    // Do not let a concurrent success erase an error that completed after
    // this request began. A later sequential success still clears it.
    if (embeddingFailureVersion === failureVersionAtStart) lastEmbeddingError = null
    return embedding
  } catch (err) {
    embeddingFailureVersion++
    lastEmbeddingError = err instanceof Error ? err.message : String(err)
    console.warn(`[Embedding] ${lastEmbeddingError}`)
    return null
  }
}

async function fetchBatchEmbeddings(
  texts: string[],
  cfg: EmbeddingConfig,
): Promise<number[][] | null> {
  if (texts.length === 0) return []
  const failureVersionAtStart = embeddingFailureVersion
  try {
    const embeddings = await invoke<number[][]>("embedding_fetch_batch", { texts, cfg })
    if (embeddings.length !== texts.length) {
      throw new Error(`Embedding batch returned ${embeddings.length} vectors for ${texts.length} inputs`)
    }
    if (embeddingFailureVersion === failureVersionAtStart) lastEmbeddingError = null
    return embeddings
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn(`[Embedding] Batch request failed; retrying inputs individually: ${message}`)
    return null
  }
}

function supportsOpenAiCompatibleBatch(cfg: EmbeddingConfig): boolean {
  const endpoint = cfg.endpoint.toLowerCase()
  const model = cfg.model.toLowerCase()
  return !endpoint.includes("generativelanguage.googleapis.com")
    && !endpoint.includes(":embedcontent")
    && !model.includes("doubao-embedding-vision")
}

type AsyncLimiter = <T>(task: () => Promise<T>) => Promise<T>

function createAsyncLimiter(rawLimit: number | undefined): AsyncLimiter {
  const limit = clampUserConcurrency(rawLimit ?? 1)
  let active = 0
  const waiters: Array<() => void> = []
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < limit) {
      active++
    } else {
      // A queued resolver owns the permit transferred by the completing task;
      // it must not increment active again when it resumes.
      await new Promise<void>((resolve) => waiters.push(resolve))
    }
    try {
      return await task()
    } finally {
      const next = waiters.shift()
      if (next) next()
      else active--
    }
  }
}

// ── LanceDB v2 operations (via Rust Tauri commands) ──────────────────────

interface ChunkUpsertInput {
  chunkIndex: number
  chunkText: string
  headingPath: string
  embedding: number[]
}

async function vectorUpsertChunks(
  projectPath: string,
  pageId: string,
  chunks: ChunkUpsertInput[],
  fingerprint?: string,
  expectedContent?: string,
): Promise<void> {
  await invoke(fingerprint ? "vector_upsert_indexed_chunks" : "vector_upsert_chunks", {
    projectPath: normalizePath(projectPath),
    pageId,
    ...(fingerprint ? { fingerprint, expectedContent } : {}),
    chunks: chunks.map((c) => ({
      chunk_index: c.chunkIndex,
      chunk_text: c.chunkText,
      heading_path: c.headingPath,
      embedding: c.embedding.map((v) => Math.fround(v)),
    })),
  })
}

interface ChunkSearchResult {
  chunk_id: string
  page_id: string
  chunk_index: number
  chunk_text: string
  heading_path: string
  score: number
}

export async function vectorSearchChunks(
  projectPath: string,
  queryEmbedding: number[],
  topK: number,
): Promise<ChunkSearchResult[]> {
  return await invoke("vector_search_chunks", {
    projectPath: normalizePath(projectPath),
    queryEmbedding: queryEmbedding.map((v) => Math.fround(v)),
    topK,
  })
}

async function vectorDeletePage(projectPath: string, pageId: string): Promise<void> {
  await invoke("vector_delete_page", {
    projectPath: normalizePath(projectPath),
    pageId,
  })
}

const attemptedLegacyVectorCleanup = new Set<string>()
const legacyStemOwnerCounts = new Map<string, Promise<Map<string, number>>>()

function projectStemOwnerCounts(projectPath: string): Promise<Map<string, number>> {
  const pp = normalizePath(projectPath)
  const cached = legacyStemOwnerCounts.get(pp)
  if (cached) return cached
  const pending = Promise.resolve(listDirectory(`${pp}/wiki`)).then((tree) => {
    const counts = new Map<string, number>()
    const walk = (nodes: FileNode[]) => {
      for (const node of nodes) {
        if (node.is_dir && node.children) walk(node.children)
        else if (!node.is_dir && /\.md$/i.test(node.name)) {
          const stem = node.name.replace(/\.md$/i, "").toLowerCase()
          counts.set(stem, (counts.get(stem) ?? 0) + 1)
        }
      }
    }
    walk(tree)
    return counts
  }).catch(() => new Map<string, number>())
  legacyStemOwnerCounts.set(pp, pending)
  return pending
}

async function removeLegacyVectorIdIfSafe(projectPath: string, pageId: string): Promise<void> {
  if (!pageId.includes("/")) return
  const legacyId = pageId.split("/").pop() ?? ""
  if (!legacyId) return
  const cleanupKey = `${normalizePath(projectPath)}\0${legacyId}`
  if (attemptedLegacyVectorCleanup.has(cleanupKey)) return
  // A legacy basename can only be removed when exactly one wiki page owns the
  // stem. With siblings, the row may be the only vectors for another page.
  const ownerCounts = await projectStemOwnerCounts(projectPath)
  if ((ownerCounts.get(legacyId.toLowerCase()) ?? 0) !== 1) return
  attemptedLegacyVectorCleanup.add(cleanupKey)
  await vectorDeletePage(projectPath, legacyId).catch((error) => {
    attemptedLegacyVectorCleanup.delete(cleanupKey)
    console.warn(`[Embedding] Failed to remove legacy vector id "${legacyId}":`, error)
  })
}

async function vectorUpsertPageChunks(
  projectPath: string,
  pageId: string,
  rows: ChunkUpsertInput[],
  fingerprint?: string,
  expectedContent?: string,
): Promise<void> {
  await vectorUpsertChunks(projectPath, pageId, rows, fingerprint, expectedContent)
  await removeLegacyVectorIdIfSafe(projectPath, pageId)
}

async function vectorCountChunks(projectPath: string): Promise<number> {
  return await invoke("vector_count_chunks", {
    projectPath: normalizePath(projectPath),
  })
}

async function vectorClearChunks(projectPath: string): Promise<void> {
  await invoke("vector_clear_chunks", {
    projectPath: normalizePath(projectPath),
  })
}

async function vectorOptimizeChunks(projectPath: string): Promise<void> {
  await invoke("vector_optimize_chunks", {
    projectPath: normalizePath(projectPath),
  })
}

export async function legacyVectorRowCount(projectPath: string): Promise<number> {
  try {
    return await invoke("vector_legacy_row_count", {
      projectPath: normalizePath(projectPath),
    })
  } catch {
    return 0
  }
}

export async function dropLegacyVectorTable(projectPath: string): Promise<void> {
  await invoke("vector_drop_legacy", {
    projectPath: normalizePath(projectPath),
  })
}

export async function clearChunkVectorTable(projectPath: string): Promise<void> {
  await vectorClearChunks(projectPath)
}

async function optimizeChunkVectorTableBestEffort(projectPath: string): Promise<void> {
  try {
    await vectorOptimizeChunks(projectPath)
  } catch (err) {
    console.warn(
      `[Embedding] LanceDB chunk optimization failed: ${err instanceof Error ? err.message : err}`,
    )
  }
}

async function dropLegacyVectorTableBestEffort(projectPath: string): Promise<void> {
  try {
    await dropLegacyVectorTable(projectPath)
  } catch (err) {
    console.warn(
      `[Embedding] Legacy vector table cleanup failed: ${err instanceof Error ? err.message : err}`,
    )
  }
}

async function noteIncrementalVectorWrite(projectPath: string): Promise<void> {
  const pp = normalizePath(projectPath)
  const count = (incrementalOptimizeCounts.get(pp) ?? 0) + 1
  if (count < INCREMENTAL_OPTIMIZE_PAGE_THRESHOLD) {
    incrementalOptimizeCounts.set(pp, count)
    return
  }
  incrementalOptimizeCounts.set(pp, 0)
  await optimizeChunkVectorTableBestEffort(pp)
}

// ── Chunk enrichment ─────────────────────────────────────────────────────

/**
 * Build the text we actually embed for a chunk: page title + heading
 * breadcrumb + chunk content. The breadcrumb is the most important
 * context for a short chunk — a 300-char excerpt about "Mixture of
 * Experts" is far more findable when the embedded text explicitly
 * names its containing sections.
 */
function enrichChunkForEmbedding(
  pageTitle: string,
  chunk: Chunk,
  content: string,
): string {
  const parts: string[] = []
  if (pageTitle.trim().length > 0) parts.push(pageTitle.trim())
  if (chunk.headingPath.trim().length > 0) parts.push(chunk.headingPath.trim())
  parts.push(contextualizeWikiChunk(content, chunk.charStart, chunk.charEnd).trim())
  return parts.join("\n\n")
}

interface PreparedPageEmbedding {
  pageId: string
  rows: ChunkUpsertInput[]
  chunkCount: number
  failedChunks: number
  fingerprint?: string
  content: string
}

/** 内容和影响向量语义的配置共同决定版本；密钥轮换和并发调整不触发重算。 */
export async function pageEmbeddingFingerprint(title: string, content: string, cfg: EmbeddingConfig): Promise<string> {
  const configFingerprint = await embeddingConfigFingerprint(cfg)
  return `${configFingerprint}:${await sha256(JSON.stringify({ title, content }))}`
}

/** 单独记录配置版本，模型切换时整体重建，避免同一表混用不同向量空间。 */
async function embeddingConfigFingerprint(cfg: EmbeddingConfig): Promise<string> {
  const signature = JSON.stringify({
    // 完整小节装桶及结构拆分；策略版本变化时重建旧切片。
    pipeline: "wiki-ts-chunks-v5-complete-sections-5000",
    endpoint: cfg.endpoint.trim(), model: cfg.model.trim(),
    outputDimensionality: cfg.outputDimensionality ?? null,
    maxChunkChars: cfg.maxChunkChars ?? 1000,
    extraHeaders: Object.entries(cfg.extraHeaders ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  })
  return `ts-v1:${await sha256(signature)}`
}

/** 浏览器与后端共用的 UTF-8 SHA-256 表示，用于复核后端索引的正文版本。 */
async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return `sha256:${Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("")}`
}

interface IndexedPage {
  pageId: string
  fingerprint: string | null
  chunks: number
  backendRevision?: string | null
}

export async function listIndexedWikiPages(projectPath: string, cfg: EmbeddingConfig): Promise<IndexedPage[]> {
  return await invoke<IndexedPage[]>("vector_indexed_pages", { projectPath: normalizePath(projectPath), cfg }) ?? []
}

type PageEmbeddingPreparation =
  | { status: "ready"; page: PreparedPageEmbedding }
  | { status: "empty" }
  | { status: "failed"; reason: string }

/** @internal Exported for unit tests only. */
export function extractEmbeddingTitle(content: string, fallbackId: string): string {
  const title = parseFrontmatter(content).frontmatter?.title
  return typeof title === "string" && title.trim() ? title.trim() : fallbackId
}

async function preparePageEmbeddingRows(
  pageId: string,
  title: string,
  content: string,
  cfg: EmbeddingConfig,
  schedule: AsyncLimiter = createAsyncLimiter(cfg.concurrency),
): Promise<PageEmbeddingPreparation> {
  if (!cfg.enabled || !cfg.model) return { status: "empty" }

  const chunks = chunkWikiMarkdown(content, {
    targetChars: cfg.maxChunkChars ?? 1000,
    overlapChars: cfg.overlapChunkChars ?? 200,
  })
  if (chunks.length === 0) return { status: "empty" }

  const batchSize = Math.max(1, Math.min(64, Math.floor(cfg.batchSize ?? 1)))
  const tasks: Array<Promise<ChunkUpsertInput[]>> = []
  for (let offset = 0; offset < chunks.length; offset += batchSize) {
    const batch = chunks.slice(offset, offset + batchSize)
    const texts = batch.map((chunk) => enrichChunkForEmbedding(title, chunk, content))
    tasks.push((async () => {
      const vectors = batch.length > 1 && supportsOpenAiCompatibleBatch(cfg)
        ? await schedule(() => fetchBatchEmbeddings(texts, cfg))
        : null
      const resolved = vectors ?? await Promise.all(
        texts.map((text) => schedule(() => fetchEmbedding(text, cfg))),
      )
      return resolved.flatMap((embedding, index) => {
        if (!embedding) return []
        const chunk = batch[index]
        return [{
          chunkIndex: chunk.index,
          chunkText: chunk.text,
          headingPath: chunk.headingPath,
          embedding,
        }]
      })
    })())
  }
  const rows = (await Promise.all(tasks)).flat()
  rows.sort((a, b) => a.chunkIndex - b.chunkIndex)
  const failedChunks = chunks.length - rows.length

  if (rows.length === 0) {
    return {
      status: "failed",
      reason: getLastEmbeddingError() || "all chunks failed to embed",
    }
  }
  return {
    status: "ready",
    page: {
      pageId,
      rows,
      chunkCount: chunks.length,
      failedChunks,
      content,
      fingerprint: failedChunks === 0 ? await pageEmbeddingFingerprint(title, content, cfg) : undefined,
    },
  }
}

// ── Public API: embedPage / embedAllPages / searchByEmbedding ────────────

/**
 * Stable vector identity for a wiki page. Directory-qualified ids prevent
 * pages such as `sources/topic.md` and `entities/topic.md` from replacing
 * each other's chunks. Plain slugs remain valid for compatibility with
 * callers that do not have a page path.
 */
export function wikiPageIdFromPath(projectPath: string, pagePath: string): string {
  const pp = normalizePath(projectPath).replace(/\/$/, "")
  let normalized = normalizePath(pagePath)
  const absoluteWikiPrefix = `${pp}/wiki/`
  if (normalized.startsWith(absoluteWikiPrefix)) {
    normalized = normalized.slice(absoluteWikiPrefix.length)
  } else if (normalized.startsWith("wiki/")) {
    normalized = normalized.slice("wiki/".length)
  } else if (normalized.includes("/")) {
    return ""
  }
  return normalized.replace(/^\/+/, "").replace(/\.md$/i, "")
}

/**
 * Embed a wiki page: chunk → per-chunk embed → replace the page's
 * vectors in LanceDB in one batch. Every transient failure leaves the
 * existing v2 rows intact (empty upsert is a no-op Rust-side).
 *
 * Called by ingest.ts after writing a page to disk.
 */
export async function embedPage(
  projectPath: string,
  pageId: string,
  title: string,
  content: string,
  cfg: EmbeddingConfig,
  options?: {
    deferOptimization?: boolean
    /** 向量在锁外生成；由调用方在短提交内校验页面版本并写入，过期时返回 false。 */
    commit?: (write: () => Promise<void>) => Promise<boolean>
  },
): Promise<boolean> {
  if (!isWikiVectorPageId(pageId)) return false
  const t0 = performance.now()
  const prepared = await preparePageEmbeddingRows(pageId, title, content, cfg)

  if (prepared.status !== "ready" || prepared.page.failedChunks > 0) {
    if (prepared.status === "failed" || prepared.status === "ready") {
      console.log(
        `[Embedding] Kept previous vectors for "${pageId}" — page embedding is incomplete. See getLastEmbeddingError().`,
      )
    }
    return false
  }

  const write = () => vectorUpsertPageChunks(projectPath, pageId, prepared.page.rows, prepared.page.fingerprint, content)
  if (options?.commit) {
    if (!await options.commit(write)) return false
  } else {
    await write()
  }
  if (!options?.deferOptimization) {
    await noteIncrementalVectorWrite(projectPath)
  }
  const elapsed = Math.round(performance.now() - t0)
  console.log(
    `[Embedding] Indexed "${pageId}": ${prepared.page.rows.length}/${prepared.page.chunkCount} chunks (${prepared.page.failedChunks} skipped) in ${elapsed}ms`,
  )
  return true
}

export type EmbeddingReindexState =
  | { kind: "idle" }
  | { kind: "running"; projectPath: string; done: number; total: number }
  | { kind: "done"; projectPath: string; count: number; removed?: number; skipped?: number }
  | { kind: "error"; projectPath: string; message: string }

let embeddingReindexState: EmbeddingReindexState = { kind: "idle" }
const embeddingReindexListeners = new Set<() => void>()

export function getEmbeddingReindexState(): EmbeddingReindexState {
  return embeddingReindexState
}

export function subscribeEmbeddingReindexState(listener: () => void): () => void {
  embeddingReindexListeners.add(listener)
  return () => embeddingReindexListeners.delete(listener)
}

function setEmbeddingReindexState(state: EmbeddingReindexState): void {
  embeddingReindexState = state
  for (const listener of embeddingReindexListeners) listener()
}

function throwEmbeddingReindexError(projectPath: string, message: string): never {
  setEmbeddingReindexState({ kind: "error", projectPath, message })
  throw new Error(message)
}

async function parallelForEach<T>(
  items: T[],
  rawLimit: number | undefined,
  visit: (item: T) => Promise<void>,
): Promise<void> {
  const workerCount = Math.min(
    items.length,
    clampUserConcurrency(rawLimit ?? 1),
  )
  let next = 0
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (next < items.length) {
      const index = next++
      await visit(items[index])
    }
  }))
}

async function preparePageEmbeddingRowsWithRetry(
  pageId: string,
  title: string,
  content: string,
  cfg: EmbeddingConfig,
  attempts = 3,
  schedule: AsyncLimiter = createAsyncLimiter(cfg.concurrency),
): Promise<PageEmbeddingPreparation> {
  let best = await preparePageEmbeddingRows(pageId, title, content, cfg, schedule)
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    if (best.status === "empty") return best
    if (best.status === "ready" && best.page.failedChunks === 0) return best
    await new Promise((resolve) => setTimeout(resolve, attempt * 250))
    const candidate = await preparePageEmbeddingRows(pageId, title, content, cfg, schedule)
    if (
      candidate.status === "ready"
      && (best.status !== "ready" || candidate.page.failedChunks < best.page.failedChunks)
    ) {
      best = candidate
    }
  }
  return best
}

/**
 * Embed every wiki content page that isn't already indexed (or re-embed
 * all when `clearExisting === true`). Driven from Settings → Embedding or on
 * first enable. Skips structural pages (index / log / overview /
 * purpose / schema) — they're aggregate views, not retrieval targets.
 */
export function embedAllPages(
  projectPath: string,
  cfg: EmbeddingConfig,
  onProgress?: (done: number, total: number) => void,
  options?: { clearExisting?: boolean },
): Promise<number> {
  // 设置页与后台核对共用项目队列，避免重建清表和增量写入互相覆盖。
  const pp = normalizePath(projectPath)
  const previous = embeddingSyncRuns.get(pp) ?? Promise.resolve(0)
  const pending = previous.catch(() => 0).then(() => embedAllPagesInner(pp, cfg, onProgress, options))
  embeddingSyncRuns.set(pp, pending)
  void pending.finally(() => {
    if (embeddingSyncRuns.get(pp) === pending) embeddingSyncRuns.delete(pp)
  }).catch(() => {})
  return pending
}

const embeddingSyncRuns = new Map<string, Promise<number>>()

async function embedAllPagesInner(
  projectPath: string,
  cfg: EmbeddingConfig,
  onProgress?: (done: number, total: number) => void,
  options?: { clearExisting?: boolean },
): Promise<number> {
  if (!cfg.enabled || !cfg.model) return 0
  lastEmbeddingError = null

  const pp = normalizePath(projectPath)
  setEmbeddingReindexState({ kind: "running", projectPath: pp, done: 0, total: 0 })

  let tree: FileNode[]
  try {
    tree = await listDirectory(`${pp}/wiki`)
  } catch {
    if (options?.clearExisting) {
      const message = "Could not read wiki tree; existing index was left unchanged."
      setEmbeddingReindexState({ kind: "error", projectPath: pp, message })
      throw new Error(message)
    }
    try {
      // 整个 wiki 目录被删除时也清理遗留向量；后端逐页复核路径和项目可达性。
      const pages = await invoke<IndexedPage[]>("vector_indexed_pages", { projectPath: pp, cfg })
      const removed = pages?.length
        ? await invoke<number>("vector_prune_missing_pages", { projectPath: pp, pageIds: pages.map((page) => page.pageId) })
        : 0
      setEmbeddingReindexState({ kind: "done", projectPath: pp, count: 0, removed, skipped: 0 })
      return 0
    } catch (error) {
      return throwEmbeddingReindexError(pp, error instanceof Error ? error.message : String(error))
    }
  }

  const mdFiles: { id: string; path: string }[] = []
  function walk(nodes: FileNode[]) {
    for (const node of nodes) {
      if (node.is_dir && node.children) {
        walk(node.children)
      } else if (!node.is_dir && /\.md$/i.test(node.name)) {
        const id = wikiPageIdFromPath(pp, node.path)
        if (isWikiVectorPageId(id)) mdFiles.push({ id, path: node.path })
      }
    }
  }
  walk(tree)
  const scheduleEmbedding = createAsyncLimiter(cfg.concurrency)
  // LanceDB page replacement is intentionally serialized. The configured
  // concurrency applies to outbound embedding HTTP, not database writers.
  const scheduleVectorWrite = createAsyncLimiter(1)

  if (options?.clearExisting) {
    // 在请求模型和清空旧表前校验完整清单，避免一个旧文件名导致索引丢失。
    const invalidPages = mdFiles.flatMap((file) => {
      const reason = wikiPageIdError(file.id)
      return reason ? [`${file.id}: ${reason}`] : []
    })
    if (invalidPages.length > 0) {
      throwEmbeddingReindexError(
        pp,
        `页面名称校验失败（${invalidPages.length} 个）：\n${invalidPages.join("\n")}\nExisting index was left unchanged. 旧索引已保留，请修改名称及相关链接后重试。`,
      )
    }
    if (mdFiles.length === 0) {
      // 排除规则收紧后，即使只剩配置文件，也要清理它们的历史向量。
      const indexed = await invoke<IndexedPage[]>("vector_indexed_pages", { projectPath: pp, cfg })
      const excluded = (indexed ?? []).filter((page) => !isWikiVectorPageId(page.pageId))
      if (excluded.length > 0) {
        await invoke("vector_prune_missing_pages", { projectPath: pp, pageIds: excluded.map((page) => page.pageId) })
      }
      const existingChunks = await vectorCountChunks(pp).catch(() => 0)
      if (existingChunks > 0) {
        throwEmbeddingReindexError(
          pp,
          `Wiki tree returned no content pages, but ${existingChunks} chunks are currently indexed. Existing index was left unchanged.`,
        )
      }
      await clearChunkVectorTable(pp)
      await dropLegacyVectorTableBestEffort(pp)
      setEmbeddingReindexState({ kind: "done", projectPath: pp, count: 0 })
      return 0
    }

    const preparedPages: PreparedPageEmbedding[] = []
    const failures: string[] = []
    let attempted = 0
    await parallelForEach(mdFiles, cfg.concurrency, async (file) => {
      try {
        const content = await readFile(file.path)
        const title = extractEmbeddingTitle(content, file.id)
        const prepared = await preparePageEmbeddingRowsWithRetry(
          file.id,
          title,
          content,
          cfg,
          3,
          scheduleEmbedding,
        )
        if (prepared.status === "ready") {
          if (prepared.page.failedChunks > 0) {
            const reason = getLastEmbeddingError()
            failures.push(
              `${file.id}: ${prepared.page.failedChunks} of ${prepared.page.chunkCount} chunks failed to embed${reason ? ` (${reason})` : ""}`,
            )
          } else {
            preparedPages.push(prepared.page)
          }
        } else if (prepared.status === "failed") {
          failures.push(`${file.id}: ${prepared.reason}`)
        }
      } catch (err) {
        failures.push(`${file.id}: ${err instanceof Error ? err.message : String(err)}`)
      }
      attempted++
      setEmbeddingReindexState({
        kind: "running",
        projectPath: pp,
        done: attempted,
        total: mdFiles.length,
      })
      if (onProgress) onProgress(attempted, mdFiles.length)
    })

    if (failures.length > 0) {
      let updated = 0
      for (const page of preparedPages) {
        try {
          await vectorUpsertPageChunks(pp, page.pageId, page.rows, page.fingerprint, page.content)
          updated++
        } catch (err) {
          failures.push(
            `${page.pageId}: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      if (updated > 0) await optimizeChunkVectorTableBestEffort(pp)
      const error = `${failures.length} of ${mdFiles.length} pages could not be embedded (${failures[0]}). ${updated} successful page(s) were updated; failed pages kept their previous vectors and can be retried.`
      setEmbeddingReindexState({ kind: "error", projectPath: pp, message: error })
      throw new Error(error)
    }

    if (preparedPages.length === 0) {
      const existingChunks = await vectorCountChunks(pp).catch(() => 0)
      if (existingChunks > 0) {
        throwEmbeddingReindexError(
          pp,
          `Wiki tree has only empty content pages, but ${existingChunks} chunks are currently indexed. Existing index was left unchanged.`,
        )
      }
    }

    await clearChunkVectorTable(pp)

    let written = 0
    for (const page of preparedPages) {
      try {
        // The table was just cleared, so no legacy basename rows remain.
        await vectorUpsertChunks(pp, page.pageId, page.rows, page.fingerprint, page.content)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        throwEmbeddingReindexError(
          pp,
          `Rebuild write failed after clearing existing chunks (${page.pageId}: ${reason}). The rebuilt index may be incomplete; run re-index again after fixing the error.`,
        )
      }
      written++
      console.log(
        `[Embedding] Rebuilt "${page.pageId}": ${page.rows.length}/${page.chunkCount} chunks (${page.failedChunks} skipped)`,
      )
    }

    if (written > 0) {
      await optimizeChunkVectorTableBestEffort(pp)
    }
    // Forced rebuild succeeded, so the legacy v1 per-page table is obsolete
    // even when every readable content page was empty and no v2 rows were
    // written. Keep this outside the `written > 0` optimization guard.
    await dropLegacyVectorTableBestEffort(pp)

    setEmbeddingReindexState({ kind: "done", projectPath: pp, count: written })
    return written
  }

  // 先扫描内容指纹，只把实际变化和删除纳入进度总数。
  try {
    const pages = await listIndexedWikiPages(pp, cfg)
    const configFingerprint = await embeddingConfigFingerprint(cfg)
    const configChanged = pages.some((page) => page.fingerprint?.startsWith("ts-v1:")
      && !page.fingerprint.startsWith(`${configFingerprint}:`))
    const existing = new Map(pages.map((page) => [page.pageId, page]))
    const currentIds = new Set(mdFiles.map((file) => file.id))
    const deleted = [...existing.keys()].filter((id) => !currentIds.has(id))
    const changes: Array<{ id: string; title: string; content: string }> = []
    const failures: string[] = []
    let skipped = 0
    for (const file of mdFiles) {
      try {
        const reason = wikiPageIdError(file.id)
        if (reason) throw new Error(reason)
        const content = await readFile(file.path)
        const title = extractEmbeddingTitle(content, file.id)
        const fingerprint = await pageEmbeddingFingerprint(title, content, cfg)
        const indexedPage = existing.get(file.id)
        const backendMatches = indexedPage?.backendRevision
          && indexedPage.backendRevision === await sha256(content)
        if (indexedPage?.fingerprint === fingerprint || backendMatches) skipped++
        else changes.push({ id: file.id, title, content })
      } catch (error) {
        failures.push(`${file.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // 先识别删除和清空；没有可索引正文时直接清理，不能因配置变化陷入重建失败。
    if (configChanged && changes.some((file) => chunkWikiMarkdown(file.content, {
      targetChars: cfg.maxChunkChars ?? 1000, overlapChars: cfg.overlapChunkChars ?? 200,
    }).length > 0)) {
      return await embedAllPagesInner(pp, cfg, onProgress, { clearExisting: true })
    }
    let done = 0
    let indexed = 0
    let removed = 0
    const total = changes.length + deleted.length
    const progress = () => {
      setEmbeddingReindexState({ kind: "running", projectPath: pp, done, total })
      if (onProgress) onProgress(done, total)
    }
    setEmbeddingReindexState({ kind: "running", projectPath: pp, done, total })
    await parallelForEach(changes, cfg.concurrency, async (file) => {
      try {
        const prepared = await preparePageEmbeddingRows(file.id, file.title, file.content, cfg, scheduleEmbedding)
        if (prepared.status === "empty") {
          // 页面已清空，旧正文也应退出检索；空页面无需请求模型。
          if (existing.has(file.id)) {
            await scheduleVectorWrite(() => vectorDeletePage(pp, file.id))
            removed++
          }
        } else if (prepared.status === "ready" && prepared.page.failedChunks === 0) {
          await scheduleVectorWrite(() => vectorUpsertPageChunks(pp, file.id, prepared.page.rows, prepared.page.fingerprint, prepared.page.content))
          indexed++
        } else {
          failures.push(`${file.id}: ${getLastEmbeddingError() || "some chunks failed to embed"}`)
        }
      } catch (error) {
        failures.push(`${file.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      done++
      progress()
    })
    if (deleted.length > 0) {
      removed += await invoke<number>("vector_prune_missing_pages", { projectPath: pp, pageIds: deleted })
      done += deleted.length
      progress()
    }
    if (indexed > 0 || removed > 0) await optimizeChunkVectorTableBestEffort(pp)
    if (failures.length > 0) {
      throw new Error(`${failures.length} page(s) could not be synchronized (${failures[0]}). Failed pages kept their previous vectors; retry incremental sync after fixing the error.`)
    }
    setEmbeddingReindexState({ kind: "done", projectPath: pp, count: indexed, removed, skipped })
    return indexed
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return throwEmbeddingReindexError(pp, message)
  }
}

/**
 * Vector search over the v2 chunk store, shaped to stay API-compatible
 * with the pre-0.3.11 per-page interface. Under the hood:
 *   1. Embed the query.
 *   2. Over-fetch top-K × 3 chunks.
 *   3. Group by page_id; score each page as max(chunk_scores) plus
 *      0.3 × sum of the other chunks' scores (bounded — capped at
 *      1.0 - max_score), so a page with two good chunks outranks a
 *      page with one equally-good chunk and a weaker one.
 *   4. Sort pages by score, return top-K.
 *
 * The optional `matchedChunks` field gives callers the raw chunk
 * context when they want to surface "matched in this section" in
 * the UI. Existing callers can ignore it.
 */
export interface PageSearchResult {
  id: string
  score: number
  matchedChunks?: Array<{ text: string; headingPath: string; score: number }>
}

export async function searchByEmbedding(
  projectPath: string,
  query: string,
  cfg: EmbeddingConfig,
  topK: number = 10,
): Promise<PageSearchResult[]> {
  if (!cfg.enabled || !cfg.model) return []

  const queryEmb = await fetchEmbedding(query, cfg)
  if (!queryEmb) return []

  const t0 = performance.now()
  let rawChunks: ChunkSearchResult[] = []
  try {
    rawChunks = await vectorSearchChunks(projectPath, queryEmb, Math.max(topK * 3, 30))
  } catch (err) {
    console.log(`[Embedding] LanceDB chunk search failed: ${err instanceof Error ? err.message : err}`)
    return []
  }
  if (rawChunks.length === 0) return []

  // Group by page; keep every matched chunk's score so we can compute
  // a blended per-page score.
  const byPage = new Map<string, ChunkSearchResult[]>()
  for (const c of rawChunks) {
    const bucket = byPage.get(c.page_id)
    if (bucket) bucket.push(c)
    else byPage.set(c.page_id, [c])
  }

  const ranked: PageSearchResult[] = []
  for (const [pageId, chunks] of byPage.entries()) {
    chunks.sort((a, b) => b.score - a.score)
    const top = chunks[0].score
    const tail = chunks.slice(1).reduce((sum, c) => sum + c.score, 0)
    // Cap the tail contribution so many-weak-chunks can't drown a
    // single-strong-chunk page. 0.3 weight is empirical; adjust later
    // with real data.
    const blended = top + Math.min(tail * 0.3, Math.max(0, 1 - top))
    ranked.push({
      id: pageId,
      score: blended,
      matchedChunks: chunks.slice(0, 3).map((c) => ({
        text: c.chunk_text,
        headingPath: c.heading_path,
        score: c.score,
      })),
    })
  }
  ranked.sort((a, b) => b.score - a.score)

  const elapsed = Math.round(performance.now() - t0)
  console.log(
    `[Embedding] LanceDB chunk search: ${rawChunks.length} chunks → ${ranked.length} pages in ${elapsed}ms`,
  )

  return ranked.slice(0, topK)
}

/**
 * Remove a page's embeddings from the v2 index. Called from the
 * source-delete flow so orphaned chunks don't pollute future searches.
 */
export async function removePageEmbedding(
  projectPath: string,
  pageId: string,
): Promise<void> {
  try {
    await vectorDeletePage(projectPath, pageId)
    await removeLegacyVectorIdIfSafe(projectPath, pageId)
  } catch {
    // non-critical
  }
}

/**
 * Total chunks in the v2 index. Surfaces "N chunks indexed" status
 * in Settings.
 */
export async function getEmbeddingCount(projectPath: string): Promise<number> {
  try {
    return await vectorCountChunks(projectPath)
  } catch {
    return 0
  }
}
