/** 冲突复核保留消费材料的上下文和来源身份，并区分无法判断与输出协议异常。 */
import type { LlmConfig } from "@/stores/wiki-store"
import type { ConflictReviewBasis, ReviewEvidence, ReviewItem } from "@/stores/review-store"
import { computeRemainingOutputBudget } from "../context-budget"
import { streamChat } from "../llm-client"
import { parseLlmJson } from "../llm-json"
import { supportsStrictJsonSchema, type StructuredOutputSchema } from "../llm-providers"
import { withLlmStage } from "../llm-observer"
import type { ReviewCheckLog } from "./types"
import type { CodeConflictAnalysis } from "../code-conflict-types"
import { locateReviewQuote } from "./evidence"

export interface ConflictMaterial extends ReviewEvidence { id: string }
type Candidate = Pick<ReviewItem, "title" | "description" | "risk" | "evidence">
const CONFLICT_DECISIONS = ["conflict", "declared-conflict", "no-conflict", "insufficient-evidence"] as const
type ConflictDecision = typeof CONFLICT_DECISIONS[number]
const PUBLICATION_FIELDS = ["subject", "rule", "version", "conditions", "impact"] as const
// 版本和条件是“原文明确写出时才比对”的字段；未声明时必须允许留空，不能逼模型补全。
const OPTIONAL_SCOPE_FIELDS = new Set(["version", "conditions"])
const CONFLICT_SCOPE_SCHEMA: StructuredOutputSchema = {
  name: "conflict_scope",
  schema: {
    type: "object", additionalProperties: false,
    required: ["decision", "reason", "publication"],
    properties: {
      decision: { type: "string", enum: [...CONFLICT_DECISIONS] },
      reason: { type: "string" },
      publication: {
        type: ["object", "null"], additionalProperties: false, required: [...PUBLICATION_FIELDS, "claims"],
        properties: {
          ...Object.fromEntries(PUBLICATION_FIELDS.map((key) =>
            [key, OPTIONAL_SCOPE_FIELDS.has(key) ? { type: ["string", "null"] } : { type: "string" }])),
          claims: {
            type: "array",
            items: {
              anyOf: [
                {
                  type: "object", additionalProperties: false, required: ["statement", "evidenceId"],
                  properties: { statement: { type: "string" }, evidenceId: { type: "string" } },
                },
                {
                  type: "object", additionalProperties: false, required: ["statement", "id", "quote"],
                  properties: { statement: { type: "string" }, id: { type: "string" }, quote: { type: "string" } },
                },
              ],
            },
          },
        },
      },
    },
  },
}
const SYSTEM = `你是事实适用范围复核器。依据逐字引文和对应正文独立核查。初筛问题只是待验证的假设。
按以下维度核查，在输出中无需逐项填写：
- 对象和规则：先读表头和章节，明确双方谈的是哪个对象、操作和结论。将“第一种”等指代还原为具体名称，按对象和规则对齐主张；列举顺序不同不构成冲突。
- 适用范围：仅在双方原文都明确写出产品、对象版本、入口、环境、权限、前提或操作阶段时才比对。原文写明的范围不同且使两条主张可同时成立时判 no-conflict；任何一方未写明时不推断、不补全，也不得以“缺版本/缺条件”否定冲突。before/after 是快照位置；表中的版本名也可能只是被测因素。
- 互斥性：对象和规则对齐后，只按两条明确主张的字面结论判断能否同时成立。只有对同一个问题明确给出不可同时成立的结论才是冲突。一方局部省略、举例、拼写差异、不同层级描述均不等于相反主张。
- 解释和影响：核对来源有无解释或裁决依据，说明差异会怎样影响关键事实、规则或操作。“暂分别保留”“待确认”只说明已有声明，仍须独立核对是否互斥。
只返回 JSON：{"decision":"no-conflict","reason":"一句话说明双方结论一致、可同时成立或已有裁决的依据"}。
确实互斥时用 conflict；原文已明确声明但未解决的互斥用 declared-conflict。仅当引文本身不足以支持一方或双方的主张（只有概括、指代不明、没有可比较的具体结论）时用 insufficient-evidence，reason 说明缺什么；缺少版本或适用条件不属于此类。
retry 只说明上次响应的协议错误，不是事实证据。`

const PUBLICATION_RULES = `
这是入库人工待办复核。核对提供的来源、正文和可用源码结论。源码仅适用于已核实的版本。
只有影响关键事实、规则或实际操作且仍未解决的互斥结论才使用 conflict 或 declared-conflict。一般文档问题返回 no-conflict，并说明具体问题。
两方主张请用同一对象和同一规则表述，使用具体对象名称，避免用“第一种”、出处或列举顺序区分。仅对可发布的冲突附加：
"publication":{"subject":"对象","rule":"具体规则或操作","version":"原文明确给出的共同版本或可证实的文档范围；未明确时填空字符串","conditions":"原文明确给出的共同条件；未明确时填空字符串","impact":"实际后果","claims":[{"statement":"第一方明确主张","evidenceId":"e1"},{"statement":"第二方明确主张","evidenceId":"e2"}]}。
原文未声明共同版本或条件时，version、conditions 留空字符串，不得虚构来满足字段要求。
优先选择 evidence.ref。需要引用新原文时，每方使用 {"statement":"主张","id":"材料编号","quote":"逐字引文"}。同一事项重复出现时沿用简洁一致的对象、规则和范围。
`

type ConflictScopeVerdict = {
  decision: ConflictDecision
  reason: string
  publication?: { basis: ConflictReviewBasis; evidence: [ReviewEvidence, ReviewEvidence] }
}
interface ConflictScopeOptions { publication: true; targetPaths?: string[]; codeAnalysis?: CodeConflictAnalysis }

export class UnverifiableConflictCandidate extends Error {}

function publicationBasis(result: Record<string, unknown>, context: ReturnType<typeof conflictInput>, targetPaths?: string[]): NonNullable<ConflictScopeVerdict["publication"]> {
  const basis = result.publication as Record<string, unknown> | undefined
  const required = (value: unknown, field: string) => {
    if (typeof value !== "string" || !value.trim()) throw new Error(`人工待办复核缺少 ${field}`)
    return value.trim()
  }
  // 版本和条件只在原文明确给出时才有值；未声明留空是合法结果，不据此否定冲突。
  const optional = (value: unknown, field: string) => {
    if (value === null || value === undefined) return ""
    if (typeof value !== "string") throw new Error(`人工待办复核的${field}必须是字符串`)
    return value.trim()
  }
  if (!basis || !Array.isArray(basis.claims) || basis.claims.length !== 2) throw new Error("人工待办复核须给出两条明确主张及逐字引文")
  const claim = (raw: unknown) => {
    const entry = raw as Record<string, unknown> | undefined
    const statement = required(entry?.statement, "双方主张")
    let cited = context.evidence.find(({ ref }) => ref === entry?.evidenceId)
    if (!cited && typeof entry?.evidenceId === "string") {
      // 材料编号只有唯一一条已校验引文时，才足以确定引用位置。
      const matches = context.evidence.filter(({ id }) => id === entry.evidenceId)
      if (matches.length === 1) cited = matches[0]
    }
    if (entry?.evidenceId !== undefined && !cited) {
      const refs = context.evidence.map(({ ref }) => ref).join("、")
      throw new Error(`人工待办复核引用了不存在的证据编号。请从 evidence.ref 中选择对应引文（可用编号：${refs}）。如需引用新原文，请省略 evidenceId，提供材料 id 和逐字 quote。`)
    }
    const material = context.materials.find(({ id }) => id === (cited?.id ?? entry?.id))
    const quote = cited?.quote ?? required(entry?.quote, "逐字引文")
    const range = material && locateReviewQuote(material.text, quote)
    if (!material || !range) throw new Error("人工待办复核引文无法在实际材料中定位")
    const offset = material.startLine - 1
    return { statement, evidence: { path: material.path, revision: material.revision, snapshot: material.snapshot, text: quote,
      startLine: offset + range.startLine, endLine: offset + range.endLine } }
  }
  const [left, right] = basis.claims.map(claim)
  const compact = (value: string) => value.normalize("NFKC").replace(/\s+/g, "")
  const statementKey = (value: string) => compact(value).replace(/[。.!！]+$/, "")
  const quotes = [left, right].map(({ evidence }) => compact(evidence.text))
  if (statementKey(left.statement) === statementKey(right.statement) || quotes[0].includes(quotes[1]) || quotes[1].includes(quotes[0])) {
    throw new Error("人工待办复核须引用两条可区分且对同一操作给出相反结论的主张")
  }
  if (targetPaths?.length && ![left, right].some(({ evidence }) =>
    targetPaths.includes(evidence.path) && (!evidence.snapshot || evidence.snapshot.side === "after"))) {
    throw new Error("人工待办复核缺少目标页的当前正文依据")
  }
  return {
    basis: {
      subject: required(basis.subject, "对象"), rule: required(basis.rule, "规则"),
      version: optional(basis.version, "共同版本"), conditions: optional(basis.conditions, "共同适用条件"),
      claims: [left.statement, right.statement], impact: required(basis.impact, "实际影响"),
      reason: required(result.reason, "自动核查结果"),
    },
    evidence: [left.evidence, right.evidence],
  }
}

/** 仅选择已消费且实际包含引文的材料；原始快照位置和版本在复核时保留。 */
function conflictInput(issue: Candidate, materials: ConflictMaterial[], options?: ConflictScopeOptions) {
  const evidence = (issue.evidence ?? []).map((entry, index) => {
    const material = materials.find((candidate) => candidate.path === entry.path && candidate.revision === entry.revision
      && candidate.snapshot?.side === entry.snapshot?.side && candidate.snapshot?.runId === entry.snapshot?.runId
      && candidate.startLine <= entry.startLine && candidate.endLine >= entry.endLine && candidate.text.includes(entry.text))
    if (!material) throw new UnverifiableConflictCandidate("冲突复核证据缺少对应消费材料，不能脱离原文判断")
    const { text, ...identity } = entry
    return { id: material.id, ...identity, quote: text, ref: options ? `e${index + 1}` : undefined }
  })
  const ids = new Set(evidence.map((entry) => entry.id))
  return {
    issue: { title: issue.title, description: issue.description, risk: issue.risk }, evidence,
    materials: materials.filter((material) => ids.has(material.id) ||
      Boolean(options && (material.snapshot?.side === "source" || material.id === "source" || material.id.startsWith("source:lines-")))),
    codeAnalysis: options?.codeAnalysis && {
      status: options.codeAnalysis.status,
      summary: options.codeAnalysis.summary,
      repositories: options.codeAnalysis.repositories,
      findings: options.codeAnalysis.findings.map((finding) => ({
        ...finding, citations: finding.citations.map(({ id, quote }) => {
          const code = options.codeAnalysis!.evidence.find((entry) => entry.id === id)
          return { quote, path: code?.path, commit: code?.commit }
        }),
      })),
    },
  }
}

/** 初筛不直接裁定冲突；独立核对双方的对象、版本和适用条件，避免把差异误报为矛盾。 */
export async function verifyConflictScope(config: LlmConfig, issue: Candidate, materials: ConflictMaterial[], signal?: AbortSignal, processLog?: ReviewCheckLog, options?: ConflictScopeOptions): Promise<ConflictScopeVerdict> {
  const structured = supportsStrictJsonSchema(config)
  const system = SYSTEM + (options ? PUBLICATION_RULES : "")
  const promptSuffix = "\n按 Schema 输出。无需发布待办时，publication 填 null。"
  const context = conflictInput(issue, materials, options)
  let protocolError: string | undefined
  // 协议错误只重试复核；语义上的无法判断直接保留原因，不重新生成一批初筛候选。
  for (let attempt = 1; attempt <= 2; attempt++) {
    const evidence = options ? context.evidence.map(({ id: _materialId, ...entry }) => entry) : context.evidence
    const input = JSON.stringify({ ...context, evidence, retry: protocolError })
    const inputChars = system.length + input.length + (structured ? promptSuffix.length : 0)
    const budget = computeRemainingOutputBudget(config.maxContextSize, inputChars)
    processLog?.record("review-conflict-verification-input", { attempt, input: JSON.parse(input), inputChars, ...budget }, "review-conflict-verification")
    if (budget.outputTokens < 1_024) throw new Error("冲突适用范围复核材料超出上下文预算，该检查未完成")
    signal?.throwIfAborted()
    let output = ""
    let failure: Error | undefined
    let truncated = false
    await streamChat(withLlmStage(config, "review-conflict-verification"), [{ role: "system", content: system }, { role: "user", content: input }], {
      onToken: (token) => { output += token }, onError: (error) => { failure = error },
      onDone: (completion) => { truncated = completion?.truncated ?? false },
    }, signal, {
      temperature: 0.1, reasoning: { mode: "off" }, max_tokens: budget.outputTokens,
      ...(structured ? { structuredOutput: { ...CONFLICT_SCOPE_SCHEMA, promptSuffix } } : {}),
    })
    signal?.throwIfAborted()
    if (failure) throw failure
    let result: ConflictScopeVerdict
    try {
      if (truncated) throw new Error("冲突适用范围复核输出截断，请精简判断与引文")
      const response = parseLlmJson(output)
      if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error("复核响应必须是 JSON 对象")
      const decision = CONFLICT_DECISIONS.find((value) => value === response.decision)
      if (!decision) throw new Error("复核响应缺少有效的 decision")
      if (typeof response.reason !== "string" || !response.reason.trim()) throw new Error("复核响应缺少判断依据")
      result = { decision, reason: response.reason.trim() }
      if (options && (decision === "conflict" || decision === "declared-conflict")) {
        result.publication = publicationBasis(response, context, options.targetPaths)
      }
    } catch (error) {
      protocolError = error instanceof Error ? error.message : String(error)
      processLog?.record("review-conflict-verification-result", { attempt, status: "invalid-response", output, error: protocolError }, "review-conflict-verification")
      continue
    }
    const incomplete = result.decision === "insufficient-evidence"
    processLog?.record("review-conflict-verification-result", { attempt, status: incomplete ? "incomplete" : "complete", result, materialIds: context.materials.map((entry) => entry.id) }, "review-conflict-verification")
    if (incomplete) throw new Error(`冲突的对象、版本或适用条件无法核实：${result.reason}`)
    return result
  }
  throw new UnverifiableConflictCandidate(`冲突适用范围复核响应协议异常：${protocolError}`)
}
