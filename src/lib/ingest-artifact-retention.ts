/**
 * 导入过程留证的保留策略驱动器。
 *
 * `.llm-wiki/ingest-logs` 与 `ingest-diagnostics` 只用于事后导出和排查，
 * 会随每次导入无限增长。这里在打开项目时触发一次清理，并按小时复查；
 * 真正“一天只清一次”的判定在 Rust 侧（`last_pruned_at` 持久化在项目里），
 * 关掉应用再打开也不会绕过间隔。
 */
import { pruneIngestArtifacts, type IngestPruneResult } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"

const RECHECK_INTERVAL_MS = 60 * 60_000

let current: { path: string; timer: ReturnType<typeof setInterval> } | null = null

/**
 * 启动后立刻检查一次，之后每小时复查；重复调用同一项目不会叠加定时器。
 * 返回卸载函数，切换项目时由调用方清理。
 */
export function startIngestArtifactRetention(projectPath: string): () => void {
  const pp = normalizePath(projectPath)
  if (current?.path === pp) return () => {}

  stopIngestArtifactRetention()
  const run = () => {
    void pruneIngestArtifacts(pp).catch((error) => {
      // 清理失败不影响任何业务；下一轮复查继续尝试。
      console.warn("[retention] ingest artifact prune failed:", error)
    })
  }
  run()
  const timer = setInterval(run, RECHECK_INTERVAL_MS)
  current = { path: pp, timer }
  return () => {
    if (current?.path === pp) stopIngestArtifactRetention()
  }
}

export function stopIngestArtifactRetention(): void {
  if (!current) return
  clearInterval(current.timer)
  current = null
}

/** 设置页“立即清理”：跳过一天的节流，并返回实际释放量。 */
export async function pruneIngestArtifactsNow(projectPath: string): Promise<IngestPruneResult> {
  return pruneIngestArtifacts(normalizePath(projectPath), true)
}
