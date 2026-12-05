import { act, create, type ReactTestRenderer } from "react-test-renderer"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { PropsWithChildren } from "react"
import { listDirectory } from "@/commands/fs"
import { loadProjectSchema } from "@/lib/project-schema"
import { useWikiStore } from "@/stores/wiki-store"
import { KnowledgeTree } from "./knowledge-tree"

vi.mock("@/commands/fs", () => ({ listDirectory: vi.fn() }))
vi.mock("@/lib/project-schema", () => ({ loadProjectSchema: vi.fn() }))
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: PropsWithChildren) => <div>{children}</div>,
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key === "sidebar.typeLabels.case" ? "工单" : key }),
}))

let view: ReactTestRenderer | undefined

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  useWikiStore.setState({ project: { id: "test", name: "Wiki", path: "/project" } })
  vi.mocked(listDirectory).mockResolvedValue([])
})

afterEach(async () => {
  await act(async () => view?.unmount())
  vi.unstubAllGlobals()
})

it("在全部资料中显示已声明的空工单分组", async () => {
  vi.mocked(loadProjectSchema).mockResolvedValue(
    "## Page Types\n| Type | Directory | Purpose |\n|---|---|---|\n| case | wiki/cases/ | 工单记录 |",
  )
  await act(async () => { view = create(<KnowledgeTree />) })

  const group = view!.root.findByType("button")
  expect(group.findAllByType("span").map((span) => span.children.join(""))).toEqual(["工单", "0"])
  expect(group.props.disabled).toBe(true)
})

it("项目未声明 case 时不添加空工单分组", async () => {
  vi.mocked(loadProjectSchema).mockResolvedValue("")
  await act(async () => { view = create(<KnowledgeTree />) })

  expect(view!.root.findAllByType("button")).toEqual([])
})
