import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
  Markdown,
  type MarkdownProps,
  PHONE_QUERY,
} from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import {
  ArrowDown,
  ArrowUpRight,
  BookmarkCheck,
  ChevronRight,
  FileX,
  Wrench,
  X,
} from "lucide-react"
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type WheelEvent,
} from "react"
import { formatFileSize } from "../../artifacts/file-size"
import { ReferencingMarkdown } from "../../artifacts/references/references"
import { viewerTargetKey } from "../../artifacts/target"
import { latestWorkLabel } from "../activity-label"
import { heldCallsInParts } from "../approvals"
import { ArtifactCards } from "../artifact-card"
import { useArtifactPanel } from "../artifact-panel"
import { generatedMedia } from "../bash/bash-tool-view"
import { savedMemories } from "../bash/interpret"
import { ModelMediaView } from "../bash/model-media-view"
import { ChildAsked } from "../delegation/agent-exchange"
import { ChildCards } from "../delegation/child-cards"
import { describeDelegationTool, spawnedChildren } from "../delegation/interpret"
import { useAgentMessages } from "../i18n"
import { childQuestions, describeMessageAgent } from "../message-agent/interpret"
import {
  type NormalizedFile,
  type NormalizedPart,
  type NormalizedTool,
  toolResultValue,
} from "../parts"
import { toolArtifacts, unpublishedTitles } from "../publish-artifact/interpret"
import type { PublishedArtifact } from "../publish-artifact/printed"
import { isAskTool } from "../questions/interpret"
import { QuestionCards } from "../questions/question-card"
import { builtInToolView } from "../tool-views/built-in"
import { AnswerToolViews, ProjectToolView, useAgentToolView } from "../tool-views/registry"
import { coerceWebSearchOutput, collectWebSources } from "../utils/web-search"
import { waitsForChildren } from "../waits"
import { ACTIVITY_STATUS_ROW_CLASS_NAME, ActivityStatusText } from "./activity-status"
import { ApprovalCards } from "./approval-card"
import { FileAttachments } from "./file-attachments"
import { WebSources } from "./web-sources"

/** Calls a sub-agent's row stands for, in the conversation and in its thread. */
function isDelegationRow(tool: NormalizedTool): boolean {
  return tool.toolName === "spawn_agent" || waitsForChildren(tool)
}

/**
 * Render an assistant body from normalized parts. Narration text stays on the main reading path;
 * every run of consecutive reasoning + tool parts collapses into a single "work" disclosure, so a
 * long chain of thinking and tool calls reads as one quiet line above the answer instead of a stack
 * of separate dropdowns. What the turn published closes the body as one row of cards, while each
 * publish keeps its row in the work; the project's tool views placed in the answer come just
 * before, the same way. A call held for the user's approval shows as a card right under the work
 * that made it, where the reader decides on it, and so does each sub-agent the work spawned.
 * `step-start` markers are intentionally skipped.
 */
export function AssistantBody({
  parts,
  artifacts: recorded = [],
  live = false,
  nested = false,
  runId,
}: {
  parts: readonly NormalizedPart[]
  /** What the turn published, as Sixb recorded it. A turn from before it did says so by its calls. */
  artifacts?: readonly PublishedArtifact[]
  /** True while this body is driven by an in-flight run, so its headline shows live progress. */
  live?: boolean
  /**
   * A sub-agent's work inside its card: its work reads open, and its calls held for approval are
   * on the card already.
   */
  nested?: boolean
  /** The turn's run, whose restore points say what it changed in the artifacts it revised. */
  runId?: string | null
}) {
  const blocks: React.ReactNode[] = []
  let textBuffer: string[] = []
  let workBuffer: NormalizedPart[] = []
  let fileBuffer: NormalizedFile[] = []
  let key = 0

  // Files that follow one another share a card.
  const flushFiles = () => {
    if (fileBuffer.length === 0) return
    blocks.push(<FileAttachments key={`block-${key++}`} files={fileBuffer} />)
    fileBuffer = []
  }

  const flushText = () => {
    if (textBuffer.length === 0) return
    const text = textBuffer.join("")
    textBuffer = []
    if (!text.trim()) return
    blocks.push(<TextBlock key={`block-${key++}`} text={text} nested={nested} />)
  }

  const flushWork = (inProgress: boolean) => {
    if (workBuffer.length === 0) return
    const work = workBuffer
    workBuffer = []
    // Starting and awaiting sub-agents is what their line shows, and a call held for approval is
    // what its card shows: the work line leaves them out — but not a wait that brought back a
    // question, which the work keeps on record — and a run of nothing else, or of only step
    // boundaries, has no line at all.
    const shown = work.filter(
      (part) =>
        !(
          part.kind === "tool" &&
          ((isDelegationRow(part.tool) && childQuestions(part.tool).length === 0) ||
            (!nested && heldCallsInParts([part]).length > 0) ||
            (!nested && part.tool.toolName === "ask"))
        )
    )
    if (shown.some((part) => part.kind !== "step-start")) {
      blocks.push(
        <WorkGroup key={`block-${key++}`} parts={shown} inProgress={inProgress} nested={nested} />
      )
    }
    if (nested) return

    const held = heldCallsInParts(work)
    if (held.length > 0) blocks.push(<ApprovalCards key={`approvals-${key++}`} calls={held} />)
    // The Agent's questions to the user are the reply's last word, each a card to answer.
    const asked = work.flatMap((part) =>
      part.kind === "tool" && part.tool.toolName === "ask" ? [part.tool] : []
    )
    if (asked.length > 0) blocks.push(<QuestionCards key={`questions-${key++}`} tools={asked} />)
    const spawned = spawnedChildren(work)
    if (spawned.length > 0) blocks.push(<ChildCards key={`children-${key++}`} spawned={spawned} />)
  }

  parts.forEach((part) => {
    if (part.kind !== "file") flushFiles()
    if (part.kind === "text") {
      textBuffer.push(part.text)
      // Only real narration ends a work run. Whitespace-only text parts (the model emits one per
      // step boundary) must not fragment a chain into a stack of separate "Worked" groups. A group
      // flushed here has narration after it, so it is settled — never the in-progress trailing run.
      if (part.text.trim()) flushWork(false)
      return
    }
    if (part.kind === "file") {
      flushText()
      flushWork(false)
      fileBuffer.push(part)
      return
    }
    // In a sub-agent's panel, its question to the Agent is part of the conversation, not the work.
    if (nested && part.kind === "tool" && isAskTool(part.tool.toolName)) {
      flushText()
      flushWork(false)
      blocks.push(<ChildAsked key={`block-${key++}`} tool={part.tool} />)
      return
    }
    // reasoning | tool | step-start — buffered together into one work run.
    flushText()
    workBuffer.push(part)
  })
  flushFiles()
  flushText()
  // The final work run is the only one that can still be receiving steps.
  flushWork(live)
  blocks.push(<AnswerToolViews key="answer-tools" parts={parts} />)
  const artifacts = recorded.length > 0 ? recorded : toolArtifacts(parts)
  if (artifacts.length > 0) {
    blocks.push(<ArtifactCards key="artifacts" artifacts={artifacts} runId={runId ?? null} />)
  }
  // Saving is work the reply keeps quiet about; what was remembered is the user's to see.
  savedMemories(parts).forEach((save, index) => {
    blocks.push(<SavedToMemory key={`memory:${index}`} {...save} />)
  })
  // Said where the card would be, whatever the answer claims. A live turn may still retry.
  if (!live) {
    for (const title of unpublishedTitles(parts, recorded)) {
      blocks.push(<NotPublished key={`unpublished:${title}`} title={title} />)
    }
  }

  return <div className="flex flex-col gap-3">{blocks}</div>
}

function SavedToMemory({ repo, message }: { repo: "user" | "project"; message: string }) {
  const messages = useAgentMessages().memory
  return (
    <p
      className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground"
      role="status"
    >
      <BookmarkCheck className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="shrink-0">{messages.saved(repo === "project")}</span>
      <span className="min-w-0 truncate text-muted-foreground/70" title={message}>
        · {message}
      </span>
    </p>
  )
}

function NotPublished({ title }: { title: string }) {
  const messages = useAgentMessages().artifacts
  return (
    <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground" role="status">
      <FileX className="size-3.5 shrink-0" aria-hidden="true" />
      {messages.publishFailed(title)}
    </p>
  )
}

// A reply can show or link to an artifact; the panel around the conversation says where it opens.
const TextBlock = memo(function TextBlock({ text, nested }: { text: string; nested: boolean }) {
  return (
    // `.prose` sets its own size outside Tailwind's layers: only an important size wins over it.
    <ReferencingMarkdown className={cn("prose-chat", nested && "text-sm! leading-relaxed!")}>
      {text}
    </ReferencingMarkdown>
  )
})

/**
 * A consecutive run of reasoning + tool parts, folded into a single disclosure. It stays closed
 * unless the user explicitly opens it, including while work is live. The collapsed shimmer follows
 * the newest step, keeping the main transcript informative without exposing debug detail. Inside,
 * items flow in one indented column and can expand inline when deeper inspection is useful.
 */
interface WorkGroupProps {
  readonly parts: readonly NormalizedPart[]
  readonly inProgress: boolean
  /** In a sub-agent's thread: closed like the chat's work line, without an inner scroll. */
  readonly nested?: boolean
}

function sameElements<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false
  }
  return true
}

const DETACH_THRESHOLD_PX = 24
const REATTACH_THRESHOLD_PX = 12
const REASONING_COMPONENTS: MarkdownProps["components"] = { img: () => null }

function usePhoneSheet(enabled: boolean): boolean {
  const [phone, setPhone] = useState(false)

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      setPhone(false)
      return
    }
    const mql = window.matchMedia(PHONE_QUERY)
    const onChange = () => setPhone(mql.matches)
    setPhone(mql.matches)
    mql.addEventListener("change", onChange)
    return () => mql.removeEventListener("change", onChange)
  }, [enabled])

  return enabled && phone
}

function WorkGroupView({ parts, inProgress, nested = false }: WorkGroupProps) {
  const messages = useAgentMessages()
  const [open, setOpen] = useState(false)
  const phoneSheet = usePhoneSheet(!nested)
  const sources = collectWebSources(parts)
  const searches = parts.flatMap((part) =>
    part.kind === "tool" && part.tool.toolName === "web_search" ? [part.tool] : []
  )
  const searchFailed = searches.some((tool) => tool.state === "output-error")
  const emptySearch =
    searches.length > 0 &&
    searches.every(
      (tool) =>
        tool.state === "output-available" && coerceWebSearchOutput(tool.output)?.length === 0
    )

  const made = parts.flatMap((part) => {
    if (part.kind !== "tool" || part.tool.toolName !== "bash") return []
    const media = generatedMedia(part.tool)
    return media ? [media] : []
  })
  const toolCount = parts.reduce((count, part) => count + (part.kind === "tool" ? 1 : 0), 0)
  const hasTools = toolCount > 0
  const liveLabel = latestWorkLabel(parts, messages)
  // Named by what it holds, not in a tense: the same line is read while the turn still works,
  // while it waits on the reader, and once it is done.
  const label = hasTools ? messages.activity.steps(toolCount) : messages.activity.reasoning

  const triggerLabel = inProgress ? (
    <ActivityStatusText label={liveLabel} className="shimmer motion-reduce:animate-none" />
  ) : (
    <span>{label}</span>
  )

  const stepsContent = <WorkStepsList parts={parts} />

  const afterTrigger = (
    <>
      {made.length > 0 ? (
        <div className="mt-3 flex flex-col gap-5">
          {made.map(({ media, running }, index) => (
            <ModelMediaView
              key={media.callId ?? `making:${index}`}
              media={media}
              running={running}
            />
          ))}
        </div>
      ) : null}
      <WebSources sources={sources} />
      {searchFailed || emptySearch ? (
        <p className="mt-2 px-1 text-xs text-muted-foreground" role="status">
          {searchFailed ? messages.activity.searchFailedHint : messages.activity.noSources}
        </p>
      ) : null}
    </>
  )

  if (phoneSheet) {
    return (
      <div className="max-w-full">
        <Drawer open={open} onOpenChange={setOpen}>
          <DrawerTrigger asChild>
            <button
              type="button"
              data-state={open ? "open" : "closed"}
              className={cn(
                ACTIVITY_STATUS_ROW_CLASS_NAME,
                "outline-none transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              )}
            >
              {triggerLabel}
              <ChevronRight className="size-3.5 shrink-0 opacity-50 transition-all group-hover:opacity-100 group-focus-visible:opacity-100 group-data-[state=open]:rotate-90 group-data-[state=open]:opacity-100" />
            </button>
          </DrawerTrigger>
          <DrawerContent data-work-sheet="" className="max-h-[82dvh] outline-none">
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/60 px-4 pt-3 pb-2.5">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <DrawerTitle className="min-w-0 truncate text-sm font-semibold text-foreground">
                  {inProgress ? (
                    <ActivityStatusText
                      label={liveLabel}
                      className="shimmer motion-reduce:animate-none"
                    />
                  ) : (
                    label
                  )}
                </DrawerTitle>
                {inProgress && hasTools ? (
                  <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                    {label}
                  </span>
                ) : null}
              </div>
              <DrawerDescription className="sr-only">{label}</DrawerDescription>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label={messages.artifacts.close}
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
            <WorkStepsScroll inProgress={inProgress} mobile>
              {stepsContent}
            </WorkStepsScroll>
          </DrawerContent>
        </Drawer>
        {afterTrigger}
      </div>
    )
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="max-w-full">
      <CollapsibleTrigger
        className={cn(
          ACTIVITY_STATUS_ROW_CLASS_NAME,
          "outline-none transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        )}
      >
        {triggerLabel}
        <ChevronRight className="size-3.5 shrink-0 opacity-50 transition-all group-hover:opacity-100 group-focus-visible:opacity-100 group-data-[state=open]:rotate-90 group-data-[state=open]:opacity-100" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        {nested ? (
          <div className="mt-2 ml-1 flex flex-col gap-3 border-l border-border py-0.5 pr-2 pl-3.5">
            {stepsContent}
          </div>
        ) : (
          <WorkStepsScroll inProgress={inProgress}>{stepsContent}</WorkStepsScroll>
        )}
      </CollapsibleContent>
      {afterTrigger}
    </Collapsible>
  )
}

function WorkStepsList({ parts }: { readonly parts: readonly NormalizedPart[] }) {
  return (
    <>
      {parts.map((part, index) => {
        if (part.kind === "reasoning") {
          return <GroupReasoning key={index} text={part.text} streaming={part.streaming} />
        }
        if (part.kind === "tool") {
          return <ToolCallRow key={index} tool={part.tool} parts={parts} />
        }
        return null
      })}
    </>
  )
}

function WorkStepsScroll({
  inProgress,
  mobile = false,
  children,
}: {
  readonly inProgress: boolean
  readonly mobile?: boolean
  readonly children: ReactNode
}) {
  const messages = useAgentMessages().activity
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const followingRef = useRef(inProgress)
  const lastScrollTopRef = useRef(0)
  const [detached, setDetached] = useState(false)

  const syncEdges = useCallback((box: HTMLDivElement) => {
    const remaining = box.scrollHeight - box.scrollTop - box.clientHeight
    box.toggleAttribute("data-fade-top", box.scrollTop > 2)
    box.toggleAttribute("data-fade-bottom", remaining > 2)
    return remaining
  }, [])

  const pinToBottom = useCallback(
    (box: HTMLDivElement) => {
      box.scrollTop = Math.max(0, box.scrollHeight - box.clientHeight)
      lastScrollTopRef.current = box.scrollTop
      syncEdges(box)
    },
    [syncEdges]
  )

  // Active turns open pinned to the live bottom before paint; settled turns open at the top.
  useLayoutEffect(() => {
    const box = scrollRef.current
    if (!box) return
    if (inProgress) {
      followingRef.current = true
      setDetached(false)
      pinToBottom(box)
    } else {
      followingRef.current = false
      setDetached(false)
      lastScrollTopRef.current = box.scrollTop
      syncEdges(box)
    }
  }, [inProgress, pinToBottom, syncEdges])

  // Follow newly streamed reasoning deltas and tool rows until the reader scrolls upward.
  // biome-ignore lint/correctness/useExhaustiveDependencies: children drives synchronous follow on stream updates
  useLayoutEffect(() => {
    const box = scrollRef.current
    if (!box) return
    if (inProgress && followingRef.current) {
      pinToBottom(box)
    } else {
      syncEdges(box)
    }
  }, [children, inProgress, pinToBottom, syncEdges])

  useEffect(() => {
    const box = scrollRef.current
    const inner = contentRef.current
    if (!box || !inner) return

    const onResize = () => {
      if (inProgress && followingRef.current) {
        pinToBottom(box)
      } else {
        const remaining = syncEdges(box)
        if (inProgress && !followingRef.current && remaining > DETACH_THRESHOLD_PX) {
          setDetached((prev) => (prev ? prev : true))
        }
      }
    }

    const onScroll = () => {
      const movedUp = box.scrollTop < lastScrollTopRef.current - 1
      lastScrollTopRef.current = box.scrollTop
      const remaining = syncEdges(box)
      if (remaining <= REATTACH_THRESHOLD_PX) {
        followingRef.current = true
        setDetached((prev) => (prev ? false : prev))
      } else if (movedUp && remaining > DETACH_THRESHOLD_PX) {
        followingRef.current = false
        if (inProgress) setDetached((prev) => (prev ? prev : true))
      }
    }

    const observer = new ResizeObserver(onResize)
    observer.observe(inner)
    observer.observe(box)
    box.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      observer.disconnect()
      box.removeEventListener("scroll", onScroll)
    }
  }, [inProgress, pinToBottom, syncEdges])

  const releaseOnUpwardWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (event.deltaY >= 0) return
    const box = scrollRef.current
    if (!box || box.scrollHeight <= box.clientHeight) return
    followingRef.current = false
    if (inProgress && box.scrollHeight - box.scrollTop - box.clientHeight > REATTACH_THRESHOLD_PX) {
      setDetached(true)
    }
  }

  const jumpToLatest = () => {
    const box = scrollRef.current
    followingRef.current = true
    setDetached(false)
    if (box) pinToBottom(box)
  }

  return (
    <div className={cn("relative min-h-0", mobile && "flex flex-1 flex-col")}>
      <div
        ref={scrollRef}
        data-work-scroll=""
        onWheel={releaseOnUpwardWheel}
        className={cn(
          "sixb-work-scroll scrollbar-thin overflow-y-auto overscroll-contain",
          mobile
            ? "max-h-[min(64dvh,32rem)] px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]"
            : "mt-2 ml-1 max-h-[min(24rem,50vh)] border-l border-border py-0.5 pr-2 pl-3.5"
        )}
      >
        <div ref={contentRef} className="flex flex-col gap-3">
          {children}
        </div>
      </div>
      {inProgress && detached ? (
        <button
          type="button"
          data-work-latest=""
          onClick={jumpToLatest}
          className="sixb-work-latest absolute bottom-2 left-1/2 z-10 flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-foreground outline-none transition-transform hover:scale-[1.02] active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            className="size-1.5 rounded-full bg-sky-500 motion-safe:animate-pulse"
            aria-hidden="true"
          />
          <span>{messages.latest}</span>
          <ArrowDown className="size-3 text-muted-foreground" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}

function sameWorkGroup(prev: WorkGroupProps, next: WorkGroupProps): boolean {
  return (
    prev.inProgress === next.inProgress &&
    (prev.nested ?? false) === (next.nested ?? false) &&
    sameElements(prev.parts, next.parts)
  )
}

const WorkGroup = memo(WorkGroupView, sameWorkGroup)

/** Reasoning inside a work group: structured Markdown notes subordinate to the main answer. */
const GroupReasoning = memo(function GroupReasoning({
  text,
  streaming,
}: {
  text: string
  streaming: boolean
}) {
  if (!text.trim()) return null
  return (
    <Markdown
      className="sixb-reasoning-prose"
      components={REASONING_COMPONENTS}
      data-streaming={streaming ? "true" : undefined}
    >
      {text}
    </Markdown>
  )
})

/**
 * A single tool call within a work group. A project view placed in the work takes the row; else
 * framework tools render through purpose-built views, and other tools fall back to the generic
 * inspector. All keep their bodies borderless and inline so an expanded result flows within the
 * group rather than reading as a nested dropdown.
 */
interface ToolCallRowProps {
  readonly tool: NormalizedTool
  /** The rest of its work, which names the children a wait is for. */
  readonly parts: readonly NormalizedPart[]
}

function ToolCallRowView({ tool, parts }: ToolCallRowProps) {
  const view = useAgentToolView(tool.toolName)
  const row =
    view?.placement === "work" ? (
      <ProjectToolView
        view={view}
        tool={tool}
        fallback={<BuiltInToolRow tool={tool} parts={parts} />}
      />
    ) : (
      <BuiltInToolRow tool={tool} parts={parts} />
    )
  if (!tool.outputFile) return row

  return (
    <div className="min-w-0">
      {row}
      <SavedOutputLink file={tool.outputFile} toolName={tool.toolName} />
    </div>
  )
}

function sameToolCallRow(prev: ToolCallRowProps, next: ToolCallRowProps): boolean {
  return Object.is(prev.tool, next.tool) && sameElements(prev.parts, next.parts)
}

const ToolCallRow = memo(ToolCallRowView, sameToolCallRow)

/**
 * Under a call whose output was too large for the model's context, the whole output it saved: it
 * opens beside the conversation, or in a new tab where there is no panel.
 */
export function SavedOutputLink({
  file,
  toolName,
}: {
  readonly file: NormalizedFile
  readonly toolName: string
}) {
  const panel = useArtifactPanel()
  const messages = useAgentMessages().activity
  const files = useAgentMessages().files
  const locale = useLocale()
  if (!file.source) return null

  // Named for the call it came from, not the call id the run stored it under.
  const extension = /\.[a-z0-9]+$/i.exec(file.fileRef.fileName ?? "")?.[0] ?? ".txt"
  const source = { ...file.source, name: messages.savedOutputName(toolName, extension) }
  const target = { type: "file", source } as const
  const selected = panel?.openKey === viewerTargetKey(target)
  const size = formatFileSize(file.fileRef.sizeBytes, locale, files)
  const className =
    "mt-1 ml-5 flex w-fit items-center gap-1 rounded-sm text-xs leading-normal text-muted-foreground/80 underline-offset-[3px] outline-none transition-colors hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline aria-pressed:text-foreground"
  const content = (
    <>
      <span>{messages.fullOutput}</span>
      <span className="tabular-nums text-muted-foreground/60">· {size}</span>
      <ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
    </>
  )

  return panel ? (
    <button
      type="button"
      className={className}
      aria-pressed={selected}
      onClick={() => panel.open(target)}
    >
      {content}
    </button>
  ) : (
    <a className={className} href={source.inlineUrl} target="_blank" rel="noreferrer">
      {content}
    </a>
  )
}

/** A tool call through the framework's view of the tool, else the generic inspector. */
export function BuiltInToolRow({
  tool,
  parts = [],
}: {
  tool: NormalizedTool
  /** The rest of its work, which names the children a wait is for. */
  parts?: readonly NormalizedPart[]
}) {
  const agentMessages = useAgentMessages()
  const messages = agentMessages.activity
  const builtIn = builtInToolView(tool)
  if (builtIn !== null) return builtIn

  // A delegation reads as what it does: the cards under the work say the rest, never its JSON.
  const delegation = describeDelegationTool(tool, parts, agentMessages)
  const isError = tool.state === "output-error"
  const hasInput = !delegation && (tool.input !== undefined || Boolean(tool.inputText))
  const hasOutput = !delegation && tool.state === "output-available" && tool.output !== undefined
  const files = tool.files ?? []
  const expandable = hasInput || hasOutput || (isError && !delegation) || files.length > 0
  // A wait that a child's question ended reads as the question, one row for each.
  const [question, ...otherQuestions] = childQuestions(tool)
  const title =
    tool.toolName === "message_agent"
      ? describeMessageAgent(tool, agentMessages).title
      : question
        ? messages.agentAsks(question.key, question.text)
        : (delegation?.title ?? tool.toolName)

  // Errors read as the same quiet marker as any other tool — no red in the transcript. The failure
  // detail lives inside the disclosure for anyone who wants to expand and debug it.
  return (
    <div className="min-w-0">
      <Collapsible>
        <CollapsibleTrigger
          disabled={!expandable}
          className="group flex w-fit max-w-full items-center gap-1.5 text-[13px] leading-normal text-muted-foreground transition-colors hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground"
        >
          <Wrench className="size-3.5 shrink-0" />
          <span
            className={cn(
              "min-w-0 font-medium",
              // A sub-agent's question reads in full.
              isAskTool(tool.toolName) ? "text-left break-words" : "truncate"
            )}
          >
            {title}
          </span>
          <ToolStatus state={tool.state} />
          {expandable ? (
            <ChevronRight className="size-3.5 shrink-0 opacity-0 transition-all group-hover:opacity-100 group-focus-visible:opacity-100 group-data-[state=open]:rotate-90 group-data-[state=open]:opacity-100" />
          ) : null}
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-2 space-y-2">
          {hasInput ? (
            <JsonViewer label={messages.input} value={tool.input ?? tool.inputText} />
          ) : null}
          {hasOutput ? (
            <JsonViewer label={messages.output} value={toolResultValue(tool.output)} />
          ) : null}
          <FileAttachments files={files} />
          {isError && !delegation ? (
            <JsonViewer label={messages.details} value={tool.errorText || messages.toolFailed} />
          ) : null}
        </CollapsibleContent>
      </Collapsible>
      {otherQuestions.map((other) => (
        <p
          key={`${other.key}:${other.text}`}
          className="mt-1 flex max-w-full items-center gap-1.5 text-[13px] leading-normal font-medium text-muted-foreground"
        >
          <Wrench className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{messages.agentAsks(other.key, other.text)}</span>
        </p>
      ))}
    </div>
  )
}

function ToolStatus({ state }: { state: NormalizedTool["state"] }) {
  // Only the in-flight state is worth a badge; a finished call (done or errored) reads from the
  // marker itself, keeping failures from flashing red in the transcript.
  const messages = useAgentMessages().activity
  const running = state === "input-streaming" || state === "input-available"
  if (!running) return null
  return (
    <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/60 shimmer">
      {messages.running}
    </span>
  )
}

function JsonViewer({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="min-w-0">
      <p className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </p>
      <pre className="scrollbar-thin max-h-60 overflow-auto rounded bg-muted/50 p-2 text-[11px] leading-relaxed text-foreground">
        {formatValue(value)}
      </pre>
    </div>
  )
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
