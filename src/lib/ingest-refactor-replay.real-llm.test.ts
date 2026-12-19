/** 显式启用的真实资料回放：实际模型、Rust 检索/版本保护/向量，仅用文件传输替换桌面 IPC。 */
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { expect, it, vi } from "vitest"
import { realFs } from "@/test-helpers/fs-temp"
import type { LlmConfig, EmbeddingConfig } from "@/stores/wiki-store"

vi.mock("@/commands/fs", () => ({ ...realFs, compareAndWriteFile: async (projectPath: string, relativePath: string, expected: string | null, contents: string) => nativeCall({ operation: "invoke", command: "compare_and_write_file", args: { projectPath, relativePath, expected, contents } }) }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown>) => {
  if (command === "retrieval_config") return retrievalConfig(String(args.projectPath))
  return nativeCall({ operation: "invoke", command, args })
} }))
vi.mock("./evidence-retrieval", async (original) => ({ ...await original<typeof import("./evidence-retrieval")>(), retrieveEvidence: async (request: object) => nativeCall(request) }))

import { autoIngest } from "./ingest"
import { listIngestRuns } from "./ingest-run"
import { useWikiStore } from "@/stores/wiki-store"
import { useReviewStore } from "@/stores/review-store"
import { loadReviewItems } from "./persist"

const enabled = process.env.RUN_INGEST_REFACTOR_REPLAY === "1"
const configPath = process.env.INGEST_SIMPLIFICATION_CONFIG

/** 凭据留在配置文件中，不进入命令行或报告。原生命令错误明确抛出，禁止静默假成功。 */
async function nativeCall(request: object): Promise<unknown> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ingest-native-replay-"))
  try {
    const input = path.join(directory, "input.json")
    const output = path.join(directory, "output.json")
    await fs.writeFile(input, JSON.stringify(request), { mode: 0o600 })
    const binary = process.env.INGEST_SIMPLIFICATION_NATIVE_TEST_BINARY
    const command = binary ?? `${os.homedir()}/.cargo/bin/cargo`
    const args = binary ? ["commands::search::evidence::tests::retrieval_transport_for_node_evaluation", "--ignored", "--exact"] : ["test", "--lib", "commands::search::evidence::tests::retrieval_transport_for_node_evaluation", "--", "--ignored", "--exact"]
    execFileSync(command, args, {
      cwd: path.resolve("src-tauri"), timeout: 180_000, stdio: "pipe",
      env: { ...process.env, LLM_WIKI_EVALUATION_REQUEST: input, LLM_WIKI_EVALUATION_RESULT: output, LLM_WIKI_EVALUATION_CONFIG: configPath },
    })
    const result = JSON.parse(await fs.readFile(output, "utf8"))
    if (result.error) throw new Error(result.error)
    return Object.prototype.hasOwnProperty.call(result, "result") ? result.result : result
  } finally { await fs.rm(directory, { recursive: true, force: true }) }
}

async function retrievalConfig(projectPath: string) {
  const read = async (file: string): Promise<Record<string, boolean>> => JSON.parse(await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return "{}"; throw error }))
  const defaults = { title: true, keyword: true, vector: false, indexPage: true, graph: false, ...await read(path.join(path.dirname(configPath!), "retrieval-defaults.json")) }
  const overrides = await read(`${projectPath}/.llm-wiki/retrieval.json`)
  return { defaults, overrides, effective: { ...defaults, ...overrides } }
}

async function wikiSnapshot(projectPath: string) {
  const root = path.join(projectPath, "wiki")
  const files = (await fs.readdir(root, { recursive: true })).filter((name) => name.endsWith(".md")).sort()
  return Promise.all(files.map(async (name) => [name, createHash("sha256").update(await fs.readFile(path.join(root, name))).digest("hex")]))
}

it.skipIf(!enabled)("四份真实来源导入和再次执行", async () => {
  const projectPath = process.env.INGEST_SIMPLIFICATION_PROJECT
  if (!projectPath || !configPath) throw new Error("请指定隔离 Wiki 和本机模型配置")
  const config = JSON.parse(await fs.readFile(configPath, "utf8")) as { llmConfig: LlmConfig; embeddingConfig: EmbeddingConfig }
  useWikiStore.setState({ project: { id: "refactor-replay", name: "真实资料回放", path: projectPath },
    llmConfig: config.llmConfig, embeddingConfig: config.embeddingConfig, outputLanguage: "Chinese" })
  useReviewStore.setState({ items: await loadReviewItems(projectPath) })
  const sources = [
    { name: "查询构建方式说明.md", terms: ["defaultBuilder", "yqlBuilder", "objectSearchBuilder"] },
    { name: "业务流功能与设计说明.md", terms: ["设计期", "运行期", "pubts", "回写", "bizFlow"] },
    { name: "imeta/docs/设计文档/计算属性/计算属性定义与运行原理.md", terms: ["IMetaCalculator", "selectById", "DefaultCalculator", "15.12.0-RELEASE", "回填"] },
    { name: "元数据/06-标签-Term.md", terms: ["md_term", "md_term_category", "md_term_value", "互斥", "继承"] },
  ]
  const failures: string[] = []
  const touchedRuns = new Set<string>()
  const selected = sources.filter(({ name }) => !process.env.MATCH_SOURCE || name.includes(process.env.MATCH_SOURCE))
  expect(selected.length).toBeGreaterThan(0)
  for (const { name, terms } of selected) {
    const source = `${projectPath}/raw/sources/${name}`
    console.info("开始：", name)
    try {
      const written = await autoIngest(projectPath, source, config.llmConfig, AbortSignal.timeout(900_000))
      expect(written.length).toBeGreaterThan(0)
      console.info("首次：", name, written)
      const snapshot = async () => ({
        pages: await Promise.all(written.map((page) => fs.readFile(path.join(projectPath, page), "utf8"))),
        issues: (await loadReviewItems(projectPath)).map((item) => item.id).sort(),
      })
      const before = await snapshot()
      const allPagesBefore = await wikiSnapshot(projectPath)
      const text = before.pages.join("\n").replace(/\\_/g, "_").toLowerCase()
      const missing = terms.filter((term) => !text.includes(term.toLowerCase()))
      if (missing.length) failures.push(`${name}：核对点缺失 ${missing.join("、")}`)
      expect(await autoIngest(projectPath, source, config.llmConfig, AbortSignal.timeout(600_000))).toEqual(written)
      expect(await snapshot()).toEqual(before)
      expect(await wikiSnapshot(projectPath)).toEqual(allPagesBefore)
      const runs = (await listIngestRuns(projectPath)).filter((run) => run.sourceIdentity === name)
      const latest = runs[0]
      expect(latest, name).toBeDefined()
      for (const run of runs.filter((entry) => entry.runId === latest.runId || latest.documentRunId && entry.documentRunId === latest.documentRunId)) touchedRuns.add(run.runId)
      console.info("再次导入正文保持一致：", name)
    } catch (error) {
      console.error("导入失败：", name, error)
      failures.push(`${name}: ${String(error)}`)
      if (/\b429\b|USER_QUOTA_EXHAUSTED/.test(String(error))) break
    }
  }
  const runs = (await listIngestRuns(projectPath)).filter((run) => touchedRuns.has(run.runId))
  console.info("运行结果：", runs.map((run) => ({ source: run.sourceIdentity, status: run.writeStatus, review: run.reviewStatus, error: run.reviewError, pages: Object.keys(run.pages) })))
  expect(failures).toEqual([])
  for (const { name } of selected) {
    const records = runs.filter((run) => run.sourceIdentity === name)
    expect(records.length).toBeGreaterThan(0)
    expect(records.every((run) => run.writeStatus === "complete" && run.reviewStatus === "complete"), name).toBe(true)
  }
}, 7_200_000)
