import { useState, type ReactNode } from "react"
import { ChevronRight } from "lucide-react"
import type { IngestRunSummary } from "@/lib/ingest-history-summary"
import { Button } from "@/components/ui/button"
import { countFailedContentRepairs, generationStatus, matchingWriteStatus, IMPORT_ROW_GRID, StatusBadge } from "./import-process-run-row"

/** 父行只聚合真实子块状态；折叠状态属于组件，轮询不会覆盖人工选择。 */
export function ImportProcessDocumentRow({ runs, status, pendingCount, children, onContinue, onCancel, onArchive, onExport, busy, active, feedback }: {
  runs: IngestRunSummary[]
  status: string
  pendingCount: number
  children: ReactNode
  onContinue?: () => void
  onCancel: () => void
  onArchive: () => void
  onExport: () => void
  busy: boolean
  active: boolean
  feedback?: ReactNode
}) {
  const [open, setOpen] = useState(() => status !== "completed")
  const first = runs[0]
  const pages = new Set(runs.flatMap((run) => Object.keys(run.pages)))
  const complete = runs.filter((run) => run.reviewStatus === "complete").length
  const failedRepairs = runs.reduce((total, run) => total + countFailedContentRepairs(run), 0)
  const failures = runs.filter((run) => ["partial", "failed", "cancelled", "recovery-required"].includes(run.writeStatus) || ["partial", "incomplete", "cancelled"].includes(run.reviewStatus)).length
  const total = first.chunk?.total ?? runs.length
  const generation = runs.map(generationStatus)
  const writes = runs.map(matchingWriteStatus)
  const reviews = runs.map((run) => run.reviewStatus)
  const stageSummary = (states: string[], failed: string[]) => {
    const done = states.filter((state) => state === "complete").length
    const unfinished = states.filter((state) => failed.includes(state)).length
    const running = runs.filter((_, index) => states[index] === "running").map((run) => run.chunk?.index)
    return `${done}/${total} 完成${unfinished ? ` · ${unfinished} 未完成` : ""}${running.length ? ` · 子块 ${running.join("、")} 执行中` : ""}`
  }
  return <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="group/document border-b last:border-b-0">
    <summary className="relative cursor-pointer list-none px-4 py-2 hover:bg-muted/15 [&::-webkit-details-marker]:hidden">
      <div className={IMPORT_ROW_GRID}>
        <div className="col-span-2 min-w-0 pr-5 @min-[44rem]/import-list:col-span-1 @min-[44rem]/import-list:pr-0">
          <p className="truncate text-[0.8125rem] leading-5 font-medium" title={first.sourceIdentity}>{first.sourceIdentity.split("/").pop()}</p>
          <p className="mt-0.5 text-xs leading-4 text-muted-foreground">{new Date(first.createdAt).toLocaleString()} · {total} 个子块 · 完成 {complete}/{total}{failures ? ` · ${failures} 个未完成` : ""}</p>
          {feedback}
        </div>
        <ChevronRight aria-hidden="true" className="absolute top-2.5 right-4 size-4 justify-self-end @min-[44rem]/import-list:static @min-[44rem]/import-list:row-start-1 text-muted-foreground transition-transform group-open/document:rotate-90 @min-[44rem]/import-list:col-start-6" />
        <div className="min-w-0 text-xs leading-5 text-muted-foreground @min-[44rem]/import-list:row-start-1 @min-[44rem]/import-list:col-start-2">
          <p className="@min-[44rem]/import-list:sr-only">页面生成</p>
          {stageSummary(generation, ["partial", "failed", "cancelled"])}
        </div>
        <div className="min-w-0 text-xs leading-5 text-muted-foreground @min-[44rem]/import-list:row-start-1 @min-[44rem]/import-list:col-start-3">
          <p className="@min-[44rem]/import-list:sr-only">匹配写入</p>
          <p>{stageSummary(writes, ["partial", "failed", "cancelled", "recovery-required"])}</p>
          <span className="text-muted-foreground">{pages.size} 页（去重）</span>
        </div>
        <div className="min-w-0 text-xs leading-5 text-muted-foreground @min-[44rem]/import-list:row-start-1 @min-[44rem]/import-list:col-start-4">
          <p className="@min-[44rem]/import-list:sr-only">后置审阅</p>
          {stageSummary(reviews, ["partial", "incomplete", "cancelled"])}
          {failedRepairs > 0 && <div className="mt-0.5"><StatusBadge label={`${failedRepairs} 次补录失败`} tone="warning" /></div>}
        </div>
        <div className="min-w-0 text-xs leading-5 text-muted-foreground @min-[44rem]/import-list:row-start-1 @min-[44rem]/import-list:col-start-5">
          <p className="@min-[44rem]/import-list:sr-only">人工待办</p>
          <span className={pendingCount > 0 ? "text-amber-700 dark:text-amber-400" : undefined}>{pendingCount} 项待处理</span>
        </div>
      </div>
    </summary>
    <div className="flex flex-wrap gap-1 border-t px-4 py-1.5 [&_button]:font-normal [&_button]:text-muted-foreground">
      <Button size="xs" variant="ghost" disabled={busy} onClick={onExport}>导出来源日志</Button>
      {onContinue && <Button size="xs" variant="outline" disabled={busy || active} onClick={onContinue}>继续未完成工作</Button>}
      {active && <Button size="xs" variant="ghost" disabled={busy} onClick={onCancel}>取消后续执行</Button>}
      <Button size="xs" variant="ghost" disabled={busy || active} onClick={onArchive}>归档来源</Button>
    </div>
    {/* 已完成来源默认折叠，展开前不挂载全部子块与其快照。 */}
    {open && <div className="border-t bg-muted/10">{children}</div>}
  </details>
}
