/** 有界、只读的源码检索命令，仓库授权由后端核对已保存的项目绑定。 */
import { invoke } from "@tauri-apps/api/core"

export interface CodeEvidence {
  path: string
  revision: string
  startLine: number
  endLine: number
  text: string
  via: string
}
export interface CodeEvidenceResult {
  repository: string
  commit: string
  branch: string
  dirty: boolean
  configRevision: string
  evidence: CodeEvidence[]
  notes: string[]
}
/** 定向续读固定仓库内的仓库相对路径区间；offset 为 1 起始行号。 */
export interface CodeReadRequest { path: string; offset: number; limit: number }
/** 按需展开调用链；direction 仅 callers/callees。 */
export interface CodeTraceRequest { symbol: string; direction: "callers" | "callees" }
/** 取证能力开关；缺省保持原行为，模型可显式使用自然语言主张、正则检索、续读和调用链。 */
export interface CodeEvidenceOptions {
  explore?: string[]
  grepPatterns?: string[]
  grepRegex?: boolean
  grepLimit?: number
  reads?: CodeReadRequest[]
  traces?: CodeTraceRequest[]
  maxSnippets?: number
  maxChars?: number
  maxSnippetLines?: number
  contextNodes?: number
}
export function collectCodeEvidence(projectPath: string, repository: string, queries: string[], paths: string[], timeoutMs?: number, options?: CodeEvidenceOptions): Promise<CodeEvidenceResult> {
  return invoke("collect_code_evidence", { projectPath, repository, queries, paths, timeoutMs, options })
}
export function verifyCodeEvidence(projectPath: string, result: CodeEvidenceResult): Promise<boolean> {
  return invoke("verify_code_evidence", {
    projectPath, repository: result.repository, commit: result.commit,
    configRevision: result.configRevision, evidence: result.evidence,
  })
}
