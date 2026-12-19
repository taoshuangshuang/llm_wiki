/** 项目级入库策略：默认 Markdown 首次落盘，已有文件直接读取，不覆盖用户配置。 */
import { contentRevision } from "./content-revision"
import { createDirectory, fileExists, readFile, writeFile } from "@/commands/fs"
import analysis from "./ingest-prompts/01-03-独立成页与名称复用规则.md?raw"
import merge from "./ingest-prompts/04-02-页面内容合并规则.md?raw"
import classification from "./ingest-prompts/05-02-业务模块选择规则.md?raw"
import review from "./ingest-prompts/03-02-待审查事项筛选规则.md?raw"
import analysisTemplate from "./ingest-prompts/01-01-来源文档分析.md?raw"
import generationTemplate from "./ingest-prompts/02-01-Wiki页面生成.md?raw"
import chunkAnalysisTemplate from "./ingest-prompts/01-02-长文分块分析.md?raw"
import reviewTemplate from "./ingest-prompts/03-01-待审查事项分析.md?raw"
import mergeTemplate from "./ingest-prompts/04-01-页面合并任务.md?raw"
import classificationTemplate from "./ingest-prompts/05-01-业务模块分类.md?raw"
import reviewRequest from "./ingest-prompts/03-03-待审查事项分析请求.md?raw"
import acceptance from "./ingest-prompts/06-01-最终验收规则.md?raw"
import acceptanceRepair from "./ingest-prompts/06-02-验收修复补录规则.md?raw"
import truncatedRepairTemplate from "./ingest-prompts/02-04-截断页面修复.md?raw"
import pageMatchTemplate from "./ingest-prompts/04-03-页面主题核对.md?raw"
import backgroundReview from "./ingest-prompts/07-01-统一后台审阅.md?raw"

export const CASE_ROOT_CAUSE_RULE = "工单案例以已确认的根因为归并依据。根因实质相同即可合并；现象、工单号、环境、版本、排查步骤或处理办法的差异按工单保留。根因不同则分别成页；证据不足以确认共同根因时保留各自的证据，暂缓合并。项目规则中有关工单归并的旧条件与本规则冲突时，以本规则为准。"

export const DEFAULT_INGEST_PROMPTS = {
  analysis, merge, classification, review,
  analysisTemplate, generationTemplate, chunkAnalysisTemplate, reviewTemplate,
  mergeTemplate, classificationTemplate, reviewRequest, acceptance, acceptanceRepair,
  truncatedRepairTemplate, pageMatchTemplate,
  backgroundReview,
}
export type IngestPrompts = typeof DEFAULT_INGEST_PROMPTS
/** 当前文件名与历史名称；始终优先使用当前名称，不混合配置。 */
export const PROMPT_FILES: Record<keyof IngestPrompts, { name: string; aliases: readonly string[] }> = {
  analysisTemplate: { name: "01-01-来源文档分析.md", aliases: ["02-01-来源文档分析.md", "来源文档分析.md", "analysis-template.md"] },
  chunkAnalysisTemplate: { name: "01-02-长文分块分析.md", aliases: ["02-02-长文分块分析.md", "长文分块分析.md", "chunk-analysis-template.md"] },
  analysis: { name: "01-03-独立成页与名称复用规则.md", aliases: ["02-03-独立成页与名称复用规则.md", "独立成页与名称复用规则.md", "analysis.md"] },
  generationTemplate: { name: "02-01-Wiki页面生成.md", aliases: ["03-01-Wiki页面生成.md", "Wiki页面生成.md", "generation-template.md"] },
  reviewTemplate: { name: "03-01-待审查事项分析.md", aliases: ["04-01-待审查事项分析.md", "待审查事项分析.md", "review-template.md"] },
  review: { name: "03-02-待审查事项筛选规则.md", aliases: ["04-02-待审查事项筛选规则.md", "待审查事项筛选规则.md", "review.md"] },
  reviewRequest: { name: "03-03-待审查事项分析请求.md", aliases: ["04-03-待审查事项分析请求.md", "待审查事项分析请求.md", "review-request.md"] },
  mergeTemplate: { name: "04-01-页面合并任务.md", aliases: ["05-01-页面合并任务.md", "页面合并任务.md", "page-merge-template.md"] },
  merge: { name: "04-02-页面内容合并规则.md", aliases: ["05-02-页面内容合并规则.md", "页面内容合并规则.md", "page-merge.md"] },
  classificationTemplate: { name: "05-01-业务模块分类.md", aliases: ["06-01-业务模块分类.md", "业务模块分类.md", "module-classification-template.md"] },
  classification: { name: "05-02-业务模块选择规则.md", aliases: ["06-02-业务模块选择规则.md", "业务模块选择规则.md", "module-classification.md"] },
  acceptance: { name: "06-01-最终验收规则.md", aliases: [] },
  acceptanceRepair: { name: "06-02-验收修复补录规则.md", aliases: [] },
  truncatedRepairTemplate: { name: "02-04-截断页面修复.md", aliases: [] },
  pageMatchTemplate: { name: "04-03-页面主题核对.md", aliases: ["04-03-相似页面主题核对.md"] },
  backgroundReview: { name: "07-01-统一后台审阅.md", aliases: [] },
}

/** 依次查找当前名称、之前的序号名称、无序号中文名称和原英文名称。 */
export async function findProjectPromptFile(directory: string, key: keyof IngestPrompts): Promise<string | null> {
  const file = PROMPT_FILES[key]
  for (const candidate of [file.name, ...file.aliases]) {
    const path = `${directory}/${candidate}`
    if (await fileExists(path)) return path
  }
  return null
}

/** 单次替换中英文模板变量，支持开关和续传等可选段落；来源中的同名占位符不再展开。 */
export function renderIngestPromptTemplate(
  template: string, values: Record<string, string>, required: readonly string[] = [],
): string {
  for (const key of required) {
    if (!template.includes(`{{${key}}}`)) throw new Error(`入库提示词模板缺少必要变量：{{${key}}}`)
  }
  const valueOf = (key: string): string => {
    if (key === "研究搜索词生成规则") return "" // 已移除的历史变量只清空，不再读取或执行规则。
    if (key === "literal_template_open") return "{{" // 旧规则原文中的变量标记作为普通文本保留。
    if (!Object.prototype.hasOwnProperty.call(values, key)) throw new Error(`入库提示词模板包含未知变量：{{${key}}}`)
    return values[key]
  }
  const conditions: Array<{ key: string; enabled: boolean }> = []
  const lines: string[] = []
  for (const line of template.split(/\r?\n/)) {
    const boundary = line.match(/^\{\{([#/])([\p{L}_]+)\}\}$/u)
    if (boundary) {
      const [, kind, key] = boundary
      if (kind === "#") conditions.push({ key, enabled: Boolean(valueOf(key)) })
      else if (conditions.pop()?.key !== key) throw new Error(`入库提示词模板条件未匹配：${line}`)
      continue
    }
    if (conditions.some((condition) => !condition.enabled)) continue
    const slot = line.match(/^\{\{([\p{L}_]+)\}\}$/u)
    if (slot && !valueOf(slot[1])) continue
    lines.push(line.replace(/\{\{([\p{L}_]+)\}\}/gu, (_match, key: string) => valueOf(key)))
  }
  if (conditions.length) throw new Error("入库提示词模板条件缺少结束标记。")
  return lines.join("\n")
}

/** 旧版创建项目时落盘的默认文件按内容识别，读取时使用新版，保留用户编辑过的文件。 */
const previousDefaults: Partial<Record<keyof IngestPrompts, readonly string[]>> = {
  analysis: ["sha256:ce693f5c68a49bcf8db35df04825f50381d0102039041ec640d8dcdd136046fd"],
  mergeTemplate: ["sha256:00b5d935213cae4482feda52ccad967b88e17c14e5ecbd63e018440192240e71"],
  merge: ["sha256:7edd3d529131fc137b72471f01cbec9a4b3b74241b3ef70034d39043c6deb66a"],
  pageMatchTemplate: ["sha256:8c2f63c0d9e65dfb705efb596fe058376a9989a43980bc02ae843443860e8460"],
  // 冲突复核改为“仅在原文明确写出时比对版本和条件”，旧默认提示词随新版升级。
  review: ["sha256:3902c221064ba7cbaf82c2758fa5024d75b125df5bdf5cc3113b9ebf82272dab"],
  backgroundReview: [
    "sha256:5478d0c320ab437fba92ee04c643c3b60f8d29c4b865ef674422b9ff7c124c8c",
    "sha256:3fadeca73979f99d78c0a92901418b3bf6e25e89262b3b22b4e57766d1926a04",
  ],
}

const legacyGenerationRuleFiles = [
  "02-02-独立页面写作规则.md", "03-02-独立页面写作规则.md", "独立页面写作规则.md", "generation.md",
]
const legacyGenerationRuleDefaults = new Set([
  "sha256:41e1751235974dca381395a81c511fc127994a28fb714b243596ead5ede047a4",
  "sha256:48a9d10d4b134cc6e53785e6cc8c297373899750c0e4796d7b43c68074a33d26",
])
const generationBodySection = /^## 正文成稿\r?\n[\s\S]*?(?=^## )/m
const legacyGenerationRuleReference = /\{\{[#/]?独立页面写作规则\}\}/
const legacyGenerationTemplateDefault = "sha256:0cdd70c1eacfc07aebabf2b169de0680e1c426d937a4830dd4511704b6f5d2ce"

async function loadLegacyGenerationRule(directory: string): Promise<string> {
  for (const name of legacyGenerationRuleFiles) {
    const path = `${directory}/${name}`
    if (!await fileExists(path)) continue
    const content = (await readFile(path)).trim()
    if (!content || legacyGenerationRuleDefaults.has(await contentRevision(content))) return ""
    return content.replace(/\{\{/g, "{{literal_template_open}}")
  }
  return ""
}

async function effectiveGenerationTemplate(content: string | null | undefined, directory: string): Promise<string> {
  if (content?.trim() && !legacyGenerationRuleReference.test(content)) return content
  const rule = await loadLegacyGenerationRule(directory)
  if (!content?.trim() || await contentRevision(content.trim()) === legacyGenerationTemplateDefault) {
    if (!rule) return generationTemplate
    return generationTemplate.replace(generationBodySection, (section) => `${section.trimEnd()}\n\n${rule}\n\n`)
  }
  const body = generationTemplate.match(generationBodySection)![0].trimEnd()
  return content
    .replace(/^\{\{[#/]独立页面写作规则\}\}\r?\n?/gm, "")
    .replace(/\{\{独立页面写作规则\}\}/g, () => rule || body)
}

// 仅升级原样保留的旧版条款，项目提示词的其他内容继续沿用。
const legacyCaseCriteria: Partial<Record<keyof IngestPrompts, readonly [string, string]>> = {
  analysis: [
    "按现象、已确认的原因和可复用的处理办法核对同类工单，三者实质相同才共用一个案例候选。跨分块沿用同一具体问题的标题并累计对应编号。将同模块但排查路径不同的问题分别评估。",
    "按已确认的根因归组，根因实质相同即可共用一个案例候选。跨分块沿用同一根因的标题并累计编号。现象、环境、版本、排查步骤及处理办法按各自工单保留。根因不同或缺少共同根因的证据时，分别评估。",
  ],
  generationTemplate: [
    "每个 case 页对应一个具体故障，按分析分组保留对应的工单编号、环境、证据及验证结果。分析将多个需要分别处理且有依据的故障归为汇编时，按具体故障分别输出 FILE 块。",
    "工单案例按已确认的根因成页。根因实质相同即可共用一页，正文先写共同根因，再保留各工单的编号、现象、环境、版本、处理办法、证据和验证结果。根因不同或证据不足以确认共同根因时，按各自证据边界分别写稿。",
  ],
  pageMatchTemplate: [
    "工单案例按具体问题核对。现象、原因和解决方式均实质相同时判 same，即使 Bug 号或环境、版本不同。环境或版本差异改变问题原因或解决方式时判 different。证据不足以核实是否为同一问题时判 uncertain",
    "双方都是工单案例时，以已确认的根因为准。根因实质相同判 same，根因不同判 different，现象、Bug 号、环境、版本或处理办法的差异按工单保留。案例核对优先于通用的对象与用途规则。证据不足以确认共同根因时判 uncertain",
  ],
  merge: [
    "case 页合并时，保留各工单特有的环境、版本、证据和验证结果，并标明归属。",
    "同根因的 case 页合并时写清共同根因。保留各工单特有的现象、环境、版本、处理办法、证据和验证结果，并标明归属。",
  ],
  acceptance: [
    "属于该具体问题的所有已知 Bug 号",
    "属于该已确认根因的所有已知 Bug 号",
  ],
}

export async function effectiveIngestPrompt(key: keyof IngestPrompts, content: string | null | undefined, directory: string): Promise<string> {
  const text = content?.trim()
  const previous = previousDefaults[key]
  const effective = key === "generationTemplate"
    ? await effectiveGenerationTemplate(content, directory)
    : !text || previous && previous.includes(await contentRevision(text)) ? DEFAULT_INGEST_PROMPTS[key] : content!
  const criteria = legacyCaseCriteria[key]
  return criteria ? effective.replace(...criteria) : effective
}

/** 只读当前项目策略，修改后在下一次入库读取。 */
export async function loadProjectIngestPrompts(projectPath: string): Promise<IngestPrompts> {
  const directory = `${projectPath.replace(/\/+$/, "")}/prompts`
  const policies = { ...DEFAULT_INGEST_PROMPTS }
  for (const key of Object.keys(PROMPT_FILES) as (keyof IngestPrompts)[]) {
    const path = await findProjectPromptFile(directory, key)
    if (!path && key !== "generationTemplate") continue
    const content = path ? await readFile(path) : null
    policies[key] = await effectiveIngestPrompt(key, content, directory)
  }
  return policies
}

/** 补齐配置：优先继承旧名文件的原文，已有新名文件不覆盖，旧文件不自动删除。 */
export async function initializeProjectIngestPrompts(projectPath: string): Promise<void> {
  const directory = `${projectPath.replace(/\/+$/, "")}/prompts`
  await createDirectory(directory)
  for (const key of Object.keys(PROMPT_FILES) as (keyof IngestPrompts)[]) {
    const path = `${directory}/${PROMPT_FILES[key].name}`
    const existingPath = await findProjectPromptFile(directory, key)
    if (existingPath === path) continue
    const content = existingPath
      ? await readFile(existingPath)
      : await effectiveIngestPrompt(key, null, directory)
    await writeFile(path, content)
  }
}
