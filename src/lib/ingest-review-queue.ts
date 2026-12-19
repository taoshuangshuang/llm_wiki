/** 应用级后台审阅调度：以 run 内持久请求为准，视图卸载不影响执行。 */
import { getTaskLlmConfig } from "./llm-task-routing"
import { hasUsableLlm } from "./has-usable-llm"
import { loadIngestRun, recoverIngestRun, updateIngestRun } from "./ingest-run"
import { abortIngestReviewExecution, publishInterruptedIngestReview, runIngestReview } from "./ingest-review"
import { useWikiStore } from "@/stores/wiki-store"
import { listIngestRunSummaries, listIngestDocumentSummaries } from "./ingest-history-summary"
import { withIngestPipeline } from "./ingest-pipeline"
import { queueChangedConflicts, recheckNextConflict } from "./conflict-recheck"

let projectPath = ""
let epoch = 0
let controller: AbortController | undefined
let running: Promise<void> | undefined
let runningId = ""
let wakeRequested = false

// 配置补齐后唤醒持久请求；挂载、卸载导入页面不参与任务生命周期。
useWikiStore.subscribe((state, previous) => {
  if (state.dataVersion !== previous.dataVersion || state.llmConfig !== previous.llmConfig || state.providerConfigs !== previous.providerConfigs || state.taskModelRouting !== previous.taskModelRouting || state.projectLlmOverride !== previous.projectLlmOverride) {
    if (projectPath) wakeIngestReviewQueue(projectPath)
  }
})

async function drain(path: string, executionEpoch: number): Promise<void> {
  let scannedConflicts = false
  while (projectPath === path && epoch === executionEpoch) {
    const progressed = await withIngestPipeline(async (lease) => {
      if (projectPath !== path || epoch !== executionEpoch) return false
      const archivedDocuments = new Set((await listIngestDocumentSummaries(path)).filter((document) => document.archived).map((document) => document.documentRunId))
      const records = (await listIngestRunSummaries(path)).filter((run) => !archivedDocuments.has(run.documentRunId ?? ""))
      for (const old of records.filter((run) => !run.archived && !run.reviewRetry && run.reviewRequested && run.reviewStatus === "pending" && records.some((newer) => newer.sourceIdentity === run.sourceIdentity && (newer.documentSourceRevision ?? newer.sourceRevision) !== (run.documentSourceRevision ?? run.sourceRevision) && newer.createdAt > run.createdAt))) {
        await updateIngestRun(path, old.runId, (run) => { run.reviewStatus = "superseded"; run.reviewRequested = false })
        old.reviewStatus = "superseded"; old.reviewRequested = false
      }
      const next = records.filter((run) => !run.archived && !archivedDocuments.has(run.documentRunId ?? "") && run.reviewRequested && run.reviewStatus === "pending" && run.writeStatus !== "running" && Object.keys(run.pages).length).sort((a, b) => a.createdAt - b.createdAt)[0]
      const config = getTaskLlmConfig("ingest")
      if (!next) {
        if (!scannedConflicts) {
          await queueChangedConflicts(path)
          scannedConflicts = true
        }
        return hasUsableLlm(config) ? "conflict" as const : false
      }
      if (!hasUsableLlm(config)) return false
      if (projectPath !== path || epoch !== executionEpoch) return false
      const runController = new AbortController()
      const executionId = crypto.randomUUID()
      // 与人工归档使用同一记录锁认领，避免按过期列表启动已归档或已取消的审阅。
      let claimed = false
      await updateIngestRun(path, next.runId, (run) => {
        if (projectPath !== path || epoch !== executionEpoch || run.archived || !run.reviewRequested || run.reviewStatus !== "pending" || run.writeStatus === "running") return
        run.reviewStatus = "running"
        run.reviewExecutionId = executionId
        claimed = true
      })
      if (!claimed) return true
      controller = runController
      runningId = next.runId
      try {
        await runIngestReview(path, next.runId, config, runController.signal, executionId, lease)
      } catch (error) {
        const interrupted = epoch !== executionEpoch
        await updateIngestRun(path, next.runId, (run) => {
          if (run.reviewExecutionId !== executionId) return
          run.reviewStatus = interrupted ? "pending" : runController.signal.aborted ? "cancelled" : "incomplete"
          run.reviewRequested = interrupted
          run.reviewError = error instanceof Error ? error.message : String(error)
        })
      } finally { if (controller === runController) { controller = undefined; runningId = "" } }
      return true
    })
    if (!progressed) return
    if (progressed === "conflict") {
      if (projectPath !== path || epoch !== executionEpoch) return
      // 既有待办复核用当前页面并在提交时复验版本，网络等待不占子块的写入与首次审阅执行位。
      const runController = new AbortController()
      controller = runController
      try {
        if (!await recheckNextConflict(path, getTaskLlmConfig("ingest"), runController.signal)) return
      } catch (error) {
        if (runController.signal.aborted) return
        throw error
      } finally {
        if (controller === runController) controller = undefined
      }
    }
  }
}

export async function retryConflictReview(path: string, id: string): Promise<void> {
  await queueChangedConflicts(path, undefined, id)
  wakeIngestReviewQueue(path)
}

/** 唤醒持久审阅请求；子块审阅沿用串行流水线的执行位。 */
export function wakeIngestReviewQueue(path: string): void {
  if (path !== projectPath) return
  wakeRequested = true
  if (running) return
  wakeRequested = false
  const executionEpoch = epoch
  const execution = drain(path, executionEpoch).catch((error) => console.error("后台审阅调度失败，持久请求已保留", error)).finally(() => {
    if (running !== execution) return
    running = undefined
    if (wakeRequested && projectPath === path) wakeIngestReviewQueue(path)
  })
  running = execution
}

export async function restoreIngestReviewQueue(path: string): Promise<void> {
  await pauseIngestReviewQueue()
  projectPath = path
  const { loadIngestDocument, ensureDocumentRuns } = await import("./ingest-document")
  const documents = await listIngestDocumentSummaries(path)
  const archivedDocuments = new Set(documents.filter((document) => document.archived).map((document) => document.documentRunId))
  let records = await listIngestRunSummaries(path)
  const existing = new Map(records.map((record) => [record.runId, record]))
  let createdMissing = false
  for (const document of documents) {
    if (document.archived) continue
    for (const chunk of document.chunks) {
      const record = existing.get(chunk.runId)
      // 保留原 ensureDocumentRuns 的身份校验，不能因跳过已完成全文而绕过。
      if (record && (record.documentRunId !== document.documentRunId || record.chunk?.id !== chunk.id || record.sourceRevision !== chunk.sourceRevision)) {
        throw new Error(`Child ingest identity does not match document plan: ${chunk.runId}`)
      }
    }
    if (document.chunks.every((chunk) => existing.has(chunk.runId))) continue
    await ensureDocumentRuns(path, await loadIngestDocument(path, document.documentRunId))
    createdMissing = true
  }
  if (createdMissing) records = await listIngestRunSummaries(path)
  for (const record of records) {
    if (record.archived || archivedDocuments.has(record.documentRunId ?? "")) continue
    // 已完成且没有写入意图的历史无需再次解析全部证据。
    if (!record.pending && record.generationStatus !== "running" && record.writeStatus !== "running" && record.reviewStatus !== "running") continue
    const run = await recoverIngestRun(path, record.runId)
    if (run.generationStatus === "running") await updateIngestRun(path, run.runId, (state) => { state.generationStatus = "pending" })
    if (run.writeStatus === "running") await updateIngestRun(path, run.runId, (state) => { state.writeStatus = Object.keys(state.pages).length ? "partial" : "failed"; state.writeError = "应用中断，可继续补写" })
    if (run.reviewStatus === "running") await updateIngestRun(path, run.runId, (state) => { state.reviewStatus = "pending"; state.reviewRequested = true })
  }
  wakeIngestReviewQueue(path)
}

/** 项目切换等待已发出的短持久化结束，避免旧结果写入新项目 Store。 */
export async function pauseIngestReviewQueue(): Promise<void> {
  const pathBeforePause = projectPath
  epoch++
  projectPath = ""
  controller?.abort()
  controller = undefined
  runningId = ""
  running = undefined
  if (!pathBeforePause) return
  abortIngestReviewExecution(pathBeforePause)
  // 模型可能忽略取消；只等待已发出的记录写入，不等待网络回调。
  const { withProjectLock } = await import("./project-mutex")
  for (const run of await listIngestRunSummaries(pathBeforePause)) {
    if (run.reviewStatus === "running") await updateIngestRun(pathBeforePause, run.runId, (state) => { state.reviewStatus = "pending"; state.reviewRequested = true; delete state.reviewExecutionId })
  }
  await withProjectLock(pathBeforePause, async () => {})
}

export async function retryIngestReview(path: string, runId: string, affectedPages: string[] = []): Promise<void> {
  // 关联页来自持久化审阅材料，只接受 Wiki 正文路径，不能借重查读取项目外文件。
  for (const page of affectedPages) {
    if (!page.startsWith("wiki/") || !page.endsWith(".md") || /[\\\x00-\x1f:]/.test(page) || page.split("/").some((part) => !part || part.startsWith("."))) throw new Error(`核查页面路径无效：${page}`)
  }
  const previous = await loadIngestRun(path, runId)
  if (previous.reviewStatus === "running") return
  if (previous.writeStatus === "running") throw new Error("来源正在写入，请在写入结束后重试审阅")
  await updateIngestRun(path, runId, (run) => {
    if (run.archived !== previous.archived || run.revision !== previous.revision || run.reviewStatus === "running") throw new Error("任务状态已变化，请刷新后重新核查")
    run.reviewRetry = {
      paths: [...new Set([...(run.reviewRetry?.paths ?? []), ...affectedPages])],
      all: run.reviewStatus === "complete" || Boolean(run.reviewRetry?.all),
      previousError: run.reviewError ?? run.reviewRetry?.previousError,
    }
    // 人工明确重查可以重新打开归档记录；自动恢复和普通缓存命中不能撤销忽略决定。
    run.archived = false
    delete run.reviewDismissal
    run.reviewStatus = "pending"; run.reviewRequested = true; delete run.reviewError
  })
  if (previous.documentRunId) {
    const { updateIngestDocument } = await import("./ingest-document")
    await updateIngestDocument(path, previous.documentRunId, (document) => { document.archived = false })
  }
  wakeIngestReviewQueue(path)
}

export async function cancelIngestReview(path: string, runId: string): Promise<void> {
  await updateIngestRun(path, runId, (run) => { run.reviewStatus = "cancelled"; run.reviewRequested = false; delete run.reviewExecutionId })
  abortIngestReviewExecution(path, runId)
  if (path === projectPath && runningId === runId) {
    epoch++
    controller?.abort()
    controller = undefined
    runningId = ""
    running = undefined
    wakeIngestReviewQueue(path)
  }
  await publishInterruptedIngestReview(path, runId)
}
