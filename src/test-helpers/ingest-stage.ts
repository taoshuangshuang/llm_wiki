/**
 * 按稳定标识判断当前 LLM 调用属于入库哪个阶段。
 *
 * 早期测试用系统提示词的英文首句（`generate wiki files`、`You are merging `）判断阶段；
 * 提示词改为中文后这些字面量全部失效，测试会把所有调用都当成分析阶段，
 * 结果生成结果为空、写入阶段报"未生成有效知识页面"。
 * 这里改用两种语言版本共有的结构性标识，避免提示词文案再调整时再次误判。
 */
export type IngestStage = "page-match" | "merge" | "generation" | "analysis"

/** 页面主题核对：输出 JSON 且要求 selectedId 或兼容的 selectedPath。 */
export function isPageMatchPrompt(system: string): boolean {
  return system.includes("selectedId") || system.includes("selectedPath")
}

/** 页面合并：模板要求整合 previously_collected_material / additional_material。 */
export function isMergePrompt(system: string): boolean {
  return system.includes("previously_collected_material") || system.startsWith("You are merging ")
}

/** 页面生成：模板固定包含图片路径示例或续传完成标记。 */
export function isGenerationPrompt(system: string): boolean {
  return (
    system.includes("media/source-slug/image.png") ||
    system.includes("RESUME COMPLETE") ||
    system.includes("generate wiki files") ||
    system.includes("根据来源分析生成")
  )
}

export function ingestStage(system: string): IngestStage {
  if (isPageMatchPrompt(system)) return "page-match"
  if (isMergePrompt(system)) return "merge"
  if (isGenerationPrompt(system)) return "generation"
  return "analysis"
}
