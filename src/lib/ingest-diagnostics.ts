/** 持久化入库现场：保留各阶段的真实输入输出、错误和页面快照，不参与生成决策。 */
import { createDirectory, readFile, writeFile } from "@/commands/fs"
import type { LlmConfig } from "@/stores/wiki-store"
import { normalizePath } from "./path-utils"
import { sourceIdentityForPath } from "./source-identity"
import { observeLlmCalls, type LlmObservation, type ObservedLlmCall } from "./llm-observer"
import type { StreamCompletion } from "./llm-client"
import { IngestProcessLog } from "./ingest-process-log"

type RunStatus = "running" | "completed" | "failed" | "cancelled" | "skipped"
interface CallSummary { file?: string; stage: string; status: RunStatus | "truncated" }
interface PageSnapshot { before?: string; after?: string; readError?: string }

/** 每次尝试独立目录；失败重试和成功缓存命中都不会覆盖前次证据。 */
export class IngestDiagnostics {
  readonly runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID()}`
  readonly directory: string
  readonly config: LlmConfig
  readonly process: IngestProcessLog
  private queue = Promise.resolve()
  private unavailable = false
  private pages: Record<string, PageSnapshot> = {}
  private dirtyPages = new Set<string>()
  private events: Array<{ at: string; stage: string; detail: unknown }> = []
  private pendingCalls = new Set<Promise<void>>()
  private sourceSkipped = false
  private manifest: {
    version: number; runId: string; mode: string; sourcePath: string; sourceIdentity: string
    startedAt: string; finishedAt?: string; status: RunStatus; cacheHit: boolean
    calls: CallSummary[]; writtenPaths: string[]; error?: unknown
  }

  constructor(private projectPath: string, sourcePath: string, config: LlmConfig, mode = "auto", detailed?: boolean) {
    this.projectPath = normalizePath(projectPath).replace(/\/+$/, "")
    this.directory = `${this.projectPath}/.llm-wiki/ingest-diagnostics/${this.runId}`
    this.process = new IngestProcessLog(this.projectPath, sourcePath, this.runId, mode, detailed)
    this.manifest = {
      version: 1, runId: this.runId, mode, sourcePath,
      sourceIdentity: sourceIdentityForPath(projectPath, sourcePath),
      startedAt: new Date().toISOString(), status: "running", cacheHit: false, calls: [], writtenPaths: [],
    }
    this.config = this.observe(config)
  }

  /** 图片描述可能使用另一组配置，也要绑定到同一次导入。 */
  observe(config: LlmConfig): LlmConfig {
    this.process.registerSecrets(config)
    return observeLlmCalls(config, (call) => this.beginCall(call))
  }

  /** 先写入运行状态，便于识别应用异常退出留下的未结束任务。 */
  async start(): Promise<void> {
    this.process.record("execution-start", { ...this.manifest, appVersion: typeof __APP_VERSION__ === "undefined" ? "unknown" : __APP_VERSION__ })
    await this.save("manifest.json", this.manifest)
  }

  /** 诊断写入不替代业务异常；无论成功、失败或取消，都结束本次记录。 */
  async run<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    await this.start()
    try {
      const result = await operation()
      this.process.record("execution-result", { result })
      const failed = Array.isArray(result) ? result.length === 0
        : this.manifest.calls.some((call) => call.status === "failed")
      await this.finish(signal?.aborted ? "cancelled" : this.sourceSkipped ? "skipped" : failed ? "failed" : "completed")
      return result
    } catch (error) {
      await this.finish(signal?.aborted ? "cancelled" : "failed", error)
      throw error
    }
  }

  /** 明确记录前置过滤，避免空结果被诊断层误判为失败。 */
  skipSource(reason: unknown): void {
    this.sourceSkipped = true
    this.event("source-skipped", reason)
  }

  /** 固定文件名由调用方代码控制；不允许模型输出决定诊断目录。 */
  save(name: string, value: unknown): Promise<void> {
    if (!this.process.detailed) return this.queue
    if (name !== "manifest.json" && name !== "events.json" && !name.startsWith("call-")) this.process.record("snapshot", { name, value })
    if (this.unavailable) return this.queue
    let contents: string
    try { contents = JSON.stringify(this.process.sanitize(value), null, 2) }
    catch { this.disable(); return this.queue }
    this.queue = this.queue.then(async () => {
      if (this.unavailable) return
      try {
        await createDirectory(this.directory)
        await writeFile(`${this.directory}/${name}`, contents)
      } catch { this.disable() }
    })
    return this.queue
  }

  /** 保存阶段决策和程序处理结果，不把它们混入模型正文。 */
  event(stage: string, detail: unknown = {}): void {
    this.process.record("decision", detail, stage)
    if (!this.process.detailed || this.unavailable) return
    this.events.push({ at: new Date().toISOString(), stage, detail })
    void this.save("events.json", this.events)
  }

  /** 区分复用已有页面与重新调用模型的任务。 */
  cache(hit: boolean): void {
    this.manifest.cacheHit = hit
    this.event("cache", { hit })
    void this.save("manifest.json", this.manifest)
  }

  /** 每个页面只保留本轮首次修改前的版本。 */
  beforeWrite(path: string, content: string): void {
    if (!this.process.detailed || this.unavailable) return
    this.pages[path] ??= { before: content }
    this.dirtyPages.add(path)
    void this.save("pages.json", this.pages)
  }

  /** 统一记录项目相对路径，供最终快照和任务清单使用。 */
  fileWritten(path: string): void {
    const normalized = normalizePath(path)
    const relative = normalized.startsWith(`${this.projectPath}/`) ? normalized.slice(this.projectPath.length + 1) : normalized
    if (!this.manifest.writtenPaths.includes(relative)) this.manifest.writtenPaths.push(relative)
    if (this.process.detailed) this.dirtyPages.add(relative)
  }

  /** 在短提交内只采集本轮变更的页面，避免重复读全量结果或混入其他任务后续写入。 */
  async capturePages(): Promise<void> {
    if (!this.process.detailed || this.unavailable) return
    const paths = [...this.dirtyPages]
    this.dirtyPages.clear()
    if (!paths.length) return
    for (const path of paths) {
      this.pages[path] ??= {}
      try { this.pages[path].after = await readFile(`${this.projectPath}/${path}`) }
      catch (error) { this.pages[path].readError = String(error) }
    }
    await this.save("pages.json", this.pages)
  }

  /** 等待在途调用日志并保存任务最终状态，保留原始业务异常。 */
  async finish(status: RunStatus, error?: unknown): Promise<void> {
    // 部分旧调用方在 onDone 回调中提前继续执行；也等待这些调用的最后一次诊断落盘。
    await Promise.allSettled([...this.pendingCalls])
    this.manifest.status = status
    this.manifest.finishedAt = new Date().toISOString()
    if (error !== undefined) this.manifest.error = error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) }
    await this.save("manifest.json", this.manifest)
    await this.queue
    this.process.record("execution-finish", {
      status, error, writtenPaths: this.manifest.writtenPaths,
      elapsedMs: Date.parse(this.manifest.finishedAt) - Date.parse(this.manifest.startedAt),
    })
    await this.process.flush()
  }

  /** 记录不可用时只警告一次，避免磁盘故障反复干扰导入。 */
  private disable(): void {
    if (this.unavailable) return
    this.unavailable = true
    console.warn("[ingest:diagnostics] 诊断记录保存失败，本次导入继续；请检查磁盘空间和项目目录权限。")
  }

  /** 为单次模型调用分配文件，并定期保存流式返回的中间正文。 */
  private beginCall(call: ObservedLlmCall): LlmObservation | undefined {
    const processCall = this.process.observeCall(call)
    const summary: CallSummary = { stage: call.stage, status: "running" }
    this.manifest.calls.push(summary)
    let settle!: () => void
    const finished = new Promise<void>((resolve) => { settle = resolve })
    this.pendingCalls.add(finished)
    const markFinished = () => {
      settle()
      this.pendingCalls.delete(finished)
    }
    if (!this.process.detailed || this.unavailable) {
      return {
        ...processCall,
        error: (error) => {
          summary.status = "failed"
          processCall.error(error)
        },
        finish: async (aborted) => {
          try { await processCall.finish(aborted) }
          finally { markFinished() }
        },
      }
    }
    const file = `call-${String(this.manifest.calls.length).padStart(4, "0")}.json`
    summary.file = file
    const record: {
      stage: string; startedAt: string; finishedAt?: string; model: unknown
      messages: ObservedLlmCall["messages"]; overrides: ObservedLlmCall["overrides"]
      requests: Array<{ url: string; body: unknown; status?: number }>
      response: { content: string }; completion?: StreamCompletion; error?: unknown; status: CallSummary["status"]
      transportResponse: { tail: string; observedChars: number; tailOnly: boolean }
    } = {
      stage: call.stage, startedAt: new Date().toISOString(),
      model: call.config, messages: call.messages, overrides: call.overrides,
      requests: [], response: { content: "" }, status: "running",
      transportResponse: { tail: "", observedChars: 0, tailOnly: false },
    }
    let dirty = false
    const persist = () => this.save(file, record)
    // 最多每三秒保存一次中间正文；请求前和调用结束时强制落盘。
    const timer = setInterval(() => {
      if (dirty) { dirty = false; void persist() }
    }, 3000)
    void persist()
    void this.save("manifest.json", this.manifest)
    return {
      request: async (url, body) => { await processCall.request(url, body); record.requests.push({ url, body }); await persist() },
      httpStatus: (status) => {
        processCall.httpStatus(status)
        const request = record.requests[record.requests.length - 1]
        if (request) request.status = status
        dirty = true
      },
      transportError: (error, attempt) => { processCall.transportError?.(error, attempt) },
      structuredOutputFallback: processCall.structuredOutputFallback,
      rawResponse: (text) => {
        processCall.rawResponse(text)
        const raw = record.transportResponse
        raw.observedChars += text.length
        raw.tail = (raw.tail + text).slice(-65536)
        raw.tailOnly = raw.observedChars > raw.tail.length
        dirty = true
      },
      token: (text) => { processCall.token(text); if (!this.unavailable) { record.response.content += text; dirty = true } },
      done: (completion) => { processCall.done(completion); record.completion = completion },
      error: (error) => {
        processCall.error(error)
        record.error = error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) }
      },
      finish: async (aborted) => {
        clearInterval(timer)
        record.status = aborted ? "cancelled" : record.error ? "failed" : record.completion?.truncated ? "truncated" : "completed"
        record.finishedAt = new Date().toISOString()
        summary.status = record.status
        try { await processCall.finish(aborted); await persist(); await this.save("manifest.json", this.manifest) }
        finally { markFinished() }
      },
    }
  }
}
