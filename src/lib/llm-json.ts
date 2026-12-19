/**
 * Extract a JSON object from an LLM response.
 *
 * Handles:
 *   - Bare JSON: `{...}`
 *   - Fenced: ` ```json\n{...}\n``` ` or single-line ` ```{...}``` `
 *   - Wrapped in prose: find the first balanced `{...}` object via brace depth
 *
 * Returns empty string if no balanced object is found.
 *
 */
export function extractJsonObject(raw: string): string {
  let text = raw.trim()

  // Strip an opening ```json or ``` fence (with or without newline)
  text = text.replace(/^```(?:json)?\s*/i, "")
  // Strip a trailing ``` fence
  text = text.replace(/\s*```\s*$/i, "")
  text = text.trim()

  // Walk brace depth to find the first complete {...}, respecting strings/escapes
  const start = text.indexOf("{")
  if (start === -1) return ""

  let depth = 0
  let inString = false
  let escape = false

  for (let i = start; i < text.length; i++) {
    const ch = text[i]

    if (escape) {
      escape = false
      continue
    }
    if (ch === "\\" && inString) {
      escape = true
      continue
    }
    if (ch === '"') {
      inString = !inString
      continue
    }
    if (inString) continue

    if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }

  return ""
}

/** Accept a complete JSON object surrounded by Markdown or explanatory text. */
export function parseLlmJson(raw: string) {
  try {
    return JSON.parse(raw)
  } catch (error) {
    const object = extractJsonObject(raw)
    if (!object) throw error
    return JSON.parse(object)
  }
}

export function strictJsonObject(properties: Record<string, unknown>) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false }
}

export class StructuredOutputUnsupportedError extends Error {}

export function isStructuredOutputUnsupported(status: number, detail: string): boolean {
  if (![400, 422, 501].includes(status)) return false
  let rejection = detail.replace(/^HTTP \d{3}:(?:[^\r\n]*? — |\s*)/i, "")
  try {
    const { error, message } = JSON.parse(rejection)
    if (typeof error === "string") rejection = error
    else if (error?.message || message) rejection = [error?.message ?? message, error?.code, error?.param].join(" ")
  } catch { /* 兼容返回纯文本错误的网关。 */ }
  // 供应商的 Schema 校验错误保留为失败，避免掩盖契约定义错误。
  if (/invalid (?:json )?schema|schema validation|additionalProperties|required propert|unsupported (?:schema )?keyword/i.test(rejection)) return false
  return /response[_ ]format|json[_ -]?schema|output_config|text\.format|structured outputs?/i.test(rejection)
    && /not support(?:ed)?|does not support|unsupported|not implemented|unrecognized|unknown (?:parameter|field|argument)|not permitted|not allowed|not enabled|不支持/i.test(rejection)
}
