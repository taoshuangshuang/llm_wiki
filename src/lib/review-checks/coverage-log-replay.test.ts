import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { contentRevision } from "../content-revision"
import { streamChat } from "../llm-client"
import { checkCoverage } from "./coverage"
import type { PageCheckIssue } from "./types"

vi.mock("../llm-client", () => ({ streamChat: vi.fn() }))

const directory = process.env.LLM_WIKI_COVERAGE_REPLAY_LOGS
type Candidate = PageCheckIssue & { candidateId: string }
type Input = { source: string; pages: Record<string, string>; beforePages?: Record<string, string>; sourceIdentity: string }
type Row = { stage: string; executionId: string; event: string; sourcePath: string; sequence: number; data: {
  callId: string; text: string; body: { messages: { content: string }[] }
} }

it.skipIf(!directory).each([
  ["红皮书第 3 块", "7c2992cd", "2026-12-02T17-58-06", 14, 3, 0],
  ["红皮书第 4 块", "7c2992cd", "2026-12-02T18-20-52", 15, 2, 0],
  ["领域元数据 PDF 第 5 块", "8eb432ed", "2026-12-02T17-48-10", 15, 1, 0],
  ["202603.md", "72e69417", "2026-12-02T19-20-30", 17, 6, 1],
] as const)("%s 的实际历史重试响应逐条定位后进入语义复查", async (_name, prefix, time, sequence, valid, failed) => {
  const filename = readdirSync(directory!).find((file) => file.startsWith(prefix))!
  const rows: Row[] = readFileSync(join(directory!, filename), "utf8").trim().split("\n").map((line) => JSON.parse(line))
  const request = rows.find((row) => row.executionId.startsWith(time) && row.stage === "acceptance" && row.event === "llm-request" && row.sequence === sequence)!
  expect(request, `找不到 ${time} 的第 ${sequence} 个事件`).toBeDefined()
  const input: Input = JSON.parse(request.data.body.messages[1].content)
  const response = rows.filter((row) => row.event === "llm-output" && row.data.callId === request.data.callId).map((row) => row.data.text).join("")
  const logged = JSON.parse(response.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, "$1"))
  const sourceContent = input.source.slice(0, -1)
  let recoveries = 0
  const candidates: Candidate[] = []
  vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
    const payload = JSON.parse(String(messages[1].content))
    if (payload.failedIssue) {
      recoveries++
      callbacks.onToken(JSON.stringify({ summary: "历史无效候选回放", issues: [payload.failedIssue.issue] }))
    } else if (payload.candidateIssues) {
      candidates.push(...payload.candidateIssues)
      // 模拟语义复查撤销第一条，该条已成功定位但不能直接形成事项。
      callbacks.onToken(JSON.stringify({ summary: "复查", issues: candidates.slice(1).map(({ candidateId }) => ({ candidateId })) }))
    } else callbacks.onToken(JSON.stringify(logged))
    callbacks.onDone()
  })
  const result = await checkCoverage({ ...input, sourceContent, sourcePath: request.sourcePath, knownPagePaths: [], schema: "", purpose: "", prompt: "覆盖检查",
    llmConfig: { provider: "openai", apiKey: "test", model: "test", ollamaUrl: "", customEndpoint: "", maxContextSize: 256_000 },
    readPage: async () => { throw new Error("意外读取") } })
  expect(candidates).toHaveLength(valid)
  expect(recoveries).toBe(failed)
  expect(result.issues).toHaveLength(valid - 1)
  expect(result.status).toBe(failed ? "partial" : "complete")
  if (failed) expect(result.reason).toContain("第 5 条")
  const snapshots = { ...input.beforePages, [request.sourcePath]: sourceContent }
  for (const issue of candidates) {
    const evidence = issue.sourceReference!
    const actual = snapshots[evidence.path]
    expect(evidence.revision).toBe(await contentRevision(actual))
    expect(actual.split("\n").slice(evidence.startLine - 1, evidence.endLine).join("\n")).toContain(evidence.text)
  }
})
