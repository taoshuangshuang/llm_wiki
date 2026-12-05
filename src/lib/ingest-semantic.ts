/** 入库候选召回复用统一证据检索；相似度不代表可合并。 */
import { extractPageTitle, parseFrontmatter } from "@/lib/frontmatter"
import { retrieveEvidence } from "./evidence-retrieval"
import { isIngestKnowledgePath } from "./ingest-knowledge-path"
import type { IngestProcessLog } from "./ingest-process-log"

/** 只允许真实知识页作为合并候选，排除摘要、导航及不安全路径。 */
export const isSemanticKnowledgePath = isIngestKnowledgePath

/** 查询文本只用于候选召回；后续判断必须读取完整正文。 */
export function semanticPageQuery(content: string): string {
  const { frontmatter, body } = parseFrontmatter(content)
  return [frontmatter?.title, frontmatter?.description, body.slice(0, 2_000)]
    .filter((part) => typeof part === "string" && part.trim()).join("\n")
}

/** 每次写入调用独立创建，固定项目及配置，避免项目切换或并发入库串用临时页面。 */
export class IngestSemanticRecall {
  constructor(
    private readonly projectPath: string,
    private readonly warn: (message: string) => void,
    private readonly signal?: AbortSignal,
    private readonly processLog?: IngestProcessLog,
  ) {}

  private checkCancelled(): void {
    if (this.signal?.aborted) throw new Error("入库语义检索已取消")
  }

  /** 按真实文件清单召回候选路径，交给写入阶段读取当前完整正文。 */
  async find(content: string, knownPaths: string[], exclude: string[] = []): Promise<string[]> {
    this.checkCancelled()
    const eligible = knownPaths.filter((path) => isSemanticKnowledgePath(path) && !exclude.includes(path))
    if (!eligible.length) return []
    const retrieval = await retrieveEvidence({
      projectPath: this.projectPath, scene: "ingest", targets: [{ id: "page-target", text: semanticPageQuery(content), title: extractPageTitle(content) }],
      scope: { corpus: "wiki", includePaths: eligible },
      candidatePathsOnly: true,
    }, this.processLog)
    this.checkCancelled()
    if (retrieval.status === "failed" || retrieval.status === "partial") {
      const reason = [
        ...retrieval.execution.warnings,
        ...retrieval.execution.channelStates.filter((state) => state.status === "failed" || state.status === "unavailable").map((state) => state.reason),
        ...retrieval.execution.budgetReached,
      ].filter(Boolean).join("；") || retrieval.status
      throw new Error(`页面候选检索未完成：${reason}`)
    }
    if (retrieval.status === "disabled") this.warn("已按项目设置关闭证据检索，仍核对同名页和已记录的承载页")
    const paths = retrieval.targetResults[0]?.candidatePaths ?? retrieval.evidence.map((entry) => entry.path)
    return [...new Set(paths)].filter((path) => eligible.includes(path))
  }
}
