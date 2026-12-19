/** 已有知识检查：同一批正文一次初筛冲突与重复，再独立复核冲突适用范围。 */
import type { ReviewEvidence } from "@/stores/review-store"
import { requestReviewIssues } from "./model"
import { UnverifiableConflictCandidate, verifyConflictScope } from "./conflict-scope"
import { insideMarkedSections, pendingMarkerFindings } from "./pending-marker"
import { failureResult, materialScope, type KnowledgeCheckOptions, type ReviewCheckResult, type ReviewFinding } from "./types"

export interface ExistingKnowledgeCheckOptions extends KnowledgeCheckOptions {
  criticalOnly?: boolean
  onScopeCheck?: (verdict: Record<string, boolean | string>, evidence: ReviewEvidence[], reason?: string) => Promise<void>
}

const TASK = "一次检查提供正文的事实冲突和整页或局部实质重复，覆盖单页内部、同批页面之间及当前页面与相关知识之间。保留双方证据、独立用途与独有事实；有事实分歧时只报冲突，不通过合并裁定事实"

/** 复用一次初筛结果；涉及确认冲突的页面不作为自动整理候选。 */
export async function checkKnowledge(options: ExistingKnowledgeCheckOptions): Promise<ReviewCheckResult<ReviewFinding>> {
  const issues: ReviewFinding[] = []
  const checkedScope: ReviewCheckResult<ReviewFinding>["checkedScope"] = []
  // 标识段落由程序直接转人工，模型检查失败也不会遗漏。
  const marked = options.criticalOnly ? [] : pendingMarkerFindings(options.materials, options.targetPaths)
  const pending: ReviewFinding[] = [...marked]
  const unresolvedPaths = new Set<string>()
  try {
    options.signal?.throwIfAborted()
    if (!options.materials.length) throw new Error("没有可检查的正文材料")
    const candidates = await requestReviewIssues(options, ["contradiction", "duplicate"], TASK)
    checkedScope.push(...options.materials.map(materialScope))
    // 先复核冲突，再处理重复；模型返回顺序不影响事实分歧的优先级。
    const publication = options.criticalOnly ? { publication: true as const, targetPaths: options.targetPaths } : undefined
    for (const issue of candidates.filter((entry) => entry.type === "contradiction" && !insideMarkedSections(entry, marked))) {
      if (options.criticalOnly && new Set(issue.evidence.map((entry) => entry.text.trim())).size < 2) {
        const reason = "缺少两个可区分的事实主张"
        issue.affectedPages.forEach((path) => unresolvedPaths.add(path))
        options.processLog?.record("review-conflict-undetermined", { issue, reason }, "review")
        await options.onScopeCheck?.({}, issue.evidence, reason)
        continue
      }
      const verify = async (finding: ReviewFinding) => {
        const { publication: proof, reason, ...verdict } = await verifyConflictScope(options.llmConfig, finding, options.materials,
          options.signal, options.processLog, publication)
        const accepted = verdict.decision === "conflict" || verdict.decision === "declared-conflict"
        options.processLog?.record("review-conflict-decision", { issue: finding, verdict, accepted, publication: proof }, "review")
        await options.onScopeCheck?.(verdict, proof?.evidence ?? finding.evidence, reason)
        return { verdict, accepted, proof }
      }
      try {
        const result = await verify(issue)
        if (!result.accepted) continue
        if (options.criticalOnly) {
          if (!result.proof) {
            issue.affectedPages.forEach((path) => unresolvedPaths.add(path))
            continue
          }
          issue.affectedPages.forEach((path) => unresolvedPaths.add(path))
          const { basis, evidence } = result.proof
          // 版本或条件可能本来就未在原文中声明，留空时明确标注，避免被读成“已确认共同范围”。
          const scope = [basis.version, basis.conditions].filter(Boolean).join("；") || "原文未声明共同适用范围"
          issues.push({ ...issue, evidence, description: `${basis.claims.join("\n")}\n共同适用范围：${scope}`, risk: basis.impact,
            conflictReview: basis, outcome: basis.reason })
        } else if (result.verdict.decision === "declared-conflict") {
          pending.push({ ...issue, description: `${issue.description}\n原文已声明该差异但未消解（如“暂分别保留”“待确认”），需人工裁决后统一。` })
        } else issues.push(issue)
      } catch (error) {
        options.signal?.throwIfAborted()
        if (error instanceof UnverifiableConflictCandidate) {
          issue.affectedPages.forEach((path) => unresolvedPaths.add(path))
          options.processLog?.record("review-issue-skipped", { issue, reason: error.message }, "review")
          await options.onScopeCheck?.({}, issue.evidence, error.message)
          continue
        }
        if (!(error instanceof Error) || !error.message.startsWith("冲突的对象、版本或适用条件无法核实")) throw error
        if (options.criticalOnly) {
          issue.affectedPages.forEach((path) => unresolvedPaths.add(path))
          options.processLog?.record("review-conflict-undetermined", { issue, reason: error.message }, "review")
          await options.onScopeCheck?.({}, issue.evidence, error.message)
        } else pending.push({ ...issue, description: `${issue.description}\n${error.message}` })
      }
    }
    // 待确认的事实分歧同样禁止自动合并，避免借去重裁定尚未核实的事实。
    const conflicted = new Set([...unresolvedPaths, ...[...issues, ...pending].flatMap((issue) => issue.affectedPages)])
    issues.push(...candidates.filter((issue) => issue.type === "duplicate" && !issue.affectedPages.some((path) => conflicted.has(path))))
    options.processLog?.record("review-parsed-result", { task: options.task ?? TASK, issues: candidates, verified: issues }, "review")
    return { status: "complete", issues, checkedScope, ...(pending.length ? { pending } : {}) }
  } catch (error) { return { ...failureResult(error, issues, checkedScope, options.signal), ...(pending.length ? { pending } : {}) } }
}
