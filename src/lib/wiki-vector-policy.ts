import policy from "./wiki-vector-policy.json"

/** 仅向量化知识正文；按保留文件名与目录判断，不按标题中的“配置”等词过滤。 */
export function isWikiVectorPageId(pageId: string): boolean {
  const parts = pageId.replace(/\\/g, "/").toLowerCase().split("/")
  if (parts.some((part) => !part || part.startsWith("."))) return false
  const name = parts[parts.length - 1]
  return !policy.excludedPageNames.includes(name)
    && !parts.slice(0, -1).some((part) => policy.excludedDirectories.includes(part))
}
