import type { EmbeddingConfig, LlmConfig } from "@/stores/wiki-store"
import { fetchEmbedding, getLastEmbeddingError } from "@/lib/embedding"
import { streamChat } from "@/lib/llm-client"
import { supportsStrictJsonSchema } from "@/lib/llm-providers"
import { isStructuredOutputUnsupported, StructuredOutputUnsupportedError } from "@/lib/llm-json"

export interface ProviderTestResult {
  ok: boolean
  message: string
}

export const LLM_PROVIDER_TEST_MAX_TOKENS = 512

const SCHEMA_PROBE_VALUE = "LLM_WIKI_SCHEMA_OK"
const UNCONSTRAINED_PROBE_VALUE = "LLM_WIKI_TEST_OK"

export async function testLlmStrictJsonSchema(cfg: LlmConfig): Promise<"supported" | "unsupported" | "indeterminate" | "not-applicable"> {
  const config = { ...cfg, strictJsonSchema: true, requestTimeoutMinutes: 1 }
  if (!supportsStrictJsonSchema(config)) return "not-applicable"
  let content = ""
  let failure: Error | undefined
  let truncated = false
  await streamChat(config, [{ role: "user", content: `Reply with exactly this plain-text token: ${UNCONSTRAINED_PROBE_VALUE}` }], {
    onToken: (token) => { content += token },
    onDone: (completion) => { truncated = completion?.truncated === true },
    onError: (error) => { failure = error },
  }, undefined, {
    max_tokens: LLM_PROVIDER_TEST_MAX_TOKENS,
    reasoning: { mode: "off" },
    structuredOutput: {
      name: "llm_wiki_schema_probe",
      fallback: false,
      schema: {
        type: "object",
        properties: { schemaProbe: { type: "string", enum: [SCHEMA_PROBE_VALUE] } },
        required: ["schemaProbe"],
        additionalProperties: false,
      },
    },
  })

  if (failure) {
    const status = Number(/^HTTP (\d{3}):/i.exec(failure.message)?.[1])
    const rejected = failure instanceof StructuredOutputUnsupportedError || isStructuredOutputUnsupported(status, failure.message)
    return rejected ? "unsupported" : "indeterminate"
  }
  if (truncated) return "indeterminate"
  if (content.trim() === UNCONSTRAINED_PROBE_VALUE) return "unsupported"
  try {
    const value = JSON.parse(content)
    if (value?.schemaProbe === SCHEMA_PROBE_VALUE && Object.keys(value).length === 1) return "supported"
  } catch { /* 无法判断该响应属于格式不支持还是临时异常。 */ }
  return "indeterminate"
}

export async function testEmbeddingConnection(cfg: EmbeddingConfig): Promise<ProviderTestResult> {
  if (!cfg.endpoint.trim()) {
    return { ok: false, message: "Embedding endpoint is empty." }
  }
  if (!cfg.model.trim()) {
    return { ok: false, message: "Embedding model is empty." }
  }

  const started = performance.now()
  const vector = await fetchEmbedding("LLM Wiki embedding connection test.", cfg, 0)
  if (!vector) {
    return {
      ok: false,
      message: getLastEmbeddingError() ?? "Embedding endpoint returned no vector.",
    }
  }

  return {
    ok: true,
    message: `Connected. Returned ${vector.length} dimensions in ${Math.round(performance.now() - started)} ms.`,
  }
}

export async function testEmbeddingFunction(cfg: EmbeddingConfig): Promise<ProviderTestResult> {
  const first = await fetchEmbedding("LLM Wiki functional embedding test: apple banana graph.", cfg, 0)
  const second = await fetchEmbedding("LLM Wiki functional embedding test: apple banana graph.", cfg, 0)
  if (!first || !second) {
    return {
      ok: false,
      message: getLastEmbeddingError() ?? "Embedding endpoint did not return vectors.",
    }
  }
  if (first.length !== second.length) {
    return {
      ok: false,
      message: `Embedding dimension changed between calls (${first.length} vs ${second.length}).`,
    }
  }
  if (first.length === 0 || first.some((v) => !Number.isFinite(v)) || second.some((v) => !Number.isFinite(v))) {
    return { ok: false, message: "Embedding endpoint returned an empty or non-finite vector." }
  }

  const norm = Math.sqrt(first.reduce((sum, v) => sum + v * v, 0))
  if (!Number.isFinite(norm) || norm <= 0) {
    return { ok: false, message: "Embedding vector norm is zero or invalid." }
  }

  return {
    ok: true,
    message: `Functional test passed. Stable ${first.length}-dimension finite vectors returned.`,
  }
}

export async function testLlmConnection(cfg: LlmConfig): Promise<ProviderTestResult> {
  const started = performance.now()
  let content = ""
  let errorMessage: string | null = null

  await streamChat(
    cfg,
    [
      { role: "system", content: "You are a connection checker. Reply briefly." },
      { role: "user", content: "Reply with one short word." },
    ],
    {
      onToken: (token) => { content += token },
      onDone: () => {},
      onError: (err) => { errorMessage = err.message },
    },
    undefined,
    { max_tokens: LLM_PROVIDER_TEST_MAX_TOKENS, reasoning: { mode: "auto" } },
  )

  if (errorMessage) return { ok: false, message: errorMessage }
  if (!content.trim()) return { ok: false, message: "Model connected but returned empty content." }
  return {
    ok: true,
    message: `Connected in ${Math.round(performance.now() - started)} ms. Response: ${content.trim().slice(0, 80)}`,
  }
}

export async function testLlmFunction(cfg: LlmConfig): Promise<ProviderTestResult> {
  let content = ""
  let errorMessage: string | null = null

  await streamChat(
    cfg,
    [
      {
        role: "system",
        content: "You are a deterministic API test. Do not explain. Output only the requested token.",
      },
      { role: "user", content: "Output exactly this token and nothing else: LLM_WIKI_TEST_OK" },
    ],
    {
      onToken: (token) => { content += token },
      onDone: () => {},
      onError: (err) => { errorMessage = err.message },
    },
    undefined,
    { max_tokens: LLM_PROVIDER_TEST_MAX_TOKENS, reasoning: { mode: "auto" } },
  )

  if (errorMessage) return { ok: false, message: errorMessage }
  const trimmed = content.trim()
  if (!trimmed.includes("LLM_WIKI_TEST_OK")) {
    return {
      ok: false,
      message: `Model responded, but did not follow the functional test prompt. Response: ${trimmed.slice(0, 120) || "(empty)"}`,
    }
  }
  return { ok: true, message: "Functional test passed. The model returned the expected token." }
}
