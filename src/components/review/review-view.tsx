import { useCallback, useEffect, useMemo, useState } from "react"
import {
  CheckCircle2,
  MessageSquare,
  X,
  Check,
  Trash2,
  RotateCcw,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { useReviewStore, type ReviewItem } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { readFile, deleteFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { refreshProjectFileTree } from "@/lib/project-file-tree-refresh"
import { createPagesFromReview } from "@/lib/review-create-page"
import { cleanAssistantContentForWikiSave, titleFromCleanAssistantContent } from "@/lib/chat-save-to-wiki"
import { useTranslation } from "react-i18next"
import { openReviewConversation } from "@/lib/review-chat"
import { useChatStore } from "@/stores/chat-store"
import { FileApprovalPanel } from "@/components/review/file-approval-panel"
import { reviewTypeConfig } from "@/components/review/review-type-config"
import { isLegacyMergeNotice, isPageTargetFailure, pageTargetFailureNote } from "@/lib/merge-review"
import { retryConflictReview, retryIngestReview } from "@/lib/ingest-review-queue"
import { needsReviewAttention, reviewImportance } from "@/lib/review-priority"
import { runReviewCodeAnalysis } from "@/lib/review-code-analysis"
import { CodeAnalysisDetails } from "./code-analysis-details"
import { ReviewDocumentLink } from "./review-document-link"

export function ReviewView() {
  const { t } = useTranslation()
  const items = useReviewStore((s) => s.items)
  const resolveItem = useReviewStore((s) => s.resolveItem)
  const dismissItem = useReviewStore((s) => s.dismissItem)
  const clearResolved = useReviewStore((s) => s.clearResolved)
  const setItems = useReviewStore((s) => s.setItems)
  const project = useWikiStore((s) => s.project)
  const runFilter = useWikiStore((s) => s.reviewRunFilter)
  const importance = useWikiStore((s) => s.reviewImportanceFilter)
  const typeFilter = useWikiStore((s) => s.reviewTypeFilter)
  const [refreshing, setRefreshing] = useState(false)
  const [selectedReviewIds, setSelectedReviewIds] = useState<Set<string>>(() => new Set())
  const [workingReviewIds, setWorkingReviewIds] = useState<Set<string>>(() => new Set())
  const [reviewErrors, setReviewErrors] = useState<Record<string, string>>({})
  const [queuedReviewIds, setQueuedReviewIds] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    useWikiStore.setState({ reviewImportanceFilter: "important", reviewTypeFilter: "all" })
    setSelectedReviewIds(new Set())
  }, [project?.id, runFilter])
  useEffect(() => { setSelectedReviewIds(new Set()); useWikiStore.setState({ reviewTypeFilter: "all" }) }, [importance])

  const setReviewWorking = useCallback((id: string, working: boolean) => {
    setWorkingReviewIds((current) => {
      const next = new Set(current)
      if (working) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const setReviewError = useCallback((id: string, error: unknown | null) => {
    setReviewErrors((current) => {
      const next = { ...current }
      if (error === null) delete next[id]
      else next[id] = error instanceof Error ? error.message : String(error)
      return next
    })
  }, [])

  // Reload review items from disk. The review pane has no equivalent of
  // lint's re-run, so external writers — the resolve API, another window,
  // a manual edit of review.json — would otherwise stay invisible until
  // the project is reopened.
  const handleRefresh = useCallback(async () => {
    if (!project || refreshing) return
    setRefreshing(true)
    try {
      const { loadReviewItems } = await import("@/lib/persist")
      const loaded = await loadReviewItems(project.path)
      setItems(loaded)
      setSelectedReviewIds(new Set())
    } catch (err) {
      console.error("Failed to refresh review items:", err)
    } finally {
      setRefreshing(false)
    }
  }, [project, refreshing, setItems])

  const handleResolve = useCallback(async (id: string, action: string) => {
    const pp = project ? normalizePath(project.path) : ""
    const item = items.find((i) => i.id === id)
    if (action === "__verify_code__" && project && item) {
      setReviewWorking(id, true)
      setReviewError(id, null)
      try {
        const state = useWikiStore.getState()
        await runReviewCodeAnalysis(pp, item, state.llmConfig, state.outputLanguage)
      } catch (error) { setReviewError(id, error) }
      finally { setReviewWorking(id, false) }
      return
    }
    if (action === "__retry_conflict__" && project && item) {
      setReviewWorking(id, true)
      setReviewError(id, null)
      try { await retryConflictReview(pp, id) }
      catch (error) { setReviewError(id, error) }
      finally { setReviewWorking(id, false) }
      return
    }
    if (action === "__recheck_merge__" && project && item?.runIds?.length) {
      setReviewWorking(id, true)
      setReviewError(id, null)
      try {
        for (const runId of item.runIds) await retryIngestReview(pp, runId, item.affectedPages)
        setQueuedReviewIds((current) => new Set([...current, id]))
      } catch (error) { setReviewError(id, error) }
      finally { setReviewWorking(id, false) }
      return
    }
    if (item?.schemaVersion === 2 && action === "acknowledge") { resolveItem(id, "已审阅"); return }
    // 历史事项仍可能携带研究动作；审阅页不再执行这些操作。
    if (action === "__deep_research__" || actionLooksLikeResearch(action)) return

    if (action.startsWith("save:") && project) {
      // Decode and save the content to wiki
      try {
        setReviewWorking(id, true)
        setReviewError(id, null)
        const encoded = action.slice(5)
        const content = decodeURIComponent(atob(encoded))

        const cleanContent = cleanAssistantContentForWikiSave(content)
        const title = titleFromCleanAssistantContent(cleanContent)
        const [created] = await createPagesFromReview(pp, {
          ...(item ?? { id, options: [], resolved: false, createdAt: 0 }),
          type: "suggestion",
          title,
          description: cleanContent,
        }, "Save to Wiki", useWikiStore.getState().llmConfig, cleanContent)

        await refreshProjectFileTree(pp, {
          projectId: project.id,
          bumpDataVersion: true,
        })
        useWikiStore.getState().openFileInPreview(created.filePath, created.pageContent)

        resolveItem(id, "Saved to Wiki")
      } catch (err) {
        console.error("Failed to save to wiki from review:", err)
        setReviewError(id, err)
      } finally {
        setReviewWorking(id, false)
      }
    } else if ((action.startsWith("open:") || actionLooksLikeOpen(action)) && project) {
      // Open a page in the right-side preview without resolving the
      // review item. Viewing is not the same as accepting / fixing it.
      const page = action.startsWith("open:")
        ? action.slice(5)
        : item?.affectedPages?.[0] ?? item?.sourcePath ?? ""
      if (!page) return
      const normalizedPage = normalizePath(page)
      const candidates = normalizedPage.startsWith(pp)
        ? [normalizedPage]
        : normalizedPage.startsWith("wiki/") || normalizedPage.startsWith("raw/")
          ? [`${pp}/${normalizedPage}`, `${pp}/${normalizedPage}.md`]
          : [`${pp}/wiki/${normalizedPage}`, `${pp}/wiki/${normalizedPage}.md`]
      for (const path of candidates) {
        try {
          const content = await readFile(path)
          useWikiStore.getState().openFileInPreview(path, content)
          return
        } catch {
          // try next
        }
      }
    } else if (action.startsWith("delete:") && project) {
      // Delete a file
      const filePath = action.slice(7)
      try {
        setReviewWorking(id, true)
        setReviewError(id, null)
        await deleteFile(filePath)
        await refreshProjectFileTree(pp, {
          projectId: project.id,
          bumpDataVersion: true,
        })
        resolveItem(id, "Deleted")
      } catch (err) {
        console.error("Failed to delete:", err)
        setReviewError(id, err)
      } finally {
        setReviewWorking(id, false)
      }
    } else if (
      (action.startsWith("__create_page__:") || actionLooksLikeCreate(action))
      && project
    ) {
      // Create a wiki page from the review item's content. Accepts both
      // the `__create_page__:` sentinel (kept for historical saved actions) and actions that heuristically look like
      // a create instruction.
      const realAction = action.startsWith("__create_page__:")
        ? action.slice("__create_page__:".length)
        : action
      if (item) {
        try {
          setReviewWorking(id, true)
          setReviewError(id, null)
          const created = await createPagesFromReview(pp, item, realAction, useWikiStore.getState().llmConfig)

          await refreshProjectFileTree(pp, {
            projectId: project.id,
            bumpDataVersion: true,
          })
          const first = created[0]
          if (first) useWikiStore.getState().openFileInPreview(first.filePath, first.pageContent)

          resolveItem(id, created.length === 1
            ? `Created: wiki/${created[0].dir ? `${created[0].dir}/` : ""}${created[0].fileName}`
            : `Created ${created.length} pages`)
        } catch (err) {
          console.error("Failed to create page from review:", err)
          setReviewError(id, err)
        } finally {
          setReviewWorking(id, false)
        }
      } else {
        resolveItem(id, action)
      }
    } else {
      resolveItem(id, action)
    }
  }, [project, items, resolveItem, setReviewError, setReviewWorking])

  // 未处理的冲突、结构规范和内容遗漏置顶，同一优先级保留原有顺序。
  const priority: Record<ReviewItem["type"], number> = { merge: 0, contradiction: 1, coverage: 2, structure: 3, "missing-page": 4, duplicate: 5, suggestion: 6, confirm: 7 }
  const scopedItems = items.filter((item) => !item.hidden && !item.supersededBy && (!runFilter || item.runIds?.includes(runFilter)))
  const outsideImportantCount = items.filter(needsReviewAttention).length - scopedItems.filter(needsReviewAttention).length
  const importanceItems = scopedItems.filter((item) => reviewImportance(item) === importance)
  // 类型过滤在重要程度之内生效；计数只统计待处理项。
  const pendingByType = useMemo(() => {
    const counts = new Map<ReviewItem["type"], number>()
    for (const item of importanceItems) {
      if (!item.resolved && !item.historical) counts.set(item.type, (counts.get(item.type) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => priority[a[0]] - priority[b[0]])
  }, [importanceItems])
  const filteredItems = typeFilter === "all" ? importanceItems : importanceItems.filter((item) => item.type === typeFilter)
  const pending = filteredItems
    .filter((item) => !item.resolved && !item.historical)
    .sort((a, b) => priority[a.type] - priority[b.type])
  const resolved = filteredItems.filter((item) => item.resolved && !item.dismissed)
  const archivedEvidence = filteredItems.filter((item) => item.historical && !item.resolved)
  const selectedPendingIds = useMemo(
    () => pending.map((item) => item.id).filter((id) => selectedReviewIds.has(id)),
    [pending, selectedReviewIds],
  )
  const allPendingSelected = pending.length > 0 && selectedPendingIds.length === pending.length

  const setReviewSelected = useCallback((id: string, selected: boolean) => {
    setSelectedReviewIds((prev) => {
      const next = new Set(prev)
      if (selected) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const toggleAllPending = useCallback(() => {
    setSelectedReviewIds((prev) => {
      const next = new Set(prev)
      if (allPendingSelected) {
        for (const item of pending) next.delete(item.id)
      } else {
        for (const item of pending) next.add(item.id)
      }
      return next
    })
  }, [allPendingSelected, pending])

  const handleBatchResolve = useCallback(() => {
    for (const id of selectedPendingIds) {
      resolveItem(id, "Bulk resolved")
    }
    setSelectedReviewIds(new Set())
  }, [resolveItem, selectedPendingIds])

  const handleBatchDismiss = useCallback(() => {
    for (const id of selectedPendingIds) {
      dismissItem(id)
    }
    setSelectedReviewIds(new Set())
  }, [dismissItem, selectedPendingIds])

  return (
    <div className="flex h-full flex-col">
      {runFilter && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-4 py-3 text-xs">
          <div>
            <p className="font-medium">当前仅显示这次导入的审阅事项</p>
            {outsideImportantCount > 0 && <p className="mt-1 text-muted-foreground">
              侧栏角标统计整个项目，其他导入还有 {outsideImportantCount} 项重要待审事项。
            </p>}
          </div>
          <Button size="sm" variant="outline" onClick={() => useWikiStore.setState({ reviewRunFilter: null, reviewImportanceFilter: "important", reviewTypeFilter: "all" })}>
            显示全部重要事项
          </Button>
        </div>
      )}
      <FileApprovalPanel />
      <div className="flex gap-2 border-b px-4 py-2" role="group" aria-label={t("review.importance", "审阅重要程度")}>
        {(["important", "optional"] as const).map((value) => (
          <Button key={value} size="sm" variant={importance === value ? "default" : "outline"}
            aria-pressed={importance === value}
            onClick={() => useWikiStore.setState({ reviewImportanceFilter: value })}>
            {t(`review.${value}`, value === "important" ? "重要" : "非重要")}
            <span className="ml-1">{scopedItems.filter((item) => reviewImportance(item) === value && !item.resolved && !item.historical).length}</span>
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-4 py-3">
        {pendingByType.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t("review.typeFilter", "按类型过滤")}>
            <Button size="sm" variant={typeFilter === "all" ? "default" : "ghost"} className="h-7 px-2 text-xs"
              aria-pressed={typeFilter === "all"}
              onClick={() => useWikiStore.setState({ reviewTypeFilter: "all" })}>
              {t("review.typeAll", "全部")}
              <span className="ml-1 text-muted-foreground">{pendingByType.reduce((sum, [, count]) => sum + count, 0)}</span>
            </Button>
            {pendingByType.map(([type, count]) => (
              <Button key={type} size="sm" variant={typeFilter === type ? "default" : "ghost"} className="h-7 px-2 text-xs"
                aria-pressed={typeFilter === type}
                onClick={() => useWikiStore.setState({ reviewTypeFilter: typeFilter === type ? "all" : type })}>
                {t(`review.types.${type}`)}
                <span className="ml-1 text-muted-foreground">{count}</span>
              </Button>
            ))}
          </div>
        )}
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={handleRefresh}
            disabled={refreshing}
            className="text-xs"
            title={t("review.refreshHint", "Reload review items from disk")}
          >
            <RotateCcw className={`mr-1 h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
            {t("review.refresh", "Refresh")}
          </Button>
          {resolved.length > 0 && (
            <Button variant="ghost" size="sm" onClick={clearResolved} className="text-xs">
              <Trash2 className="mr-1 h-3 w-3" />
              {t("review.clearResolved")}
            </Button>
          )}
        </div>
      </div>

      {pending.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b bg-muted/20 px-4 py-2 text-xs">
          <label className="flex cursor-pointer items-center gap-2 text-muted-foreground">
            <input
              type="checkbox"
              className="h-3.5 w-3.5"
              checked={allPendingSelected}
              onChange={toggleAllPending}
            />
            {t("review.selectPending")}
          </label>
          <span className="text-muted-foreground">
            {t("review.selectedCount", { count: selectedPendingIds.length })}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            disabled={selectedPendingIds.length === 0}
            onClick={handleBatchResolve}
          >
            {t("review.markSelectedResolved")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs text-destructive hover:text-destructive"
            disabled={selectedPendingIds.length === 0}
            onClick={handleBatchDismiss}
          >
            {t("review.dismissSelected")}
          </Button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        {pending.length === 0 && resolved.length === 0 && archivedEvidence.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground">
            <CheckCircle2 className="h-8 w-8 text-muted-foreground/30" />
            <p>{t("review.categoryClear", "本分类暂无待审阅事项")}</p>
          </div>
        ) : (
          <div className="flex flex-col gap-2 p-3">
            {pending.map((item) => (
              <ReviewCard
                key={item.id}
                item={item}
                onResolve={handleResolve}
                onDismiss={dismissItem}
                selected={selectedReviewIds.has(item.id)}
                onSelectedChange={setReviewSelected}
                working={workingReviewIds.has(item.id)}
                error={reviewErrors[item.id]}
                recheckQueued={queuedReviewIds.has(item.id)}
              />
            ))}
            {resolved.length > 0 && pending.length > 0 && (
              <div className="my-2 text-center text-xs text-muted-foreground">
                {t("review.resolvedDivider")}
              </div>
            )}
            {resolved.map((item) => (
              <ReviewCard
                key={item.id}
                item={item}
                onResolve={handleResolve}
                onDismiss={dismissItem}
                selected={selectedReviewIds.has(item.id)}
                onSelectedChange={setReviewSelected}
                working={workingReviewIds.has(item.id)}
                error={reviewErrors[item.id]}
                recheckQueued={queuedReviewIds.has(item.id)}
              />
            ))}
            {archivedEvidence.length > 0 && <details className="rounded border p-2 text-xs">
              <summary className="cursor-pointer">{t("review.previousEvidence")}（{archivedEvidence.length}）</summary>
              {archivedEvidence.map((item) => <div className="py-2" key={item.id}>
                <p className="font-medium">{item.title}</p>
                <p className="text-muted-foreground">{item.description}</p>
                <EvidenceDetails evidence={item.evidence} label={t("review.previousEvidence")} />
              </div>)}
            </details>}
          </div>
        )}
      </div>
    </div>
  )
}

function EvidenceDetails({ evidence, label }: { evidence?: ReviewItem["evidence"]; label: string }) {
  if (!evidence?.length) return null
  return <details className="mb-3 rounded border p-2 text-xs"><summary className="cursor-pointer">{label}（{evidence.length}）</summary>
    {evidence.map((entry, index) => <div key={index} className="mt-2">
      <p className="break-all text-muted-foreground"><ReviewDocumentLink path={entry.path} />:{entry.startLine}-{entry.endLine} · {entry.snapshot?.side ?? "消费正文"} · {entry.revision}</p>
      <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap">{entry.text}</pre>
    </div>)}
  </details>
}

function ReviewCard({
  item,
  onResolve,
  onDismiss,
  selected,
  onSelectedChange,
  working,
  error,
  recheckQueued,
}: {
  item: ReviewItem
  onResolve: (id: string, action: string) => void
  onDismiss: (id: string) => void
  selected: boolean
  onSelectedChange: (id: string, selected: boolean) => void
  working: boolean
  error?: string
  recheckQueued: boolean
}) {
  const { t } = useTranslation()
  const config = reviewTypeConfig[item.type]
  const legacyMerge = isLegacyMergeNotice(item)
  const targetFailure = item.type === "merge" && isPageTargetFailure(item.description)
  const missingTargetDetails = targetFailure ? pageTargetFailureNote(item.description) : undefined
  const project = useWikiStore((state) => state.project)
  const hasConversation = useChatStore((state) => state.conversations.some((conversation) => conversation.reviewContext?.id === item.id))
  const Icon = config.icon
  const conversationButton = (
    <Button
      variant="outline"
      size="sm"
      className="h-7 gap-1 text-xs"
      disabled={!project || working}
      onClick={() => { if (project) openReviewConversation(project.path, item) }}
    >
      <MessageSquare className="h-3.5 w-3.5" />
      {t(hasConversation ? "review.continueConversation" : "review.startConversation")}
    </Button>
  )

  return (
    <div
      className={`rounded-lg border p-3 text-[13px] leading-5 transition-opacity ${
        item.resolved ? "opacity-50" : ""
      }`}
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          {!item.resolved && (
            <input
              type="checkbox"
              className="h-3.5 w-3.5"
              checked={selected}
              onChange={(event) => onSelectedChange(item.id, event.target.checked)}
              aria-label={t("review.selectItem", { title: item.title })}
            />
          )}
          <span className={`inline-flex shrink-0 items-center gap-1 rounded border bg-muted/30 px-1.5 py-0.5 text-[11px] ${legacyMerge ? "text-muted-foreground" : config.color}`}>
            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
            {legacyMerge ? "合并记录待核查" : t(`review.types.${item.type}`)}{item.subtype && `：${item.subtype}`}
          </span>
          {!item.resolved && item.recheck && <span className="text-xs text-amber-600">{t(item.recheck.status === "failed" ? "review.recheckFailed" : "review.recheckPending")}</span>}
          <span className="font-medium">{legacyMerge ? item.title.replace(/^合并问题：/, "合并记录：") : item.title}</span>
        </div>
        <button
          onClick={() => onDismiss(item.id)}
          className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <p className="mb-3 whitespace-pre-wrap text-xs text-muted-foreground">{legacyMerge ? "旧合并仅返回正文，未记录具体歧义。这条兼容提示不能证明存在内容冲突；需重新读取相关页面和来源核查。" : item.description}</p>

      {missingTargetDetails && <p className="mb-3 whitespace-pre-wrap text-xs text-muted-foreground">原因记录不完整：{missingTargetDetails} 下方页面快照可供重新核查，不能补回当时未保存的判断。</p>}
      {item.outcome && <p className="mb-2 text-xs">处理结果：{item.outcome}</p>}
      {item.repair && <p className={`mb-2 text-xs ${item.repair.status === "resolved" ? "text-emerald-600" : "text-amber-600"}`}>
        自动处理记录：{item.repair.reason}
      </p>}
      {!legacyMerge && item.risk && <p className="mb-2 text-xs text-amber-600">风险：{targetFailure ? "自动合并未执行，是否适合合并仍待核实；尚未证实存在内容冲突。" : item.risk}</p>}
      {legacyMerge && <p className="mb-2 text-xs text-muted-foreground">{item.evidence?.length ? "下方为已保存的页面快照，不代表已定位到歧义原文。" : "未保存该页面的合并前后证据，不能还原当时的合并判断。"}</p>}
      {item.recheck?.error && !item.resolved && <p className="mb-2 text-xs text-muted-foreground">{item.recheck.error}</p>}
      {!item.recheck && <EvidenceDetails evidence={item.evidence} label={t("review.viewEvidence")} />}
      <EvidenceDetails evidence={[...(item.recheck ? item.evidence ?? [] : []), ...item.evidenceHistory?.flat() ?? []]} label={t("review.previousEvidence")} />
      {item.codeAnalysis && <CodeAnalysisDetails analysis={item.codeAnalysis} />}
      {item.affectedPages && item.affectedPages.length > 0 && (
        <div className="mb-3 text-xs text-muted-foreground">
          {t("review.affectedPages")}: {item.affectedPages.map((path, index) => <span key={path}>{index > 0 && "，"}<ReviewDocumentLink path={path} /></span>)}
        </div>
      )}

      {!item.resolved ? (
        <div className="space-y-2">
          {error && (
            <div className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
              {t("review.actionFailed", { error })}
            </div>
          )}
          <div className="flex flex-wrap gap-1.5">
          {item.recheck && <Button variant="outline" size="sm" className="h-7 text-xs" disabled={!project || working || item.recheck.status === "pending"}
            onClick={() => onResolve(item.id, "__retry_conflict__")}>{t("review.retryConflict")}</Button>}
          {!item.recheck && conversationButton}
          {!item.recheck && (item.type === "contradiction" || item.type === "confirm") && !!item.evidence?.length && <Button variant="outline" size="sm"
            className="h-7 text-xs" disabled={!project || working || item.historical} onClick={() => onResolve(item.id, "__verify_code__")}>
            {working ? "正在核验…" : item.codeAnalysis ? "重新核验源码" : "源码核验"}
          </Button>}
          {legacyMerge && item.runIds?.length ? <Button variant="outline" size="sm" className="h-7 text-xs" disabled={!project || working} onClick={() => onResolve(item.id, "__recheck_merge__")}>
            重新核查
          </Button> : null}
          {recheckQueued && <span className="self-center text-xs text-muted-foreground">已加入核查队列，可在导入过程查看进度。</span>}
          {!item.recheck && item.options.filter((opt) => opt.kind !== "research" && !actionLooksLikeResearch(opt.action)).map((opt) => (
            <Button
              key={opt.action}
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              disabled={working}
              onClick={() => onResolve(item.id, opt.action)}
            >
              {opt.label}
            </Button>
          ))}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {conversationButton}
          <span className="flex items-center gap-1 text-xs text-emerald-600">
            <Check className="h-3 w-3" />
            {item.resolvedAction}
          </span>
        </div>
      )}
    </div>
  )
}

/** Detect if an action implies deep research (web search + LLM synthesis) */
function actionLooksLikeResearch(action: string): boolean {
  // Skip internal action identifiers
  if (action.startsWith("__")) return action.toLowerCase().includes("research")
  const lower = action.toLowerCase()
  return (
    lower.includes("research") ||
    lower.includes("investigate") ||
    lower.includes("explore") ||
    lower.includes("look into") ||
    lower.includes("研究") ||
    lower.includes("调研") ||
    lower.includes("探索")
  )
}

function actionLooksLikeOpen(action: string): boolean {
  const lower = action.trim().toLowerCase()
  return (
    lower === "open" ||
    lower === "view" ||
    lower === "open page" ||
    lower === "view page" ||
    lower === "打开" ||
    lower === "查看" ||
    lower === "打开页面" ||
    lower === "查看页面"
  )
}

/** Detect if an action is a dismissal (no-op) or should create a page */
function actionIsDismissal(action: string): boolean {
  const lower = action.toLowerCase()
  return (
    lower === "skip" ||
    lower === "dismiss" ||
    lower === "ignore" ||
    lower === "跳过" ||
    lower === "忽略" ||
    lower === "approve" ||
    lower === "keep existing" ||
    lower === "no"
  )
}

function actionLooksLikeCreate(action: string): boolean {
  // Anything that isn't a dismissal should create a page
  return !actionIsDismissal(action)
}
