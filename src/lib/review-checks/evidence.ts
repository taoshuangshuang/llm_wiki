/** 在固定正文中定位逐字引文，供检查与报告转换共用。 */
export function locateReviewQuote(content: string, quote: string): { startLine: number; endLine: number } | undefined {
  const offset = content.indexOf(quote)
  if (!quote.trim() || offset < 0) return undefined
  const startLine = content.slice(0, offset).split("\n").length
  return { startLine, endLine: startLine + quote.split("\n").length - 1 }
}



/** 精确引文优先；只有忽略空白后能唯一回溯时才接受折行差异。 */
export function resolveReviewQuote<T extends { text: string; startLine: number; path?: string }>(
  materials: T[], quote: string,
): { material: T; text: string; startLine: number; endLine: number } | { reason: string } {
  if (!quote.trim()) return { reason: "引文为空" }
  const find = (ignoreWhitespace: boolean, ignorePdfHeaders = false) => {
    const needle = ignoreWhitespace ? quote.replace(/\s/g, "") : quote
    const matches = []
    for (const material of materials) {
      // 只跳过 PDF 抽取页标和带对应页码的版权页眉，保留原文偏移。
      const searchable = ignorePdfHeaders && /\.pdf$/i.test(material.path ?? "")
        ? material.text.replace(/^## Page (\d+)[ \t]*\r?\n(?:[ \t]*\r?\n)*[^\n]*版本[：:][^\n]*\n[^\n]*日期[：:][^\n]*\n[ \t]*机密[ \t]+©[^\n]*?第[ \t]*\1[ \t]*页[^\n]*\n/gm,
          (header) => header.replace(/[^\r\n]/g, " "))
        : material.text
      const offsets: number[] = []
      const content = ignoreWhitespace
        ? searchable.replace(/\S/g, (character, offset: number) => { offsets.push(offset); return character }).replace(/\s/g, "")
        : searchable
      for (let index = content.indexOf(needle); index >= 0; index = content.indexOf(needle, index + 1)) {
        const start = ignoreWhitespace ? offsets[index] : index
        const end = ignoreWhitespace ? offsets[index + needle.length - 1] + 1 : index + needle.length
        const text = material.text.slice(start, end)
        const startLine = material.startLine + material.text.slice(0, start).split("\n").length - 1
        matches.push({ material, text, startLine, endLine: startLine + text.split("\n").length - 1 })
        if (matches.length > 1) return matches
      }
    }
    return matches
  }
  const exact = find(false)
  const whitespace = exact.length ? exact : find(true)
  const matches = whitespace.length ? whitespace : find(true, true)
  if (matches.length === 1) return matches[0]
  return { reason: matches.length ? "引文匹配多处" : "引文无匹配" }
}
