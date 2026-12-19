import { memo, useCallback, useEffect, useRef, useState, useMemo } from "react"
import { useTranslation } from "react-i18next"
import { convertFileSrc } from "@tauri-apps/api/core"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"
import "katex/dist/katex.min.css"
import {
  Bot, User, FileText, BookmarkPlus, ChevronDown, ChevronRight, RefreshCw, Copy, Check,
  Users, Lightbulb, BookOpen, HelpCircle, GitMerge, BarChart3, Layout, Globe,
  TrendingUp, Target, Sparkles, Image as ImageIcon, Terminal, Code2,
  ListTree,
} from "lucide-react"
import { openUrl } from "@tauri-apps/plugin-opener"
import { useWikiStore } from "@/stores/wiki-store"
import { readFile, writeFileAtomic, listDirectory } from "@/commands/fs"
import { lastQueryPages } from "@/components/chat/chat-panel"
import type { DisplayMessage, MessageReference } from "@/stores/chat-store"
import type { FileNode } from "@/types/wiki"

import { convertLatexToUnicode } from "@/lib/latex-to-unicode"
import { normalizePath, getFileName, isAbsolutePath } from "@/lib/path-utils"
import { splitWikilinkTarget } from "@/lib/wikilink-anchor"
import { messageImageToDataUrl } from "@/lib/chat-image-utils"
import { resolveMarkdownImageSrc } from "@/lib/markdown-image-resolver"
import { transformImageEmbeds } from "@/lib/wikilink-transform"
import { findRawSourceForImage, imageUrlToAbsolute } from "@/lib/raw-source-resolver"
import { detectLanguage } from "@/lib/detect-language"
import { getHtmlLang, getTextDirection } from "@/lib/language-metadata"
import { MermaidDiagram, unwrapMermaidPre } from "@/components/mermaid-diagram"
import { inferWikiTypeFromPath } from "@/lib/wiki-page-types"
import { cleanAssistantContentForWikiSave, titleFromCleanAssistantContent } from "@/lib/chat-save-to-wiki"
import type { ChatAgentEvent, ChatAgentEventStage, ChatAgentStep, ChatUserInputField, ChatUserInputRequest } from "@/lib/chat-agent-types"
import { filterRawSourceTree } from "@/lib/source-filter"
import { getFileCategory, getFileExtension, isTextReadable } from "@/lib/file-types"
import { AgentFileActivity } from "@/components/chat/agent-file-activity"
import { ReferenceKnowledgeGraph } from "@/components/chat/reference-knowledge-graph"

// Module-level cache of source file names
let cachedSourceFiles: string[] = []

export function useSourceFiles() {
  const project = useWikiStore((s) => s.project)

  useEffect(() => {
    if (!project) return
    const pp = normalizePath(project.path)
    listDirectory(`${pp}/raw/sources`, true)
      .then(filterRawSourceTree)
      .then((tree) => {
        cachedSourceFiles = flattenNames(tree)
      })
      .catch(() => {
        cachedSourceFiles = []
      })
  }, [project])

  return cachedSourceFiles
}

function flattenNames(nodes: FileNode[]): string[] {
  const names: string[] = []
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      names.push(...flattenNames(node.children))
    } else if (!node.is_dir) {
      names.push(node.name)
    }
  }
  return names
}

interface ChatMessageProps {
  message: DisplayMessage
  isLastAssistant?: boolean
  onRegenerate?: () => void
  onOpenReferencePreview?: (preview: ChatReferencePreview, relatedPreviews?: ChatReferencePreview[]) => void
  onOpenContextDetails?: (references: MessageReference[]) => void
  onApproveShellCommand?: (command: string, assistantMessageId: string) => void
  onSubmitUserInput?: (request: ChatUserInputRequest, answers: Record<string, unknown>) => boolean
}

export interface ChatReferencePreview {
  title: string
  path: string
  content: string
  source?: string
  external?: boolean
  snippet?: string
}

function ChatMessageImpl({
  message,
  isLastAssistant,
  onRegenerate,
  onOpenReferencePreview,
  onOpenContextDetails,
  onApproveShellCommand,
  onSubmitUserInput,
}: ChatMessageProps) {
  const { t } = useTranslation()
  const isUser = message.role === "user"
  const isSystem = message.role === "system"
  const isAssistant = message.role === "assistant"
  const [hovered, setHovered] = useState(false)
  const { thinking, answer } = useMemo(() => separateThinking(message.content), [message.content])
  const hasActivity = Boolean(thinking || message.agentSteps?.some((step) => step.type !== "final") || message.agentFileChanges?.length)

  return (
    <div
      className={`flex gap-2 ${isUser ? "flex-row-reverse" : "flex-row"}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
          isSystem
            ? "bg-accent text-accent-foreground"
            : isUser
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground"
        }`}
      >
        {isUser ? <User className="h-4 w-4" /> : <Bot className="h-4 w-4" />}
      </div>
      <div className="max-w-[80%] flex flex-col gap-1.5">
        {isUser && message.contextFiles && message.contextFiles.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1">
            {message.contextFiles.map((path) => (
              <span
                key={path}
                className="inline-flex h-7 max-w-[18rem] items-center gap-1.5 rounded-md border border-blue-500/25 bg-blue-500/10 px-2 text-xs font-medium text-blue-700 dark:text-blue-300"
                title={path}
              >
                <FileText className="h-3 w-3 shrink-0" />
                <span className="truncate">@{getFileName(path)}</span>
              </span>
            ))}
          </div>
        )}
        {isUser && message.images && message.images.length > 0 && (
          <div className={`flex flex-wrap gap-1.5 ${isUser ? "justify-end" : ""}`}>
            {message.images.map((img, i) => (
              <img
                key={i}
                src={messageImageToDataUrl(img)}
                alt=""
                className="max-h-40 max-w-[180px] rounded-lg border border-border/40 object-contain"
                loading="lazy"
              />
            ))}
          </div>
        )}
        {isAssistant && (hasActivity || message.elapsedMs !== undefined) && (
          <AgentTurnActivity
            elapsedMs={message.elapsedMs}
            thinking={thinking}
            steps={message.agentSteps ?? []}
            changes={message.agentFileChanges ?? []}
            canApproveShellCommand={Boolean(isLastAssistant && onApproveShellCommand)}
            onApproveShellCommand={(command) => onApproveShellCommand?.(command, message.id)}
          />
        )}
        {(!isUser || message.content) && (
          <div
            className={`rounded-lg px-3 py-2 text-[13px] leading-relaxed ${
              isUser
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-foreground"
            }`}
          >
            {isUser ? (
              <p dir="auto" className="whitespace-pre-wrap break-words">{message.content}</p>
            ) : (
              <MarkdownContent content={answer} />
            )}
          </div>
        )}
        {isAssistant && (
          <CitedReferencesPanel
            content={message.content}
            savedReferences={message.references}
            onOpenReferencePreview={onOpenReferencePreview}
            onOpenContextDetails={onOpenContextDetails}
          />
        )}
        {isAssistant && message.userInputRequest && (
          <UserInputRequestPanel
            request={message.userInputRequest}
            onSubmit={onSubmitUserInput}
          />
        )}
        {isAssistant && hovered && (
          <div className="flex items-center gap-1">
            <CopyButton content={message.content} />
            <SaveToWikiButton content={message.content} visible={true} />
            {isLastAssistant && onRegenerate && (
              <button
                type="button"
                onClick={onRegenerate}
                className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
                title={t("chat.regenerateResponse")}
              >
                <RefreshCw className="h-3 w-3" /> {t("chat.regenerate")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function formatElapsed(ms: number, language: string) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const format = (value: number, unit: string) =>
    new Intl.NumberFormat(language, { style: "unit", unit, unitDisplay: "narrow" }).format(value)
  return [
    seconds >= 3600 && format(Math.floor(seconds / 3600), "hour"),
    seconds >= 60 && format(Math.floor(seconds / 60) % 60, "minute"),
    format(seconds % 60, "second"),
  ].filter(Boolean).join(" ")
}

/** 只更新计时文字，切换会话后仍从本轮实际开始时间计时。 */
function LiveElapsed({ startedAt }: { startedAt: number }) {
  const { i18n } = useTranslation()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return <span role="timer" className="tabular-nums">{formatElapsed(now - startedAt, i18n.language)}</span>
}

/** 运行时展开，完成时由消息组件重新渲染为收起的用时摘要。 */
function ActivityDetails({ title, running = false, children }: {
  title: React.ReactNode
  running?: boolean
  children: React.ReactNode
}) {
  return (
    <details open={running} className="group/activity min-w-0 text-xs text-muted-foreground">
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-1.5 py-1 transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
        {title}
        <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 transition-transform group-open/activity:rotate-90" />
      </summary>
      <div className="my-1 min-w-0 space-y-2 border-l border-border/60 pl-3">{children}</div>
    </details>
  )
}

function AgentTurnActivity({
  elapsedMs,
  thinking,
  steps,
  changes,
  canApproveShellCommand,
  onApproveShellCommand,
}: {
  elapsedMs?: number
  thinking: string | null
  steps: ChatAgentStep[]
  changes: NonNullable<DisplayMessage["agentFileChanges"]>
  canApproveShellCommand?: boolean
  onApproveShellCommand?: (command: string) => void
}) {
  const { t, i18n } = useTranslation()
  const events = useMemo<ChatAgentEvent[]>(() => steps
    .filter((step) => step.type !== "final")
    .map((step) => ({
      stage: step.type === "understanding"
        ? "understanding"
        : step.type === "routing"
          ? "routing"
          : step.type === "tool_call"
            ? "tool_call"
            : "tool_result",
      tool: step.tool,
      query: step.query,
      message: step.message,
      count: step.count,
      status: step.status,
      timestamp: step.timestamp,
    })), [steps])
  const shellCommand = useMemo(() => extractShellApprovalCommand(steps), [steps])
  const fileCount = new Set(changes.map((change) => change.path)).size
  const label = elapsedMs === undefined ? t("chat.agentChanges.taskTitle")
    : t("chat.agentChanges.elapsed", { duration: formatElapsed(elapsedMs, i18n.language) })
  if (!events.length && !thinking && !fileCount) {
    return <span className="py-1 text-xs text-muted-foreground">{label}</span>
  }
  return (
    <>
      <ActivityDetails title={<>{label}{fileCount > 0 && <span>· {t("chat.agentChanges.fileCount", { count: fileCount })}</span>}</>}>
        {thinking && <div className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed">{thinking}</div>}
        {events.length > 0 && <AgentActivity events={events} />}
        {changes.length > 0 && <AgentFileActivity changes={changes} embedded />}
      </ActivityDetails>
      {/* 待审批命令需要用户直接操作，保持在折叠区外。 */}
      {shellCommand && canApproveShellCommand && (
        <button
          type="button"
          onClick={() => onApproveShellCommand?.(shellCommand)}
          className="flex w-full max-w-full items-start gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-left text-[11px] text-amber-700 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
          title={shellCommand}
        >
          <Terminal className="h-3 w-3 shrink-0" />
          <span className="shrink-0">{t("chat.approveCommand")}</span>
          <code className="whitespace-pre-wrap break-all font-mono text-[10px] text-foreground dark:text-foreground">
            {shellCommand}
          </code>
        </button>
      )}
    </>
  )
}

function extractShellApprovalCommand(steps: ChatAgentStep[]): string | null {
  for (const step of steps) {
    if (step.tool !== "shell_exec" || step.status !== "skipped") continue
    const message = step.message?.trim() ?? ""
    const command = message.startsWith("approval required:")
      ? message.slice("approval required:".length).trim()
      : ""
    if (command) return command
  }
  return null
}

export const ChatMessage = memo(ChatMessageImpl, (prev, next) =>
  prev.message === next.message
  && prev.isLastAssistant === next.isLastAssistant
  && prev.onRegenerate === next.onRegenerate
  && prev.onOpenReferencePreview === next.onOpenReferencePreview
  && prev.onApproveShellCommand === next.onApproveShellCommand
  && prev.onSubmitUserInput === next.onSubmitUserInput
)

function UserInputRequestPanel({
  request,
  onSubmit,
}: {
  request: ChatUserInputRequest
  onSubmit?: (request: ChatUserInputRequest, answers: Record<string, unknown>) => boolean
}) {
  const { t } = useTranslation()
  const [answers, setAnswers] = useState<Record<string, unknown>>(() => initialUserInputAnswers(request))
  const [submitted, setSubmitted] = useState(false)
  const canSubmit = Boolean(onSubmit) && !submitted

  const update = useCallback((id: string, value: unknown) => {
    setAnswers((prev) => ({ ...prev, [id]: value }))
  }, [])

  return (
    <div className="rounded-lg border border-primary/20 bg-background px-3 py-3 shadow-sm">
      <div className="mb-3">
        <div className="text-sm font-medium text-foreground">{request.title}</div>
        {request.description && (
          <p className="mt-1 text-xs text-muted-foreground">{request.description}</p>
        )}
      </div>
      <div className="space-y-3">
        {request.fields.map((field) => (
          <UserInputFieldControl
            key={field.id}
            field={field}
            value={answers[field.id]}
            disabled={!canSubmit}
            onChange={(value) => update(field.id, value)}
          />
        ))}
      </div>
      <div className="mt-3 flex justify-end">
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => {
            if (!canSubmit) return
            if (onSubmit?.(request, answers)) {
              setSubmitted(true)
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Check className="h-3.5 w-3.5" />
          {submitted ? t("chat.userInputSubmitted") : t("chat.userInputSubmit")}
        </button>
      </div>
    </div>
  )
}

function UserInputFieldControl({
  field,
  value,
  disabled,
  onChange,
}: {
  field: ChatUserInputField
  value: unknown
  disabled?: boolean
  onChange: (value: unknown) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-1.5">
      <div>
        <label className="text-xs font-medium text-foreground">{field.label}</label>
        {field.description && (
          <p className="mt-0.5 text-[11px] text-muted-foreground">{field.description}</p>
        )}
      </div>
      {field.type === "single" && (
        <div className="grid gap-1.5">
          {(field.options ?? []).map((option) => (
            <button
              key={option.value}
              type="button"
              disabled={disabled}
              onClick={() => onChange(option.value)}
              className={`rounded-md border px-2.5 py-2 text-left text-xs transition-colors ${
                value === option.value
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border bg-muted/30 text-muted-foreground hover:bg-muted"
              } disabled:cursor-not-allowed disabled:opacity-70`}
            >
              <span className="flex items-center justify-between gap-2">
                <span className="font-medium">{option.label}</span>
                {option.recommended && (
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                    {t("chat.userInputRecommended")}
                  </span>
                )}
              </span>
              {option.description && (
                <span className="mt-0.5 block text-[11px] opacity-80">{option.description}</span>
              )}
            </button>
          ))}
        </div>
      )}
      {field.type === "multi" && (
        <div className="grid gap-1.5">
          {(field.options ?? []).map((option) => {
            const selected = Array.isArray(value) && value.includes(option.value)
            return (
              <label
                key={option.value}
                className={`flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-2 text-xs transition-colors ${
                  selected ? "border-primary bg-primary/10" : "border-border bg-muted/30 hover:bg-muted"
                } ${disabled ? "cursor-not-allowed opacity-70" : ""}`}
              >
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={selected}
                  onChange={(event) => {
                    const current = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
                    onChange(event.target.checked
                      ? [...current, option.value]
                      : current.filter((item) => item !== option.value))
                  }}
                  className="mt-0.5"
                />
                <span>
                  <span className="font-medium text-foreground">{option.label}</span>
                  {option.description && (
                    <span className="mt-0.5 block text-[11px] text-muted-foreground">{option.description}</span>
                  )}
                </span>
              </label>
            )
          })}
        </div>
      )}
      {field.type === "text" && (
        <input
          disabled={disabled}
          value={typeof value === "string" ? value : ""}
          placeholder={field.placeholder}
          onChange={(event) => onChange(event.target.value)}
          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm outline-none focus:border-primary disabled:opacity-70"
        />
      )}
      {field.type === "textarea" && (
        <textarea
          disabled={disabled}
          value={typeof value === "string" ? value : ""}
          placeholder={field.placeholder}
          onChange={(event) => onChange(event.target.value)}
          rows={4}
          className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-sm outline-none focus:border-primary disabled:opacity-70"
        />
      )}
      {field.type === "confirm" && (
        <label className={`flex items-center gap-2 text-sm ${disabled ? "opacity-70" : ""}`}>
          <input
            type="checkbox"
            disabled={disabled}
            checked={Boolean(value)}
            onChange={(event) => onChange(event.target.checked)}
          />
          <span>{field.placeholder ?? t("chat.userInputEnabled")}</span>
        </label>
      )}
    </div>
  )
}

function initialUserInputAnswers(request: ChatUserInputRequest): Record<string, unknown> {
  const answers: Record<string, unknown> = {}
  for (const field of request.fields) {
    if (field.defaultValue !== undefined) {
      answers[field.id] = field.defaultValue
      continue
    }
    if (field.type === "single") {
      answers[field.id] = field.options?.find((option) => option.recommended)?.value
        ?? field.options?.[0]?.value
        ?? ""
    } else if (field.type === "multi") {
      answers[field.id] = []
    } else if (field.type === "confirm") {
      answers[field.id] = false
    } else {
      answers[field.id] = ""
    }
  }
  return answers
}

function CopyButton({ content }: { content: string }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)

  const handleCopy = useCallback(async () => {
    // Strip HTML comments and thinking blocks before copying
    const clean = content
      .replace(/<!--.*?-->/gs, "")
      .replace(/<think(?:ing)?>\s*[\s\S]*?<\/think(?:ing)?>\s*/gi, "")
      .replace(/<think(?:ing)?>\s*[\s\S]*$/gi, "")
      .trim()

    await navigator.clipboard.writeText(clean)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [content])

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
      title={t("chat.copyToClipboard")}
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {copied ? t("chat.copied") : t("chat.copy")}
    </button>
  )
}

function SaveToWikiButton({ content, visible }: { content: string; visible: boolean }) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)

  const handleSave = useCallback(async () => {
    if (!project || saving) return
    const pp = normalizePath(project.path)
    setSaving(true)
    try {
      // 对话材料先留存为来源；知识页、索引和后台审阅由公共队列负责。
      const cleanContent = cleanAssistantContentForWikiSave(content)
      const title = titleFromCleanAssistantContent(cleanContent)
      const sourcePath = `raw/sources/conversations/${crypto.randomUUID()}.md`
      await writeFileAtomic(`${pp}/${sourcePath}`, `# ${title}\n\n${cleanContent}`)
      const { enqueueIngest } = await import("@/lib/ingest-queue")
      await enqueueIngest(project.id, sourcePath, "用户选择保存的对话知识材料")
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch (err) {
      console.error("Failed to save to wiki:", err)
    } finally {
      setSaving(false)
    }
  }, [project, content, saving])

  if (!visible && !saved) return null

  return (
    <button
      type="button"
      onClick={handleSave}
      disabled={saving}
      className="self-start inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
      title={t("chat.saveToWiki")}
    >
      <BookmarkPlus className="h-3 w-3" />
      {saved ? t("chat.queuedForIngest", "已加入导入队列") : saving ? t("chat.saving") : t("chat.saveToWiki")}
    </button>
  )
}

type CitedPage = MessageReference

const REF_TYPE_CONFIG: Record<string, { icon: typeof FileText; color: string }> = {
  entity: { icon: Users, color: "text-blue-500" },
  concept: { icon: Lightbulb, color: "text-purple-500" },
  source: { icon: BookOpen, color: "text-orange-500" },
  query: { icon: HelpCircle, color: "text-green-500" },
  synthesis: { icon: GitMerge, color: "text-red-500" },
  comparison: { icon: BarChart3, color: "text-teal-500" },
  finding: { icon: TrendingUp, color: "text-purple-500" },
  thesis: { icon: Target, color: "text-rose-500" },
  methodology: { icon: BookOpen, color: "text-teal-500" },
  overview: { icon: Layout, color: "text-yellow-500" },
  clip: { icon: Globe, color: "text-blue-400" },
  external: { icon: Globe, color: "text-sky-500" },
  code: { icon: Code2, color: "text-emerald-500" },
  workspace: { icon: FileText, color: "text-cyan-500" },
}

function getRefType(path: string, page?: CitedPage): string {
  if (page?.kind === "workspace") return "workspace"
  if (page?.kind === "code") return "code"
  if (page?.kind === "external") {
    return "external"
  }
  if (path.includes("raw/sources/")) return "clip"
  return inferWikiTypeFromPath(path) ?? "source"
}

function displayExternalPath(page: CitedPage): string {
  const raw = page.url || page.path
  if (!raw) return page.path
  if (raw.startsWith("file://")) {
    try {
      const url = new URL(raw)
      const decoded = decodeURIComponent(url.pathname)
      if (/^\/[A-Za-z]:\//.test(decoded)) return decoded.slice(1)
      if (url.hostname) return `//${url.hostname}${decoded}`
      return decoded
    } catch {
      return raw.replace(/^file:\/\//, "")
    }
  }
  return raw
}

function referenceSourceLabel(page: CitedPage): string {
  if (page.kind === "code") return page.source || "Code"
  if (page.kind === "workspace") return "Workspace"
  if (page.kind === "external") return page.source || "Web"
  return "Wiki"
}

function referenceLocator(page: CitedPage): string {
  if (page.kind === "external") return displayExternalPath(page)
  // 源码引用保存为 "仓库绝对路径::仓库内相对路径"，展示时省略本机仓库前缀。
  if (page.kind === "code") return page.path.split("::").slice(1).join("::") || page.path
  return page.path
}

function projectAbsolutePath(projectPath: string, path: string): string {
  const pp = normalizePath(projectPath)
  const normalized = normalizePath(path)
  if (normalized.startsWith(`${pp}/`)) return normalized
  if (isAbsolutePath(normalized)) return normalized
  return `${pp}/${normalized.replace(/^\/+/, "")}`
}

function isAgentWorkspacePath(filePath: string): boolean {
  return normalizePath(filePath).split("/").includes("agent-workspace")
}

function isGeneratedOutputImage(filePath: string): boolean {
  const category = getFileCategory(filePath)
  return category === "image" || (getFileExtension(filePath) === "svg" && isAgentWorkspacePath(filePath))
}

/**
 * Markdown image-reference regex used to count `![](url)` occurrences
 * in cited pages AND extract the first URL (so the image-badge
 * jump button knows where to send the user). Same shape as the
 * search/pipeline regex elsewhere (kept duplicated to avoid
 * coupling — this module never wants to pull caption-pipeline
 * imports for a 3-character count).
 *
 * Group 1 captures the URL (everything inside `(...)` of the
 * markdown image syntax, no whitespace).
 */
const CITED_IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g

interface CitedImageInfo {
  count: number
  /** First image URL on the page — used as the scroll target when
   *  the badge button opens the raw source. Null when count===0. */
  firstUrl: string | null
}

function CitedReferencesPanel({
  content,
  savedReferences,
  onOpenReferencePreview,
  onOpenContextDetails,
}: {
  content: string
  savedReferences?: CitedPage[]
  onOpenReferencePreview?: (preview: ChatReferencePreview, relatedPreviews?: ChatReferencePreview[]) => void
  onOpenContextDetails?: (references: MessageReference[]) => void
}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const openFileInPreview = useWikiStore((s) => s.openFileInPreview)
  const setPendingScrollImageSrc = useWikiStore((s) => s.setPendingScrollImageSrc)
  const [expanded, setExpanded] = useState(false)
  const [outputsExpanded, setOutputsExpanded] = useState(false)
  /**
   * Per-cited-page image info: count + first image URL. We can't
   * hang this off `CitedPage` directly because `extractCitedPages`
   * is sync and works on the AI's text response, never seeing the
   * underlying page. So we fetch the page contents lazily here.
   * Same path → same info, so a tiny in-component map keyed by
   * path is plenty.
   */
  const [imageInfos, setImageInfos] = useState<Record<string, CitedImageInfo>>({})

  // Use saved references first (persisted with message), fall back to dynamic extraction
  const generatedOutputs = useMemo(() => (
    (savedReferences ?? []).filter((page) => page.kind === "workspace")
  ), [savedReferences])
  const citedPages = useMemo(() => {
    if (savedReferences && savedReferences.length > 0) {
      return savedReferences.filter((page) => page.kind !== "workspace")
    }
    return extractCitedPages(content)
  }, [content, savedReferences])
  const contextReferences = savedReferences && savedReferences.length > 0
    ? savedReferences
    : citedPages

  // Async-fetch each cited page's content once and extract image
  // info: count + first URL. Done in parallel; failures are
  // silently treated as { count: 0, firstUrl: null } (page may
  // not exist on disk yet, e.g. a citation the LLM hallucinated).
  useEffect(() => {
    if (!project || citedPages.length === 0) return
    const pp = normalizePath(project.path)
    let cancelled = false
    Promise.all(
      citedPages.map(async (page) => {
        // Try the path verbatim first, then the same fallback set
        // the click-handler uses below — keeps "is the file on
        // disk" check consistent across the panel.
        if (page.kind === "external" || page.kind === "workspace" || page.kind === "code") {
          return [page.path, { count: 0, firstUrl: null }] as const
        }
        const id = getFileName(page.path.replace(/^wiki\//, "").replace(/\.md$/, ""))
        const candidates = [
          `${pp}/${page.path}`,
          `${pp}/wiki/entities/${id}.md`,
          `${pp}/wiki/concepts/${id}.md`,
          `${pp}/wiki/sources/${id}.md`,
          `${pp}/wiki/queries/${id}.md`,
          `${pp}/wiki/synthesis/${id}.md`,
          `${pp}/wiki/comparisons/${id}.md`,
          `${pp}/wiki/${id}.md`,
        ]
        for (const candidate of candidates) {
          try {
            const text = await readFile(candidate)
            // Reset stateful regex.lastIndex by `new RegExp(...)` —
            // module-level `g` regexes carry state across calls
            // and would skip matches on the second invocation.
            const re = new RegExp(CITED_IMAGE_RE.source, CITED_IMAGE_RE.flags)
            const matches = [...text.matchAll(re)]
            const info: CitedImageInfo = {
              count: matches.length,
              firstUrl: matches.length > 0 ? matches[0][1] : null,
            }
            return [page.path, info] as const
          } catch {
            // try next candidate
          }
        }
        return [page.path, { count: 0, firstUrl: null }] as const
      }),
    ).then((entries) => {
      if (cancelled) return
      const next: Record<string, CitedImageInfo> = {}
      for (const [path, info] of entries) next[path] = info
      setImageInfos(next)
    })
    return () => {
      cancelled = true
    }
  }, [project, citedPages])

  /**
   * Open the raw source file for a page's first image and stage a
   * scroll target so the markdown preview lands on that image.
   * Mirrors the lightbox "Jump to source document" path in
   * search-view — same `findRawSourceForImage` resolver, same
   * `pendingScrollImageSrc` store handoff, same fallback to
   * opening the wiki page when no raw source is found.
   */
  const handleJumpToImageSource = useCallback(
    async (firstUrl: string, fallbackPath: string) => {
      if (!project) return
      const pp = normalizePath(project.path)
      const rawPath = await findRawSourceForImage(firstUrl, pp)
      if (rawPath) {
        try {
          const content = await readFile(rawPath)
          setPendingScrollImageSrc(imageUrlToAbsolute(firstUrl, pp))
          if (onOpenReferencePreview) {
            onOpenReferencePreview({
              title: getFileName(rawPath),
              path: rawPath,
              content,
            })
          } else {
            openFileInPreview(rawPath, content)
          }
          console.log(`[refs:image-jump] ${firstUrl} → raw source ${rawPath}`)
          return
        } catch (err) {
          console.warn(`[refs:image-jump] failed to read ${rawPath}:`, err)
        }
      }
      // Fallback: open the wiki summary itself with same scroll
      // target — at least the safety-net section will scroll into
      // view there.
      try {
        const fallbackAbsPath = projectAbsolutePath(pp, fallbackPath)
        const content = await readFile(fallbackAbsPath)
        setPendingScrollImageSrc(firstUrl)
        if (onOpenReferencePreview) {
          onOpenReferencePreview({
            title: getFileName(fallbackAbsPath),
            path: fallbackAbsPath,
            content,
          })
        } else {
          openFileInPreview(fallbackAbsPath, content)
        }
      } catch (err) {
        console.warn(`[refs:image-jump] fallback also failed:`, err)
      }
    },
    [project, setPendingScrollImageSrc, openFileInPreview, onOpenReferencePreview],
  )

  const openCitedPage = useCallback(async (page: CitedPage) => {
    if (page.kind === "workspace") {
      if (!project) return
      const pp = normalizePath(project.path)
      const workspacePath = projectAbsolutePath(pp, page.path)
      const relatedOutputPreviews = generatedOutputs.map((output) => {
        const outputPath = projectAbsolutePath(pp, output.path)
        return {
          title: output.title,
          path: outputPath,
          source: output.source ?? "Workspace",
          content: output.path === page.path ? page.snippet ?? "" : "",
          snippet: output.snippet,
        }
      })
      try {
        const category = getFileCategory(workspacePath)
        const shouldReadContent = isTextReadable(category) || category === "pdf"
        const content = shouldReadContent ? await readFile(workspacePath) : ""
        if (onOpenReferencePreview) {
          onOpenReferencePreview({
            title: page.title,
            path: workspacePath,
            source: page.source ?? "Workspace",
            content,
            snippet: page.snippet,
          }, relatedOutputPreviews)
        } else {
          openFileInPreview(workspacePath, content)
        }
      } catch (err) {
        console.warn("[chat refs] failed to open workspace reference:", err)
        if (onOpenReferencePreview) {
          onOpenReferencePreview({
            title: page.title,
            path: workspacePath,
            source: page.source ?? "Workspace",
            content: `Unable to load generated file: ${page.path}`,
            snippet: page.snippet,
          }, relatedOutputPreviews)
        }
      }
      return
    }
    if (page.kind === "code") {
      // 源码引用只有已检索到的片段，不再从磁盘重读整文件；行号在标题中给出。
      const [repository, relative] = [page.path.split("::")[0], page.path.split("::").slice(1).join("::")]
      const previewContent = [
        `# ${page.title}`,
        "",
        `**Repository:** ${repository}`,
        `**Path:** ${relative || page.path}`,
        "",
        "## Source",
        "",
        "```",
        page.snippet?.trim() || "(No source fragment returned.)",
        "```",
      ].join("\n")
      if (onOpenReferencePreview) {
        onOpenReferencePreview({
          title: page.title,
          path: relative || page.path,
          source: page.source ?? "Code",
          content: previewContent,
          snippet: page.snippet ?? "",
        })
      } else {
        openFileInPreview(`code-preview://${encodeURIComponent(page.path)}`, previewContent)
      }
      return
    }
    if (page.kind === "external") {
      const target = page.url || page.path
      const displayPath = displayExternalPath(page)
      const previewContent = [
        `# ${page.title}`,
        "",
        `**Source:** ${referenceSourceLabel(page)}`,
        `**Path:** ${displayPath}`,
        "",
        "## Preview",
        "",
        page.snippet?.trim() || "(No preview fragment returned.)",
      ].join("\n")
      if (onOpenReferencePreview) {
        onOpenReferencePreview({
          title: page.title,
          path: displayPath,
          source: referenceSourceLabel(page),
          external: true,
          content: previewContent,
          snippet: page.snippet ?? "",
        })
        return
      }
      if (target) {
        await openUrl(target).catch((err) => {
          console.warn("[chat refs] failed to open external reference:", err)
        })
      }
      return
    }
    if (!project) return
    const pp = normalizePath(project.path)
    const id = getFileName(page.path.replace(/^wiki\//, "").replace(/\.md$/, ""))
    const candidates = [
      projectAbsolutePath(pp, page.path),
      `${pp}/wiki/entities/${id}.md`,
      `${pp}/wiki/concepts/${id}.md`,
      `${pp}/wiki/sources/${id}.md`,
      `${pp}/wiki/queries/${id}.md`,
      `${pp}/wiki/synthesis/${id}.md`,
      `${pp}/wiki/comparisons/${id}.md`,
      `${pp}/wiki/${id}.md`,
    ]
    for (const candidate of candidates) {
      try {
        const content = await readFile(candidate)
        if (onOpenReferencePreview) {
          onOpenReferencePreview({
            title: page.title,
            path: candidate,
            content,
          })
        } else {
          openFileInPreview(candidate, content)
        }
        return
      } catch {
        // try next
      }
    }
    const fallbackPath = projectAbsolutePath(pp, page.path)
    const fallbackContent = `Unable to load: ${page.path}`
    if (onOpenReferencePreview) {
      onOpenReferencePreview({
        title: page.title,
        path: fallbackPath,
        content: fallbackContent,
      })
    } else {
      openFileInPreview(fallbackPath, fallbackContent)
    }
  }, [project, generatedOutputs, onOpenReferencePreview, openFileInPreview])

  if (citedPages.length === 0 && generatedOutputs.length === 0) return null

  const MAX_COLLAPSED = 3
  const visiblePages = expanded ? citedPages : citedPages.slice(0, MAX_COLLAPSED)
  const visibleOutputs = outputsExpanded ? generatedOutputs : generatedOutputs.slice(0, MAX_COLLAPSED)
  const hasMore = citedPages.length > MAX_COLLAPSED
  const hasMoreOutputs = generatedOutputs.length > MAX_COLLAPSED

  return (
    <div className="space-y-1">
      {generatedOutputs.length > 0 && (
        <div className="rounded-md border border-primary/20 bg-primary/5 text-xs mb-1">
          <button
            type="button"
            onClick={() => hasMoreOutputs && setOutputsExpanded(!outputsExpanded)}
            className="flex w-full items-center gap-1.5 px-2 py-1 text-primary transition-colors hover:text-primary/80"
          >
            <Sparkles className="h-3 w-3 shrink-0" />
            <span className="font-medium">{t("chat.generatedOutputs")} ({generatedOutputs.length})</span>
            {hasMoreOutputs && (
              outputsExpanded
                ? <ChevronDown className="h-3 w-3 ml-auto" />
                : <ChevronRight className="h-3 w-3 ml-auto" />
            )}
          </button>
          <div className="px-2 pb-1.5">
            {visibleOutputs.map((page, i) => {
              const refType = getRefType(page.path, page)
              const config = REF_TYPE_CONFIG[refType] ?? REF_TYPE_CONFIG.source
              const Icon = config.icon
              const absoluteOutputPath = project ? projectAbsolutePath(project.path, page.path) : page.path
              const isImageOutput = isGeneratedOutputImage(absoluteOutputPath)
              const imageSrc = isImageOutput ? convertFileSrc(absoluteOutputPath) : null
              return (
                <div
                  key={page.path}
                  className="flex w-full items-start gap-1.5 rounded text-left"
                  title={page.path}
                >
                  <span className="mt-1 text-[10px] text-primary/60 w-4 shrink-0 text-right">[{i + 1}]</span>
                  <button
                    type="button"
                    onClick={() => openCitedPage(page)}
                    className="flex min-w-0 flex-1 items-start gap-2 rounded px-1 py-1 text-left hover:bg-primary/10 transition-colors"
                  >
                    {imageSrc ? (
                      <span className="h-14 w-20 shrink-0 overflow-hidden rounded border border-primary/20 bg-background/80">
                        <img
                          src={imageSrc}
                          alt={page.title}
                          loading="lazy"
                          className="h-full w-full object-cover"
                          onError={(event) => {
                            event.currentTarget.style.opacity = "0"
                          }}
                        />
                      </span>
                    ) : (
                      <Icon className={`mt-0.5 h-3 w-3 shrink-0 ${config.color}`} />
                    )}
                    <span className="min-w-0 flex-1 text-foreground/90">
                      <span className="block truncate">{page.title}</span>
                      <span className="mt-0.5 block truncate text-[10px] text-muted-foreground/75">
                        {referenceLocator(page)}
                      </span>
                    </span>
                    <span className="shrink-0 rounded border border-primary/20 bg-background/80 px-1 py-0 text-[10px] text-primary">
                      {t("chat.generatedOutput")}
                    </span>
                  </button>
                </div>
              )
            })}
            {hasMoreOutputs && !outputsExpanded && (
              <button
                type="button"
                onClick={() => setOutputsExpanded(true)}
                className="w-full text-center text-[10px] text-primary/70 hover:text-primary pt-0.5"
              >
                +{generatedOutputs.length - MAX_COLLAPSED} more...
              </button>
            )}
          </div>
        </div>
      )}
      {citedPages.length > 0 && (
        <div className="rounded-md border border-border/60 bg-muted/30 text-xs mb-1">
          <div className="flex items-center px-2 py-1 text-muted-foreground">
            <button
              type="button"
              onClick={() => hasMore && setExpanded(!expanded)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-foreground transition-colors"
            >
              <FileText className="h-3 w-3 shrink-0" />
              <span className="font-medium">{t("chat.references")} ({citedPages.length})</span>
              {hasMore && (
                expanded
                  ? <ChevronDown className="h-3 w-3 ml-auto" />
                  : <ChevronRight className="h-3 w-3 ml-auto" />
              )}
            </button>
            {onOpenContextDetails && (
              <button
                type="button"
                onClick={() => onOpenContextDetails(contextReferences)}
                className="ml-2 inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] hover:bg-accent hover:text-foreground"
                title={t("chat.contextDetails")}
              >
                <ListTree className="h-3 w-3" />
                {t("chat.details")}
              </button>
            )}
          </div>
          <div className="px-2 pb-1.5">
        <ReferenceKnowledgeGraph references={citedPages} onOpenReference={openCitedPage} />
        {visiblePages.map((page, i) => {
          const refType = getRefType(page.path, page)
          const config = REF_TYPE_CONFIG[refType] ?? REF_TYPE_CONFIG.source
          const Icon = config.icon
          const info = imageInfos[page.path]
          const hasImages = (info?.count ?? 0) > 0
          return (
            // Outer is a div, NOT a button — we have two click
            // targets inside (image badge + main row) and nesting
            // a button inside a button is invalid HTML and breaks
            // event delegation. Hover effect shifts to the inner
            // buttons individually so each gives feedback.
            <div
              key={page.path}
              className="flex w-full items-center gap-1.5 rounded text-left"
              title={page.kind === "external" || page.kind === "code"
                ? `${referenceSourceLabel(page)}: ${referenceLocator(page)}`
                : page.path}
            >
              <span className="text-[10px] text-muted-foreground/60 w-4 shrink-0 text-right">[{i + 1}]</span>
              {/*
               * Image badge — clickable, separately from the page
               * row. Click → resolve the FIRST image's raw source
               * (`raw/sources/<slug>.<ext>`) and open the FULL
               * combined-extraction preview, scrolled to that
               * image. This mirrors the search-view lightbox
               * "Jump to source document" behavior so the two
               * surfaces feel consistent.
               *
               * Icon: lucide `Image` (picture-frame outline with
               * mountain + sun) — direct visual cue for "image",
               * NOT `Camera` which reads as "take a photo".
               */}
              {hasImages && info?.firstUrl && (
                <button
                  type="button"
                  onClick={() => handleJumpToImageSource(info.firstUrl!, page.path)}
                  className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-blue-600 hover:bg-blue-100/40 dark:text-blue-400 dark:hover:bg-blue-900/30 transition-colors"
                  title={`Open original document at first image (${info.count} image${info.count === 1 ? "" : "s"} on this page)`}
                >
                  <ImageIcon className="h-3 w-3" />
                  {info.count}
                </button>
              )}
              <button
                type="button"
                onClick={() => openCitedPage(page)}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-accent/50 transition-colors"
              >
                <Icon className={`h-3 w-3 shrink-0 ${config.color}`} />
                <span className="min-w-0 flex-1 text-foreground/80">
                  <span className="block truncate">{page.title}</span>
                  {(page.kind === "external" || page.kind === "code") && (
                    <span className="mt-0.5 block truncate text-[10px] text-muted-foreground/75">
                      {referenceLocator(page)}
                    </span>
                  )}
                </span>
                {(page.kind === "external" || page.kind === "code") && (
                  <span className="shrink-0 rounded border border-border/60 bg-background/80 px-1 py-0 text-[10px] text-muted-foreground">
                    {referenceSourceLabel(page)}
                  </span>
                )}
              </button>
            </div>
          )
        })}
        {hasMore && !expanded && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="w-full text-center text-[10px] text-muted-foreground hover:text-primary pt-0.5"
          >
            +{citedPages.length - MAX_COLLAPSED} more...
          </button>
        )}
          </div>
      </div>
      )}
    </div>
  )
}


/**
 * Extract cited wiki pages from the hidden <!-- cited: 1, 3, 5 --> comment.
 * Maps page numbers back to the pages that were sent to the LLM.
 */
function extractCitedPages(text: string): CitedPage[] {
  const citedMatch = text.match(/<!--\s*cited:\s*(.+?)\s*-->/)
  if (citedMatch && lastQueryPages.length > 0) {
    const numbers = citedMatch[1]
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !isNaN(n) && n >= 1 && n <= lastQueryPages.length)

    const pages = numbers.map((n) => lastQueryPages[n - 1])
    if (pages.length > 0) return pages
  }

  // Fallback: if LLM used [1], [2] notation in text, try to match those
  if (lastQueryPages.length > 0) {
    const numberRefs = text.match(/\[(\d+)\]/g)
    if (numberRefs) {
      const numbers = [...new Set(numberRefs.map((r) => parseInt(r.slice(1, -1), 10)))]
        .filter((n) => n >= 1 && n <= lastQueryPages.length)
      if (numbers.length > 0) {
        return numbers.map((n) => lastQueryPages[n - 1])
      }
    }
  }

  // Fallback for persisted messages: extract [[wikilinks]] from the text
  // Try to resolve each wikilink to a real file path by checking common wiki subdirectories
  const wikilinks = text.match(/\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g)
  if (wikilinks) {
    const seen = new Set<string>()
    const pages: CitedPage[] = []
    const WIKI_DIRS = ["entities", "concepts", "sources", "queries", "synthesis", "comparisons"]

    for (const link of wikilinks) {
      const nameMatch = link.match(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/)
      if (nameMatch) {
        const id = splitWikilinkTarget(nameMatch[1]).page
        const display = nameMatch[2]?.trim() || id

        // Skip if id contains path separators (already a path like queries/xxx)
        if (seen.has(id)) continue
        seen.add(id)

        // Try to find the file in known wiki subdirectories
        let resolvedPath = ""
        if (id.includes("/")) {
          // Already has directory like "queries/my-query"
          resolvedPath = `wiki/${id}.md`
        } else {
          // Search in common directories
          for (const dir of WIKI_DIRS) {
            resolvedPath = `wiki/${dir}/${id}.md`
            // We can't do async file checking here, so try all known patterns
            // The click handler will try multiple paths
            break // Use first candidate, click handler resolves the rest
          }
          if (!resolvedPath) resolvedPath = `wiki/${id}.md`
        }

        pages.push({ title: display, path: resolvedPath })
      }
    }
    if (pages.length > 0) return pages
  }

  // No citations found
  return []
}

interface StreamingMessageProps {
  content: string
  agentEvents?: ChatAgentEvent[]
  startedAt?: number
}

export function StreamingMessage({ content, agentEvents = [], startedAt }: StreamingMessageProps) {
  const { t } = useTranslation()
  const { thinking, answer } = useMemo(() => separateThinking(content), [content])
  // 模型调用的开始/结束包含 token 统计，实时区只展示可读的工具进度。
  const recent = agentEvents.filter((event) => event.stage !== "writing").slice(-3)
  const title = (
    <>
      <span className="animate-pulse">{t(answer ? "chat.agent.writing" : "chat.agentChanges.working")}</span>
      {startedAt !== undefined && <>· <LiveElapsed startedAt={startedAt} /></>}
    </>
  )
  return (
    <div className="flex flex-row gap-2">
      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Bot className="h-4 w-4" />
      </div>
      <div className="flex min-w-0 max-w-[80%] flex-col gap-1.5">
        {recent.length || thinking ? (
          <ActivityDetails running title={title}>
            {recent.length > 0 && <AgentActivity events={recent} running />}
            {thinking && <div className="line-clamp-3 whitespace-pre-wrap break-words leading-relaxed">{thinking.slice(-240)}</div>}
          </ActivityDetails>
        ) : (
          <div className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground">{title}</div>
        )}
        {answer && (
          <div className="rounded-lg bg-muted px-3 py-2 text-[13px] leading-relaxed text-foreground">
            <MarkdownContent content={answer} />
          </div>
        )}
      </div>
    </div>
  )
}

function AgentActivity({ events, running = false }: { events: ChatAgentEvent[]; running?: boolean }) {
  const { t } = useTranslation()
  const visible = events.filter((event, index, arr) => {
    const prev = arr[index - 1]
    return !prev
      || prev.stage !== event.stage
      || prev.query !== event.query
      || prev.tool !== event.tool
      || prev.message !== event.message
  })
  if (visible.length === 0) return null

  return (
    <div className="flex flex-col gap-1.5 py-0.5">
      {visible.map((event, index) => {
        const active = running && index === visible.length - 1
        const stage = t(`chat.agent.${event.stage}`)
        const detail = running ? event.message?.split("\n", 1)[0].trim() : undefined
        const count = detail?.match(/^(\d+) (?:result|source snippet)\(s\)/)
        const file = detail?.match(/^(?:read|wrote) ((?:wiki|raw|agent-workspace)\/.+)$/)
        let progress = detail?.split(";", 1)[0]
        if (count) progress = t("chat.agent.resultCount", { count: Number(count[1]) })
        else if (file) progress = getFileName(file[1])
        else if (detail && /^(?:[\[{]|read source in |\d+ skill\(s\))/.test(detail)) progress = undefined
        const Icon = agentStageIcon(event.stage)
        return (
          <div
            key={`${event.stage}-${event.query ?? ""}-${index}`}
            className={`flex min-w-0 items-center gap-2 text-xs ${
              active ? "text-foreground" : "text-muted-foreground"
            }`}
          >
            <span
              className={`flex h-4 w-4 shrink-0 items-center justify-center ${
                active
                  ? "text-primary/70"
                  : "text-muted-foreground/60"
              }`}
            >
              <Icon className={`h-3.5 w-3.5 ${active ? "animate-pulse" : ""}`} />
            </span>
            <span className="truncate">
              {running ? (progress && progress !== stage ? `${stage} · ${progress}` : stage) : event.message || stage}
              {event.query ? <span className="text-muted-foreground"> · {event.query}</span> : null}
              {!count && typeof event.count === "number" ? (
                <span className="text-muted-foreground"> · {t("chat.agent.resultCount", { count: event.count })}</span>
              ) : null}
            </span>
            {!running && event.timestamp && (
              <time className="ml-auto shrink-0 text-[10px] tabular-nums text-muted-foreground/70">
                {new Date(event.timestamp).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </time>
            )}
          </div>
        )
      })}
    </div>
  )
}

function agentStageIcon(stage: ChatAgentEventStage) {
  switch (stage) {
    case "understanding":
      return Target
    case "tool_call":
      return Sparkles
    case "tool_result":
      return Check
    case "searching_wiki":
      return BookOpen
    case "searching_graph":
      return GitMerge
    case "searching_web":
      return Globe
    case "searching_code":
      return Code2
    case "reading_context":
      return Layout
    case "writing":
      return Bot
    case "routing":
    default:
      return Sparkles
  }
}

function MarkdownContent({ content: answer }: { content: string }) {

  // Project path for resolving wiki-relative image src in chat
  // replies (LLM may surface images that came in via retrieved
  // chunks, e.g. when the chat answer cites a diagram from a wiki
  // page). Same convention the file-preview uses.
  const projectPath = useWikiStore((s) => s.project?.path ?? null)

  const processed = useMemo(() => processContent(answer), [answer])
  const renderLanguage = useMemo(() => detectLanguage(answer), [answer])
  const direction = getTextDirection(renderLanguage)
  const htmlLang = getHtmlLang(renderLanguage)

  return (
    <div>
      <div
        className="chat-markdown prose max-w-none dark:prose-invert prose-code:before:content-none prose-code:after:content-none"
        dir={direction}
        lang={htmlLang}
        style={{ textAlign: "start" }}
      >
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkMath]}
          rehypePlugins={[rehypeKatex]}
          components={{
            a: ({ href, children }) => {
              if (href?.startsWith("wikilink:")) {
                const pageName = href.slice("wikilink:".length)
                return <WikiLink pageName={pageName}>{children}</WikiLink>
              }
              return (
                <span className="text-primary underline cursor-default" title={href}>
                  {children}
                </span>
              )
            },
            img: ({ src, alt, ...props }) => (
              <img
                src={typeof src === "string" ? resolveMarkdownImageSrc(src, projectPath) : undefined}
                alt={alt ?? ""}
                className="my-2 max-w-full rounded border border-border/40"
                loading="lazy"
                {...props}
              />
            ),
            table: ({ children, ...props }) => (
              <div className="my-2 overflow-x-auto rounded border border-border">
                <table className="w-full border-collapse text-xs" {...props}>{children}</table>
              </div>
            ),
            thead: ({ children, ...props }) => (
              <thead className="bg-muted" {...props}>{children}</thead>
            ),
            th: ({ children, ...props }) => (
              <th className="border border-border/80 px-3 py-1.5 text-start font-semibold bg-muted" {...props}>{children}</th>
            ),
            td: ({ children, ...props }) => (
              <td className="border border-border/60 px-3 py-1.5" {...props}>{children}</td>
            ),
            pre: ({ children, ...props }) => {
              const mermaid = unwrapMermaidPre(children)
              if (mermaid) return <>{mermaid}</>
              return (
                <pre
                  dir="ltr"
                  className="rounded bg-background/50 p-2 text-xs overflow-x-auto"
                  style={{ textAlign: "left" }}
                  {...props}
                >
                  {children}
                </pre>
              )
            },
            code: ({ className, children, ...props }) => {
              const lang = className?.replace("language-", "")
              const codeText = String(children).replace(/\n$/, "")
              if (lang === "mermaid") {
                return <MermaidDiagram code={codeText} />
              }
              return <code dir="ltr" className={className} {...props}>{children}</code>
            },
          }}
        >
          {processed}
        </ReactMarkdown>
      </div>
    </div>
  )
}

/**
 * Separate <think>...</think> blocks from the main answer.
 * Handles multiple think blocks and partial (unclosed) thinking during streaming.
 */
function separateThinking(content: string): { thinking: string | null; answer: string } {
  const text = content.replace(/<!--.*?-->/gs, "").trimEnd()
  // Match complete <think>...</think> and <thinking>...</thinking> blocks
  const thinkRegex = /<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi
  const thinkParts: string[] = []
  let answer = text

  let match: RegExpExecArray | null
  while ((match = thinkRegex.exec(text)) !== null) {
    thinkParts.push(match[1].trim())
  }
  answer = answer.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "").trim()

  // Handle unclosed <think> or <thinking> tag (streaming in progress)
  const unclosedMatch = answer.match(/<think(?:ing)?>([\s\S]*)$/i)
  if (unclosedMatch) {
    thinkParts.push(unclosedMatch[1].trim())
    answer = answer.replace(/<think(?:ing)?>[\s\S]*$/i, "").trim()
  }

  const thinking = thinkParts.length > 0 ? thinkParts.join("\n\n") : null
  return { thinking, answer }
}

/**
 * Process content to create clickable links:
 * - [[wikilinks]] → markdown links with wikilink: protocol
 */
function processContent(text: string): string {
  let result = text

  // Rewrite Obsidian image embeds (`![[…]]`) into standard markdown
  // FIRST — before the `[[…]]` → wikilink conversion below, which
  // would otherwise mangle the embed target into a broken
  // `wikilink:` image. Same rule the wiki reader / raw preview use.
  result = transformImageEmbeds(result)

  // Wrap bare \begin{...}...\end{...} blocks with $$ for remark-math
  result = result.replace(
    /(?<!\$\$\s*)(\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\})(?!\s*\$\$)/g,
    (_match, block: string) => `$$\n${block}\n$$`,
  )

  // Only apply Unicode conversion to text outside of math delimiters
  // Split on $$...$$ and $...$ blocks, only convert non-math parts
  const parts = result.split(/(\$\$[\s\S]*?\$\$|\$[^$\n]+?\$)/g)
  result = parts
    .map((part) => {
      if (part.startsWith("$")) return part // preserve math
      return convertLatexToUnicode(part)
    })
    .join("")

  // Fix malformed wikilinks like [[name] (missing closing bracket)
  result = result.replace(/\[\[([^\]]+)\](?!\])/g, "[[$1]]")

  // Convert [[wikilinks]] to markdown links
  result = result.replace(
    /\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g,
    (_match, pageName: string, displayText?: string) => {
      const display = displayText?.trim() || pageName.trim()
      return `[${display}](wikilink:${pageName.trim()})`
    }
  )

  return result
}

function WikiLink({ pageName: rawPageName, children }: { pageName: string; children: React.ReactNode }) {
  const project = useWikiStore((s) => s.project)
  const openFileInPreview = useWikiStore((s) => s.openFileInPreview)
  const setPendingScrollHeading = useWikiStore((s) => s.setPendingScrollHeading)
  const [exists, setExists] = useState<boolean | null>(null)
  const resolvedPath = useRef<string | null>(null)
  const { page: pageName, anchor } = splitWikilinkTarget(rawPageName)

  useEffect(() => {
    if (!project) return
    const pp = normalizePath(project.path)
    const candidates = [
      `${pp}/wiki/entities/${pageName}.md`,
      `${pp}/wiki/concepts/${pageName}.md`,
      `${pp}/wiki/sources/${pageName}.md`,
      `${pp}/wiki/queries/${pageName}.md`,
      `${pp}/wiki/comparisons/${pageName}.md`,
      `${pp}/wiki/synthesis/${pageName}.md`,
      `${pp}/wiki/${pageName}.md`,
    ]

    let cancelled = false
    async function check() {
      for (const path of candidates) {
        try {
          await readFile(path)
          if (!cancelled) {
            resolvedPath.current = path
            setExists(true)
          }
          return
        } catch {
          // try next
        }
      }
      if (!cancelled) setExists(false)
    }
    check()
    return () => { cancelled = true }
  }, [project, pageName])

  const handleClick = useCallback(async () => {
    if (!resolvedPath.current) return
    try {
      const content = await readFile(resolvedPath.current)
      setPendingScrollHeading(anchor ? { path: resolvedPath.current, heading: anchor } : null)
      openFileInPreview(resolvedPath.current, content)
    } catch {
      // ignore
    }
  }, [openFileInPreview, setPendingScrollHeading, anchor])

  if (exists === false) {
    return (
      <span className="inline text-muted-foreground" title={`Page not found: ${pageName}`}>
        {children}
      </span>
    )
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-primary underline decoration-primary/30 hover:bg-primary/10 hover:decoration-primary"
      title={`Open wiki page: ${pageName}`}
    >
      <FileText className="inline h-3 w-3" />
      {children}
    </button>
  )
}
