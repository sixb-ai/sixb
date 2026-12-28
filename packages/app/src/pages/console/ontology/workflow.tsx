import type { GetWorkflowRunResponse } from "@sixb/client"
import {
  getWorkflowAgentNodeExecutionOptions,
  getWorkflowOptions,
  getWorkflowRunOptions,
  listWorkflowRunsOptions,
} from "@sixb/client/hooks"
import { Badge, Button } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import {
  Background,
  BackgroundVariant,
  Controls,
  type Edge as XYEdge,
  type FitViewOptions,
  Handle,
  MiniMap,
  type Node,
  type NodeProps,
  type NodeTypes,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  useStore,
  useStoreApi,
} from "@xyflow/react"
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ArrowUpRight,
  Box,
  CalendarClock,
  ChevronLeft,
  Crosshair,
  GitBranch,
  History,
  Hourglass,
  Info,
  Loader2,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Timer,
  Users,
  Webhook,
  X,
  Zap,
} from "lucide-react"
import { type ReactNode, type RefObject, useEffect, useMemo, useRef } from "react"
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom"
import { useCanvasColorMode } from "../../canvas-mode"
import { folderBack } from "../../folders"
import { workflowHref, workflowRunHref } from "../../routes"
import { DetailFallback, SectionWorkspace } from "../../section-page"
import {
  CopyButton,
  FailureSummary,
  formatDuration,
  isUnrecorded,
  RunStatusPill,
  SkeletonText,
  UnrecordedHistory,
  useFormat,
} from "../../section-ui"
import {
  fieldRecordSchema,
  useValueTypes,
  type ValueSchema,
  valueSchema,
  ValueTree,
  type ValueTypeSchemas,
  workflowRunFileLinks,
  workflowStepFileLinks,
} from "../../values"
import { PillSkeleton, SkeletonBlock } from "../skeletons"
import { useWorkflowLiveUpdates } from "./hooks/workflow-live-updates"
import { AgentExecutionPanel } from "./workflows/agent-execution-panel"
import { failureReason, stepLabel, workflowLabel } from "./workflows/labels"
import { useWorkflowMessages, type WorkflowMessages } from "./workflows/messages"
import { WorkflowNodeExecutionPanel } from "./workflows/node-execution-panel"
import { NodeKindIcon } from "./workflows/node-kinds"
import { RequestWorkflowRunDialog } from "./workflows/request-run-dialog"
import { useRunNowSentence, WorkflowRunActions } from "./workflows/run-actions"
import { RunProgress } from "./workflows/run-progress"
import { useRunTime } from "./workflows/run-time"
import { SchemaShape } from "./workflows/schema-shape"
import { WorkflowRunStatusIcon } from "./workflows/status-badge"
import {
  conditionLabel,
  formatNodeDuration,
  formatRunDuration,
  isActiveRunStatus,
  type WorkflowDetail,
  type WorkflowNode,
  workflowNodeIoSchemas,
  type WorkflowNodeStatus,
  type WorkflowRunDetail,
  type WorkflowRunNode,
  type WorkflowRunStatus,
  workflowSchemas,
} from "./workflows/utils"

type WorkflowTrigger = WorkflowDetail["triggers"][number]

// --------------------------------------------------------------------------
// Page
// --------------------------------------------------------------------------

/**
 * One workflow as a canvas of its steps. A run selected from Runs overlays each step's status; a
 * step opens its definition, or for a run what it read and wrote.
 */
export function ConsoleWorkflowPage() {
  const { workflowId = "" } = useParams()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const messages = useWorkflowMessages()
  const runTime = useRunTime()
  const headerRef = useRef<HTMLDivElement>(null)

  // Panel state lives in the URL so runs are deep-linkable and the browser's
  // back/forward buttons move between views.
  const activeRunId = searchParams.get("run")
  const selectedNodeId = searchParams.get("node")
  const runsListOpen = searchParams.get("tab") === "runs"

  useWorkflowLiveUpdates({ workflowId, enabled: workflowId.length > 0 })

  const workflowQuery = useQuery({
    ...getWorkflowOptions({ path: { workflowId } }),
    enabled: workflowId.length > 0,
    retry: false,
  })

  const runQuery = useQuery({
    ...getWorkflowRunOptions({ path: { runId: activeRunId ?? "" } }),
    enabled: activeRunId !== null,
  })
  const runDetail = activeRunId ? runQuery.data : undefined
  useWorkflowLiveUpdates({
    runId: activeRunId ?? undefined,
    enabled: activeRunId !== null && (runDetail ? isActiveRunStatus(runDetail.run.status) : true),
  })

  const declaredSchemas = useMemo(
    () => (workflowQuery.data ? workflowSchemas(workflowQuery.data) : []),
    [workflowQuery.data]
  )
  const valueTypes = useValueTypes(declaredSchemas)

  const runNodesByFlowId = useMemo(() => {
    const map = new Map<string, WorkflowRunNode>()
    for (const node of runDetail?.nodes ?? []) {
      map.set(`node:${node.nodeId}`, node)
    }
    return map
  }, [runDetail])

  const runStatusByFlowId = useMemo(() => {
    if (!runDetail) return null
    const map = new Map<string, WorkflowNodeStatus>()
    for (const [id, node] of runNodesByFlowId) {
      map.set(id, node.status)
    }
    return map
  }, [runDetail, runNodesByFlowId])

  if (!workflowId) {
    return <Navigate to="/console/workflows" replace />
  }

  const back = folderBack(
    { href: "/console/workflows", label: messages.list.title },
    workflowQuery.data?.folder
  )

  if (!workflowQuery.data) {
    return (
      <DetailFallback
        section="console"
        page="workflows"
        back={back}
        name={workflowId}
        id={workflowId}
        icon={GitBranch}
        error={workflowQuery.error}
        workspace={
          <div className="relative min-h-0 w-full flex-1">
            <WorkflowHeader
              workflowId={workflowId}
              onBack={() => navigate(back.href)}
              facts={
                <span>
                  <SkeletonText className="h-2 w-40" />
                </span>
              }
              actions={
                <>
                  <SkeletonBlock className="h-8 w-[4.5rem]" />
                  <SkeletonBlock className="h-9 w-32" />
                </>
              }
            />
            {/* Where the flow will be: a few steps' outline, top to bottom. */}
            <div aria-hidden className="flex h-full flex-col items-center gap-12 pt-[190px]">
              {[0, 1, 2, 3].map((index) => (
                <SkeletonBlock key={index} className="h-[72px] w-[190px] rounded-xl" />
              ))}
            </div>
          </div>
        }
      />
    )
  }

  const workflow = workflowQuery.data
  const latestRun = workflow.latestRun

  const updateParams = (mutate: (params: URLSearchParams) => void) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        mutate(next)
        return next
      },
      { replace: false }
    )
  }

  const closeAll = () =>
    updateParams((p) => {
      p.delete("run")
      p.delete("node")
      p.delete("tab")
    })
  const selectRun = (runId: string) =>
    updateParams((p) => {
      p.set("run", runId)
      p.delete("node")
      p.delete("tab")
    })
  const backToRunsList = () =>
    updateParams((p) => {
      p.delete("run")
      p.delete("node")
      p.set("tab", "runs")
    })
  const toggleRunsList = () =>
    updateParams((p) => {
      p.delete("node")
      if (p.get("run")) {
        p.delete("run")
        p.set("tab", "runs")
        return
      }
      if (p.get("tab") === "runs") p.delete("tab")
      else p.set("tab", "runs")
    })
  const handleSelect = (id: string | null) =>
    updateParams((p) => {
      p.delete("tab")
      if (id === null || p.get("node") === id) p.delete("node")
      else p.set("node", id)
    })
  const closeNode = () => updateParams((p) => p.delete("node"))
  const closeRunsList = () => updateParams((p) => p.delete("tab"))

  const panelContent = renderPanel({
    workflow,
    valueTypes,
    activeRunId,
    runQuery: { isLoading: runQuery.isLoading, isError: runQuery.isError, data: runDetail },
    runNodesByFlowId,
    selectedNodeId,
    runsListOpen,
    onSelectRun: selectRun,
    onBackToRuns: backToRunsList,
    onClose: closeAll,
    onCloseNode: closeNode,
    onCloseRunsList: closeRunsList,
  })
  const panelOpen = panelContent !== null
  const runsActive = runsListOpen || activeRunId !== null

  return (
    <SectionWorkspace section="console" page="workflows">
      <div className="relative flex min-h-0 w-full flex-1 overflow-hidden">
        <ReactFlowProvider>
          <div className="relative min-w-0 flex-1">
            <WorkflowHeader
              cardsRef={headerRef}
              workflowId={workflow.id}
              onBack={() => navigate(back.href)}
              facts={
                activeRunId && runDetail ? (
                  <>
                    <span className="inline-flex items-center gap-1.5 text-foreground">
                      <span
                        className={cn("h-1.5 w-1.5 rounded-full", STATUS_DOT[runDetail.run.status])}
                      />
                      {messages.canvas.viewingRun}
                      <span className="text-muted-foreground">
                        {runDetail.run.subject?.primaryId ?? runTime(runDetail.run)}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={closeAll}
                      className="border-l border-border pl-3 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      {messages.canvas.exitRun}
                    </button>
                  </>
                ) : (
                  <>
                    <span>{workflowSummary(workflow, messages)}</span>
                    {workflow.flow.concurrency ? (
                      <span className="inline-flex items-center gap-1 border-l border-border pl-3">
                        <Users aria-hidden className="h-3 w-3" />
                        {messages.concurrency.limit(
                          workflow.flow.concurrency.limit,
                          workflow.flow.concurrency.keyed
                        )}
                      </span>
                    ) : null}
                    {latestRun ? (
                      <button
                        type="button"
                        onClick={() => selectRun(latestRun.id)}
                        className="inline-flex items-center gap-1 border-l border-border pl-3 text-muted-foreground hover:text-foreground"
                      >
                        <History className="h-3 w-3" />
                        {/* Which run it is about, not the workflow: "Latest run waiting since 9:41". */}
                        {messages.card.latestRun(runTime(latestRun))}
                      </button>
                    ) : null}
                  </>
                )
              }
              actions={
                <>
                  <Button
                    type="button"
                    variant={runsActive ? "secondary" : "ghost"}
                    size="sm"
                    onClick={toggleRunsList}
                    aria-expanded={runsActive}
                  >
                    <History />
                    {messages.canvas.runs}
                  </Button>
                  <RequestWorkflowRunDialog workflow={workflow} />
                </>
              }
            />
            {/* After the header in reading order: what it is, then its flow. */}
            <WorkflowCanvas
              workflow={workflow}
              selectedNodeId={selectedNodeId}
              runStatusByFlowId={runStatusByFlowId}
              onSelect={handleSelect}
              panelOpen={panelOpen}
              header={headerRef}
            />
          </div>

          <WorkflowSidePanel open={panelOpen} wide={runNodesByFlowId.has(selectedNodeId ?? "")}>
            {panelContent}
          </WorkflowSidePanel>
        </ReactFlowProvider>
      </div>
    </SectionWorkspace>
  )
}

/** The cards floating over the canvas: the way back, the workflow's name and facts, and actions. */
function WorkflowHeader({
  cardsRef,
  workflowId,
  onBack,
  facts,
  actions,
}: {
  /** The canvas fits its view below them. */
  cardsRef?: RefObject<HTMLDivElement | null>
  workflowId: string
  onBack: () => void
  facts: ReactNode
  actions: ReactNode
}) {
  const messages = useWorkflowMessages().canvas
  return (
    // On a phone the two cards are one: the actions sit under the name instead of beside it.
    <div
      ref={cardsRef}
      className="pointer-events-none absolute left-4 right-4 top-4 z-10 flex flex-wrap items-start justify-between gap-3 max-md:pointer-events-auto max-md:flex-col max-md:flex-nowrap max-md:items-stretch max-md:gap-0 max-md:overflow-hidden max-md:rounded-lg max-md:border max-md:border-border max-md:bg-card max-md:shadow-sm"
    >
      <div className="pointer-events-auto min-w-0 max-w-full overflow-hidden rounded-lg border border-border bg-card shadow-sm max-md:rounded-none max-md:border-0 max-md:shadow-none">
        <div className="flex items-center gap-3 px-3 py-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onBack}
            aria-label={messages.back}
          >
            <ChevronLeft />
          </Button>
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {messages.eyebrow}
            </p>
            <h1 className="truncate text-sm font-medium text-foreground" title={workflowId}>
              {workflowLabel(workflowId)}
            </h1>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-background/30 px-3 py-1.5 text-[11px] text-muted-foreground">
          {facts}
        </div>
      </div>

      <div className="pointer-events-auto flex items-center gap-2 rounded-lg border border-border bg-card p-1.5 shadow-sm max-md:justify-end max-md:rounded-none max-md:border-x-0 max-md:border-b-0 max-md:shadow-none">
        {actions}
      </div>
    </div>
  )
}

/** "6 steps · 1 trigger": an end is not a step, and no trigger goes unsaid only when there is one. */
function workflowSummary(workflow: WorkflowDetail, messages: WorkflowMessages): string {
  const steps = workflow.nodes.filter((node) => node.type !== "end").length
  return [
    messages.card.steps(steps),
    workflow.triggers.length > 0 ? messages.card.triggers(workflow.triggers.length) : null,
  ]
    .filter(Boolean)
    .join(" · ")
}

/** "finished 2 minutes ago" as a title: "Finished 2 minutes ago". */
function sentenceStart(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// --------------------------------------------------------------------------
// Graph model
// --------------------------------------------------------------------------

const NODE_GAP_Y = 132
/** How far right an end that branches off sits from the main line. */
const SIDE_BRANCH_X = 250
/** The handles a step is left by: its bottom on the main line, its right for an end beside it. */
const MAIN_HANDLE = "main"
const SIDE_HANDLE = "side"

interface BaseNodeData extends Record<string, unknown> {
  runStatus?: WorkflowNodeStatus
  runActive?: boolean
  /** A step's attempts in all and its time limit, from the workflow's flow. */
  attempts?: number
  timeoutMs?: number
  /** An end branches off this node on a condition, by its right side. */
  branchesOff?: boolean
}
interface StartNodeData extends BaseNodeData {
  kind: "start"
  inputCount: number
}
interface StepNodeData extends BaseNodeData {
  kind: "step"
  index: number
  label: string
  inputCount: number
  outputCount: number
}
interface ActionNodeData extends BaseNodeData {
  kind: "action"
  index: number
  label: string
  global: boolean
  scopeLabel: string
}
interface AgentNodeData extends BaseNodeData {
  kind: "agent"
  index: number
  label: string
  inputCount: number
  outputCount: number
}

interface SleepNodeData extends BaseNodeData {
  kind: "sleep"
  index: number
  label: string
  /** Absent when the wake time comes from the run's steps. */
  durationMs?: number
}

interface EndNodeData extends BaseNodeData {
  kind: "end"
  index: number
  label: string
}

/** `.then(childWorkflow)`: a node that runs another workflow. */
interface ChildNodeData extends BaseNodeData {
  kind: "workflow"
  index: number
  label: string
  workflowId: string
}

/** `.forEach(childWorkflow, items)`: a node that runs another workflow once per item. */
interface ForEachNodeData extends BaseNodeData {
  kind: "forEach"
  index: number
  label: string
  workflowId: string
  /** Children in progress at once. */
  concurrency: number
  allowFailures: boolean
}

type WorkflowNodeData =
  | StartNodeData
  | StepNodeData
  | ActionNodeData
  | AgentNodeData
  | SleepNodeData
  | EndNodeData
  | ChildNodeData
  | ForEachNodeData
type WorkflowFlowNode = Node<WorkflowNodeData>

/** A sleep's length, such as "5m" or "1h 30m". */
function formatSpan(ms: number): string {
  return formatDuration(new Date(0).toISOString(), new Date(ms).toISOString())
}

function fieldCount(shape: Readonly<Record<string, unknown>> | undefined): number {
  return Object.keys(shape ?? {}).length
}

function toNodeData(node: WorkflowNode, index: number): WorkflowNodeData {
  if (node.type === "action") {
    const global = node.objectTypeId === undefined
    return {
      kind: "action",
      index,
      label: node.key,
      global,
      scopeLabel: node.objectTypeId ?? "global",
    }
  }
  if (node.type === "agent") {
    return {
      kind: "agent",
      index,
      label: node.key,
      inputCount: fieldCount(node.input),
      outputCount: fieldCount(node.output),
    }
  }
  if (node.type === "sleep") {
    return { kind: "sleep", index, label: node.key, durationMs: node.durationMs }
  }
  if (node.type === "end") {
    return { kind: "end", index, label: node.key }
  }
  if (node.type === "workflow") {
    return { kind: "workflow", index, label: node.key, workflowId: node.workflowId }
  }
  if (node.type === "forEach") {
    return {
      kind: "forEach",
      index,
      label: node.key,
      workflowId: node.workflowId,
      concurrency: node.concurrency,
      allowFailures: node.allowFailures,
    }
  }
  return {
    kind: "step",
    index,
    label: node.key,
    inputCount: fieldCount(node.input),
    outputCount: fieldCount(node.output),
  }
}

/**
 * The flow top to bottom. An end that ends the run on a condition branches off to the side, its
 * condition on the edge into it, and the main line goes on past it.
 */
function buildWorkflowGraph(
  workflow: WorkflowDetail,
  messages: WorkflowMessages
): {
  nodes: WorkflowFlowNode[]
  edges: XYEdge[]
} {
  const inputCount = fieldCount(workflow.input)
  const nodes: WorkflowFlowNode[] = [
    {
      id: "start",
      type: "wf",
      position: { x: 0, y: 0 },
      ariaLabel: [messages.canvas.workflowInput, messages.canvas.inputFields(inputCount)].join(
        ", "
      ),
      data: { kind: "start", inputCount },
      draggable: true,
    },
  ]
  const edges: XYEdge[] = []

  let mainId = "start"
  let row = 0
  // The ends that branched off since the last step on the main line, side by side.
  let branches = 0

  workflow.nodes.forEach((node, index) => {
    const id = `node:${node.id}`
    const policy = workflow.flow.nodes[index]
    const side = node.type === "end" && node.condition !== undefined
    const data: WorkflowNodeData = {
      ...toNodeData(node, index),
      ...(policy?.attempts === undefined ? {} : { attempts: policy.attempts }),
      ...(policy?.timeoutMs === undefined ? {} : { timeoutMs: policy.timeoutMs }),
    }

    if (!side) row += 1
    nodes.push({
      id,
      type: "wf",
      position: side
        ? { x: (branches + 1) * SIDE_BRANCH_X, y: (row + 1) * NODE_GAP_Y }
        : { x: 0, y: row * NODE_GAP_Y },
      ariaLabel: nodeAriaLabel(node, index, data, messages),
      data,
      draggable: true,
    })

    // A node that runs on a condition says it on the edge into it: "kind = invoice". An end that
    // branches off leaves its step by the side, so its label sits beside the step, never on the
    // line of the main edge's.
    const label = node.condition ? conditionLabel(node.condition, messages.condition) : undefined
    edges.push({
      id: `e:${mainId}->${id}`,
      source: mainId,
      target: id,
      sourceHandle: side ? SIDE_HANDLE : MAIN_HANDLE,
      ...(label ? conditionEdge(label) : {}),
    })
    if (side) {
      const from = nodes.find((candidate) => candidate.id === mainId)
      if (from) from.data = { ...from.data, branchesOff: true }
    }

    if (side) {
      branches += 1
      return
    }
    mainId = id
    branches = 0
  })

  return { nodes, edges }
}

/** What a screen reader says of a node: "Step 2, Classify ticket, up to 5 attempts". */
function nodeAriaLabel(
  node: WorkflowNode,
  index: number,
  data: WorkflowNodeData,
  messages: WorkflowMessages
): string {
  const canvas = messages.canvas
  const facts: string[] = []

  if (node.condition) {
    facts.push(`${canvas.runsWhen} ${conditionLabel(node.condition, messages.condition)}`)
  }
  if (data.attempts !== undefined && data.attempts !== STEP_DEFAULT_ATTEMPTS) {
    facts.push(canvas.attempts(data.attempts))
  }
  if (data.timeoutMs !== undefined) facts.push(canvas.timeLimit(formatSpan(data.timeoutMs)))

  return canvas.nodeLabel(index + 1, messages.kinds[data.kind], stepLabel(node.key), facts)
}

function conditionEdge(label: string): Partial<XYEdge> {
  return {
    label,
    labelStyle: { fontSize: 11, fill: "var(--muted-foreground)" },
    labelBgStyle: { fill: "var(--card)" },
    labelBgPadding: [6, 3],
    labelBgBorderRadius: 6,
    style: { stroke: "rgb(148 163 184 / 0.55)", strokeWidth: 1.25, strokeDasharray: "4 3" },
  }
}

// --------------------------------------------------------------------------
// Canvas
// --------------------------------------------------------------------------

const RUN_ACCENT: Record<WorkflowNodeStatus, string> = {
  running: "border-amber-500/60",
  waiting: "border-violet-500/60",
  succeeded: "border-emerald-500/60",
  failed: "border-red-500/60",
  cancelled: "border-zinc-500/50",
  skipped: "border-dashed border-zinc-400/60",
}
const RUN_ICON_COLOR: Record<WorkflowNodeStatus, string> = {
  running: "text-amber-500",
  waiting: "text-violet-500",
  succeeded: "text-emerald-500",
  failed: "text-red-500",
  cancelled: "text-zinc-500",
  skipped: "text-zinc-400",
}
const STATUS_DOT: Record<WorkflowRunStatus, string> = {
  queued: "bg-sky-500",
  running: "bg-amber-500",
  waiting: "bg-violet-500",
  succeeded: "bg-emerald-500",
  failed: "bg-red-500",
  cancelled: "bg-zinc-500",
}

function WorkflowFlowCard({ data, selected }: NodeProps<WorkflowFlowNode>) {
  const messages = useWorkflowMessages()
  const isStart = data.kind === "start"
  const runStatus = data.runStatus
  const dimmed = Boolean(data.runActive) && !runStatus && !isStart

  return (
    <div
      className={cn(
        "w-[190px] cursor-pointer rounded-xl border bg-card px-3 py-2.5 shadow-sm transition-all hover:border-foreground/20",
        runStatus ? RUN_ACCENT[runStatus] : "border-border",
        dimmed && "opacity-55",
        selected && "border-primary/50 ring-2 ring-primary/30"
      )}
    >
      {!isStart ? (
        <Handle
          type="target"
          position={Position.Top}
          className="!h-2 !w-2 !border-0 !bg-muted-foreground/40"
        />
      ) : null}

      <div className="flex items-center gap-1.5">
        <NodeKindIcon kind={data.kind} />
        <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          {messages.kinds[data.kind]}
        </span>
        <span className="ml-auto flex items-center gap-1">
          {runStatus ? (
            <span className={RUN_ICON_COLOR[runStatus]}>
              <WorkflowRunStatusIcon status={runStatus} />
            </span>
          ) : null}
          {!isStart ? (
            <span className="rounded bg-muted px-1.5 font-mono text-[10px] tabular-nums text-muted-foreground">
              {data.index + 1}
            </span>
          ) : null}
        </span>
      </div>

      <p className="mt-1.5 line-clamp-2 break-words text-[13px] font-medium leading-snug text-foreground">
        {data.kind === "start" ? messages.canvas.workflowInput : stepLabel(data.label)}
      </p>
      <NodeMetaLine data={data} />
      <NodeBadges data={data} />

      {data.branchesOff ? (
        <Handle
          type="source"
          id={SIDE_HANDLE}
          position={Position.Right}
          className="!h-2 !w-2 !border-0 !bg-muted-foreground/40"
        />
      ) : null}

      {/* An end leads nowhere: no handle to leave it by. */}
      {data.kind !== "end" ? (
        <Handle
          type="source"
          id={MAIN_HANDLE}
          position={Position.Bottom}
          className="!h-2 !w-2 !border-0 !bg-muted-foreground/40"
        />
      ) : null}
    </div>
  )
}

function NodeMetaLine({ data }: { data: WorkflowNodeData }) {
  const messages = useWorkflowMessages().canvas
  const line = "mt-0.5 truncate text-[11px] tabular-nums text-muted-foreground"

  switch (data.kind) {
    case "start":
      return <p className={line}>{messages.inputFields(data.inputCount)}</p>
    case "action":
      return data.global ? null : <p className={line}>{messages.targets(data.scopeLabel)}</p>
    case "sleep":
      return (
        <p className={line}>
          {data.durationMs === undefined
            ? messages.sleepsUntil
            : messages.sleepsFor(formatSpan(data.durationMs))}
        </p>
      )
    case "end":
      return <p className={line}>{messages.endsRun}</p>
    case "workflow":
      return <ChildWorkflowLine workflowId={data.workflowId} label={messages.runsWorkflow} />
    case "forEach":
      return (
        <ChildWorkflowLine
          workflowId={data.workflowId}
          label={() => messages.forEach(data.concurrency)}
        />
      )
    default:
      return null
  }
}

/**
 * What a node that runs a workflow runs, linked to that workflow's own canvas. The link is its
 * own target: following it doesn't select the node.
 */
function ChildWorkflowLine({
  workflowId,
  label,
}: {
  workflowId: string
  label: (name: string) => string
}) {
  const messages = useWorkflowMessages().canvas
  const name = workflowLabel(workflowId)

  return (
    <p className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
      <span className="truncate">{label(name)}</span>
      <Link
        to={workflowHref(workflowId)}
        onClick={(event) => event.stopPropagation()}
        className="nodrag nopan -my-0.5 inline-flex shrink-0 items-center rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        aria-label={messages.openWorkflow(name)}
        title={messages.openWorkflow(name)}
      >
        <ArrowUpRight className="h-3 w-3" />
      </Link>
    </p>
  )
}

/** A step's policy at a glance: its attempts and its time limit; a `.forEach()`'s tolerance. */
function NodeBadges({ data }: { data: WorkflowNodeData }) {
  const messages = useWorkflowMessages().canvas
  const badges: { icon: typeof RotateCcw; label: string }[] = []

  // The default policy goes without saying: only a step that chose its own shows it.
  if (data.attempts !== undefined && data.attempts !== STEP_DEFAULT_ATTEMPTS) {
    badges.push({ icon: RotateCcw, label: messages.attempts(data.attempts) })
  }
  if (data.timeoutMs !== undefined) {
    badges.push({ icon: Timer, label: messages.timeLimit(formatSpan(data.timeoutMs)) })
  }
  if (data.kind === "forEach" && data.allowFailures) {
    badges.push({ icon: Info, label: messages.allowFailures })
  }
  if (badges.length === 0) return null

  return (
    <div className="mt-1.5 flex flex-wrap gap-1">
      {badges.map(({ icon: Icon, label }) => (
        <span
          key={label}
          className="inline-flex items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
        >
          <Icon aria-hidden className="h-2.5 w-2.5" />
          {label}
        </span>
      ))}
    </div>
  )
}

const nodeTypes = { wf: WorkflowFlowCard } as unknown as NodeTypes

/** The attempts a step gets without a policy of its own (`STEP_RETRY_DEFAULTS`). */
const STEP_DEFAULT_ATTEMPTS = 3

/** The nodes a long workflow first fits in view, its start included; fewer on a phone. */
const FIT_NODES = 8
const FIT_NODES_NARROW = 5

function isNarrow(): boolean {
  return typeof window !== "undefined" && window.innerWidth < 768
}

/** Below half size a card's title stops reading; the overview shows the whole flow instead. */
const MIN_ZOOM = 0.5
/** Room between the canvas's edges, its header's bottom included, and the nodes a fit shows. */
const FIT_GAP_TOP = 32
const FIT_GAP_BOTTOM = 48

/**
 * How a fit shows the flow's first nodes: below the cards floating over the canvas's top edge, at
 * their height as laid out, which grows when their facts wrap.
 *
 * It takes no more rows than show at the smallest zoom. React Flow centres what it cannot fit, and
 * a tall flow's start would slide under the cards.
 */
function fitOptions({
  nodes,
  header,
  height,
  panelOpen,
}: {
  nodes: readonly WorkflowFlowNode[]
  header: HTMLElement | null
  height: number
  panelOpen: boolean
}): FitViewOptions {
  const top = (header ? header.offsetTop + header.offsetHeight : 0) + FIT_GAP_TOP
  const reach = (height - top - FIT_GAP_BOTTOM) / MIN_ZOOM
  const first = nodes[0]?.position.y ?? 0
  const shown =
    height > 0
      ? nodes.filter((node, index) => index === 0 || node.position.y - first + NODE_GAP_Y <= reach)
      : nodes

  return {
    padding: { top: `${top}px`, bottom: `${FIT_GAP_BOTTOM}px`, x: panelOpen ? "32px" : "48px" },
    maxZoom: 1.1,
    nodes: shown.map((node) => ({ id: node.id })),
  }
}

export function WorkflowCanvas({
  workflow,
  selectedNodeId,
  runStatusByFlowId,
  onSelect,
  panelOpen,
  header,
}: {
  workflow: WorkflowDetail
  selectedNodeId: string | null
  runStatusByFlowId: Map<string, WorkflowNodeStatus> | null
  onSelect: (id: string | null) => void
  panelOpen: boolean
  /** The cards floating over the canvas's top edge. */
  header: RefObject<HTMLElement | null>
}) {
  const messages = useWorkflowMessages()
  const colorMode = useCanvasColorMode()
  const built = useMemo(() => buildWorkflowGraph(workflow, messages), [workflow, messages])
  const [nodes, setNodes, onNodesChange] = useNodesState<WorkflowFlowNode>(built.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState<XYEdge>(built.edges)
  const { fitView } = useReactFlow()
  const store = useStoreApi()
  const height = useStore((state) => state.height)

  // Edges only depend on the graph shape.
  useEffect(() => {
    setEdges(built.edges)
  }, [built, setEdges])

  // Rebuild nodes from the graph while preserving dragged positions, and apply
  // selection + run-status decorations.
  useEffect(() => {
    setNodes((current) => {
      const positionById = new Map(current.map((node) => [node.id, node.position]))
      return built.nodes.map((node) => ({
        ...node,
        position: positionById.get(node.id) ?? node.position,
        selected: node.id === selectedNodeId,
        data: {
          ...node.data,
          runStatus: runStatusByFlowId?.get(node.id),
          runActive: runStatusByFlowId != null,
        },
      }))
    })
  }, [built, selectedNodeId, runStatusByFlowId, setNodes])

  // Re-fit when the detail panel opens/closes so nodes stay in view. A long workflow opens on its
  // first steps at a size that reads; the rest is a scroll away.
  //
  // Keyed on the graph's shape, not on the workflow: each run that starts or ends brings a new
  // workflow, its latest run, and re-fitting then would pull the view from under someone panning.
  const shape = [...built.nodes, ...built.edges].map((item) => item.id).join("\n")
  const fitted = useMemo(
    () => built.nodes.slice(0, isNarrow() ? FIT_NODES_NARROW : FIT_NODES),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the shape stands for the graph.
    [shape]
  )
  useEffect(() => {
    const timer = setTimeout(() => {
      const { height } = store.getState()
      void fitView({
        duration: 320,
        ...fitOptions({ nodes: fitted, header: header.current, height, panelOpen }),
      })
    }, 320)
    return () => clearTimeout(timer)
  }, [panelOpen, fitView, fitted, store, header])

  // The first fit, and the controls' own, show the same view.
  const viewOptions = fitOptions({ nodes: fitted, header: header.current, height, panelOpen })

  return (
    <ReactFlow
      className="sixb-canvas"
      colorMode={colorMode}
      aria-label={messages.canvas.canvasLabel(workflowLabel(workflow.id))}
      nodes={nodes}
      edges={edges}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      onNodeClick={(_event, node) => onSelect(node.id)}
      onPaneClick={() => onSelect(null)}
      nodeTypes={nodeTypes}
      fitView
      fitViewOptions={viewOptions}
      minZoom={MIN_ZOOM}
      maxZoom={1.6}
      proOptions={{ hideAttribution: true }}
      panOnScroll
      zoomOnPinch
      nodesConnectable={false}
      // Edges say nothing a node's label doesn't, so the keyboard goes from step to step.
      edgesFocusable={false}
      defaultEdgeOptions={{
        type: "smoothstep",
        style: { stroke: "rgb(148 163 184 / 0.55)", strokeWidth: 1.25 },
      }}
    >
      <Background variant={BackgroundVariant.Dots} gap={18} size={1} className="opacity-50" />
      <Controls
        className="!rounded-xl !border !border-border !bg-card !shadow-sm"
        showInteractive={false}
        fitViewOptions={viewOptions}
      />
      {built.nodes.length > FIT_NODES ? (
        <MiniMap
          pannable
          zoomable
          ariaLabel={messages.canvas.overview}
          className="!rounded-xl !border !border-border !bg-card max-md:!hidden"
          nodeColor="var(--muted-foreground)"
          maskColor="color-mix(in oklch, var(--background) 70%, transparent)"
        />
      ) : null}
    </ReactFlow>
  )
}

// --------------------------------------------------------------------------
// Side panel — shell + router
// --------------------------------------------------------------------------

function WorkflowSidePanel({
  open,
  wide,
  children,
}: {
  open: boolean
  wide: boolean
  children: ReactNode
}) {
  const width = wide ? "w-[36rem]" : "w-[22rem]"
  return (
    // On a phone it covers the canvas, header included, rather than squeeze it to a sliver.
    <aside
      className={cn(
        "h-full shrink-0 overflow-hidden border-l border-border bg-card transition-[width] duration-300 ease-out",
        open
          ? cn(width, "max-md:absolute max-md:inset-0 max-md:z-20 max-md:w-full max-md:border-l-0")
          : "w-0",
        "max-w-[calc(100vw-1rem)] max-md:max-w-none"
      )}
      aria-hidden={!open}
    >
      <div
        className={cn(
          "flex h-full max-w-[calc(100vw-1rem)] flex-col max-md:w-full max-md:max-w-none",
          width
        )}
      >
        {children}
      </div>
    </aside>
  )
}

type RunResult = GetWorkflowRunResponse

function renderPanel(props: {
  workflow: WorkflowDetail
  valueTypes: ValueTypeSchemas
  activeRunId: string | null
  runQuery: { isLoading: boolean; isError: boolean; data: RunResult | undefined }
  runNodesByFlowId: Map<string, WorkflowRunNode>
  selectedNodeId: string | null
  runsListOpen: boolean
  onSelectRun: (runId: string) => void
  onBackToRuns: () => void
  onClose: () => void
  onCloseNode: () => void
  onCloseRunsList: () => void
}): ReactNode {
  const {
    workflow,
    valueTypes,
    activeRunId,
    runNodesByFlowId,
    selectedNodeId,
    runsListOpen,
    onSelectRun,
    onBackToRuns,
    onClose,
    onCloseNode,
    onCloseRunsList,
  } = props
  const runData = props.runQuery.data

  if (activeRunId) {
    if (props.runQuery.isLoading || !runData) {
      return (
        <RunLoadingPanel
          runId={activeRunId}
          failed={props.runQuery.isError}
          onBack={onBackToRuns}
          onClose={onClose}
        />
      )
    }

    if (selectedNodeId === "start") {
      return (
        <RunStartPanel
          run={runData.run}
          inputSchema={valueSchema(fieldRecordSchema(workflow.input), valueTypes)}
          onBack={onCloseNode}
          onClose={onClose}
        />
      )
    }

    if (selectedNodeId) {
      const index = workflow.nodes.findIndex((node) => `node:${node.id}` === selectedNodeId)
      const definitionNode = index === -1 ? undefined : workflow.nodes[index]
      return (
        <RunNodePanel
          runNode={runNodesByFlowId.get(selectedNodeId)}
          definitionNode={definitionNode}
          policy={index === -1 ? undefined : workflow.flow.nodes[index]}
          valueTypes={valueTypes}
          index={index}
          onBack={onCloseNode}
          onClose={onClose}
        />
      )
    }

    return (
      <RunSummaryPanel
        detail={runData}
        totalSteps={workflow.nodes.length}
        onBack={onBackToRuns}
        onClose={onClose}
      />
    )
  }

  if (selectedNodeId) {
    const selection = resolveSelection(workflow, selectedNodeId)
    if (selection) {
      return <DefinitionNodePanel selection={selection} onClose={onCloseNode} />
    }
  }

  if (runsListOpen) {
    return <RunsListPanel workflow={workflow} onSelectRun={onSelectRun} onClose={onCloseRunsList} />
  }

  return null
}

const PANEL_ICON = "h-3.5 w-3.5 text-muted-foreground"

function RunLoadingPanel({
  runId,
  failed,
  onBack,
  onClose,
}: {
  runId: string
  failed: boolean
  onBack: () => void
  onClose: () => void
}) {
  const messages = useWorkflowMessages().canvas.runPanel
  return (
    <>
      <PanelHeader
        icon={<History className={PANEL_ICON} />}
        eyebrow={messages.eyebrow}
        title={<SkeletonText className="w-32" />}
        copyValue={runId}
        onBack={onBack}
        onClose={onClose}
      />
      <div className="flex flex-1 items-center justify-center">
        {failed ? (
          <p className="px-6 text-center text-sm text-muted-foreground">{messages.loadFailed}</p>
        ) : (
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        )}
      </div>
    </>
  )
}

function PanelHeader({
  icon,
  eyebrow,
  badge,
  title,
  description,
  copyValue,
  onBack,
  onClose,
}: {
  icon: ReactNode
  eyebrow: string
  badge?: ReactNode
  title: ReactNode
  description?: string
  /** An id the title stands for, copied by the button beside it. */
  copyValue?: string
  onBack?: () => void
  onClose: () => void
}) {
  const labels = useWorkflowMessages().panel
  return (
    <div className="flex items-start gap-2 border-b border-border px-3 py-3.5">
      {onBack ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onBack}
          aria-label={labels.back}
          className="mt-0.5 shrink-0"
        >
          <ChevronLeft />
        </Button>
      ) : null}
      <div className="min-w-0 flex-1 px-1">
        <div className="flex flex-wrap items-center gap-2">
          {icon}
          <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            {eyebrow}
          </span>
          {badge}
        </div>
        <div className="mt-1 flex items-center gap-1">
          <h2
            className="min-w-0 truncate text-sm font-medium text-foreground"
            title={copyValue ?? undefined}
          >
            {title}
          </h2>
          {copyValue ? <CopyButton value={copyValue} compact /> : null}
        </div>
        {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        onClick={onClose}
        aria-label={labels.close}
        className="-mr-1 shrink-0"
      >
        <X />
      </Button>
    </div>
  )
}

function PanelScroll({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 [scrollbar-width:thin]">
      {children}
    </div>
  )
}

// --------------------------------------------------------------------------
// Definition node detail
// --------------------------------------------------------------------------

type Selection =
  | { kind: "start"; workflow: WorkflowDetail }
  | { kind: "node"; node: WorkflowNode; policy: FlowPolicy | undefined; index: number }

type FlowPolicy = WorkflowDetail["flow"]["nodes"][number]

function resolveSelection(
  workflow: WorkflowDetail,
  selectedNodeId: string | null
): Selection | null {
  if (!selectedNodeId) return null
  if (selectedNodeId === "start") return { kind: "start", workflow }
  const index = workflow.nodes.findIndex((node) => `node:${node.id}` === selectedNodeId)
  if (index === -1) return null
  return { kind: "node", node: workflow.nodes[index], policy: workflow.flow.nodes[index], index }
}

function DefinitionNodePanel({
  selection,
  onClose,
}: {
  selection: Selection
  onClose: () => void
}) {
  const messages = useWorkflowMessages()
  const header =
    selection.kind === "start"
      ? {
          title: messages.canvas.workflowInput,
          kind: "start" as const,
          description: messages.canvas.descriptions.start,
        }
      : nodeHeader(selection.node, messages)

  return (
    <>
      <PanelHeader
        icon={<NodeKindIcon kind={header.kind} />}
        eyebrow={messages.kinds[header.kind]}
        badge={
          selection.kind === "node" ? (
            <Badge
              variant="secondary"
              className="rounded px-1.5 py-0 font-mono text-[10px] tabular-nums"
            >
              #{selection.index + 1}
            </Badge>
          ) : null
        }
        title={header.title}
        description={header.description}
        onClose={onClose}
      />
      <PanelScroll>
        {selection.kind === "start" ? (
          <StartPanelSections workflow={selection.workflow} />
        ) : (
          <NodePanelSections node={selection.node} policy={selection.policy} />
        )}
      </PanelScroll>
    </>
  )
}

function nodeHeader(
  node: WorkflowNode,
  messages: WorkflowMessages
): {
  title: string
  kind: WorkflowNodeData["kind"]
  description?: string
} {
  const descriptions = messages.canvas.descriptions
  const title = stepLabel(node.key)

  switch (node.type) {
    case "action":
      return {
        title,
        kind: "action",
        description:
          node.objectTypeId === undefined
            ? descriptions.actionGlobal
            : descriptions.actionOn(node.objectTypeId),
      }
    case "forEach":
      return { title, kind: "forEach", description: descriptions.forEach(node.concurrency) }
    default:
      return { title, kind: node.type, description: descriptions[node.type] }
  }
}

function StartPanelSections({ workflow }: { workflow: WorkflowDetail }) {
  const messages = useWorkflowMessages()
  const sections = messages.canvas.sections
  const concurrency = workflow.flow.concurrency

  return (
    <>
      <PanelBlock
        label={sections.inputFields}
        count={fieldCount(workflow.input)}
        icon={<ArrowDownToLine className={SECTION_ICON} />}
      >
        <SchemaShape fields={workflow.input} emptyLabel={sections.noInput} />
      </PanelBlock>
      <PanelBlock label={sections.howRunsStart} icon={<Zap className={SECTION_ICON} />}>
        {workflow.triggers.length === 0 ? (
          <div className="space-y-1">
            <p className="text-sm text-foreground">{sections.manual}</p>
            <p className="text-xs text-muted-foreground">{sections.manualDescription}</p>
          </div>
        ) : (
          <ul className="divide-y divide-border/40">
            {workflow.triggers.map((trigger, index) => (
              <TriggerRow key={`${trigger.type}:${index}`} trigger={trigger} />
            ))}
          </ul>
        )}
      </PanelBlock>
      {concurrency ? (
        <PanelBlock label={messages.canvas.runs} icon={<Users className={SECTION_ICON} />}>
          <p className="text-sm text-foreground">
            {messages.concurrency.limit(concurrency.limit, concurrency.keyed)}
          </p>
          {concurrency.join ? (
            <p className="mt-1 text-xs text-muted-foreground">{messages.concurrency.join}</p>
          ) : null}
        </PanelBlock>
      ) : null}
    </>
  )
}

function NodePanelSections({
  node,
  policy,
}: {
  node: WorkflowNode
  policy: FlowPolicy | undefined
}) {
  const messages = useWorkflowMessages().canvas
  const conditionMessages = useWorkflowMessages().condition

  return (
    <>
      {node.condition ? (
        <PanelBlock
          label={node.type === "end" ? messages.endsWhen : messages.runsWhen}
          icon={<GitBranch className={SECTION_ICON} />}
        >
          <p className="text-sm text-foreground">
            {conditionLabel(node.condition, conditionMessages)}
          </p>
          {node.type === "end" ? null : (
            <p className="mt-1 text-xs text-muted-foreground">{messages.otherwiseSkipped}</p>
          )}
        </PanelBlock>
      ) : null}
      {policy?.attempts !== undefined ? (
        <PanelBlock label={messages.sections.policy} icon={<RotateCcw className={SECTION_ICON} />}>
          <p className="text-sm text-foreground">{messages.sections.retries(policy.attempts)}</p>
          {policy.timeoutMs === undefined ? null : (
            <p className="mt-1 text-xs text-muted-foreground">
              {messages.sections.limitPerAttempt(formatSpan(policy.timeoutMs))}
            </p>
          )}
        </PanelBlock>
      ) : null}
      <NodeKindSections node={node} />
    </>
  )
}

function NodeKindSections({ node }: { node: WorkflowNode }) {
  const messages = useWorkflowMessages().canvas
  const sections = messages.sections

  if (node.type === "end") return null
  if (node.type === "action") {
    return (
      <>
        {node.objectTypeId ? (
          <PanelBlock label={sections.scope} icon={<Crosshair className={SECTION_ICON} />}>
            <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1 text-xs font-medium text-foreground">
              <Box className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              {node.objectTypeId}
            </span>
          </PanelBlock>
        ) : null}
        <PanelBlock
          label={sections.params}
          count={fieldCount(node.params)}
          icon={<SlidersHorizontal className={SECTION_ICON} />}
        >
          <SchemaShape fields={node.params} emptyLabel={sections.noParams} />
        </PanelBlock>
      </>
    )
  }
  if (node.type === "workflow" || node.type === "forEach") {
    return (
      <PanelBlock label={sections.runs} icon={<GitBranch className={SECTION_ICON} />}>
        <Link
          className="inline-flex items-center gap-1 text-sm text-foreground underline-offset-4 hover:underline"
          to={workflowHref(node.workflowId)}
        >
          {workflowLabel(node.workflowId)}
          <ArrowUpRight aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
        </Link>
      </PanelBlock>
    )
  }
  if (node.type === "sleep") {
    return (
      <PanelBlock label={sections.wakes} icon={<Hourglass className={SECTION_ICON} />}>
        <p className="text-sm text-foreground">
          {node.durationMs === undefined
            ? sections.wakesAt
            : sections.wakesAfter(formatSpan(node.durationMs))}
        </p>
      </PanelBlock>
    )
  }

  // A step and an AI task both read an input and write an output.
  return (
    <>
      <PanelBlock
        label={sections.input}
        count={fieldCount(node.input)}
        icon={<ArrowDownToLine className={SECTION_ICON} />}
      >
        <SchemaShape fields={node.input} emptyLabel={sections.noInputFields} />
      </PanelBlock>
      <PanelBlock
        label={node.type === "agent" ? sections.structuredOutput : sections.output}
        count={fieldCount(node.output)}
        icon={<ArrowUpFromLine className={SECTION_ICON} />}
      >
        <SchemaShape fields={node.output} emptyLabel={sections.noOutputFields} />
      </PanelBlock>
    </>
  )
}

const SECTION_ICON = "h-3.5 w-3.5 text-muted-foreground"

function PanelBlock({
  label,
  count,
  icon,
  children,
}: {
  label: string
  count?: number
  icon?: ReactNode
  children: ReactNode
}) {
  const messages = useWorkflowMessages().canvas.sections
  return (
    <div className="overflow-hidden rounded-lg border border-border/60 bg-background/30">
      <div className="flex items-center justify-between gap-3 border-b border-border/60 bg-muted/20 px-3 py-2">
        <div className="flex items-center gap-1.5">
          {icon}
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            {label}
          </p>
        </div>
        {typeof count === "number" ? (
          <span className="text-xs tabular-nums text-muted-foreground">
            {messages.fields(count)}
          </span>
        ) : null}
      </div>
      <div className="px-3 py-2.5">{children}</div>
    </div>
  )
}

function TriggerRow({ trigger }: { trigger: WorkflowTrigger }) {
  const messages = useWorkflowMessages().canvas.sections
  const isSchedule = trigger.type === "schedule"
  return (
    <li className="flex items-center gap-3 py-2 first:pt-0 last:pb-0">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted/60 text-muted-foreground">
        {isSchedule ? (
          <CalendarClock className="h-3.5 w-3.5" />
        ) : (
          <Webhook className="h-3.5 w-3.5" />
        )}
      </span>
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">
          {isSchedule ? messages.schedule : trigger.type}
        </p>
        {isSchedule ? (
          <p className="truncate font-mono text-xs text-muted-foreground">{trigger.scheduleId}</p>
        ) : null}
      </div>
    </li>
  )
}

// --------------------------------------------------------------------------
// Runs list panel
// --------------------------------------------------------------------------

function RunsListPanel({
  workflow,
  onSelectRun,
  onClose,
}: {
  workflow: WorkflowDetail
  onSelectRun: (runId: string) => void
  onClose: () => void
}) {
  const messages = useWorkflowMessages().canvas.runsPanel
  const runTime = useRunTime()
  const runsQuery = useQuery(
    listWorkflowRunsOptions({
      // Top-level runs: the ones it starts as a child show on their parent's page.
      query: { workflowId: workflow.id, limit: "50", order: "desc" },
    })
  )
  const runs = runsQuery.data?.runs ?? []

  return (
    <>
      <PanelHeader
        icon={<History className={PANEL_ICON} />}
        eyebrow={messages.eyebrow}
        badge={
          runs.length > 0 ? (
            <Badge variant="secondary" className="rounded px-1.5 py-0 text-[10px] tabular-nums">
              {runs.length}
            </Badge>
          ) : null
        }
        title={messages.title}
        description={messages.description}
        onClose={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]">
        {runsQuery.isLoading ? (
          <ul aria-hidden className="divide-y divide-border/40">
            {Array.from({ length: 6 }, (_, index) => (
              <li key={index} className="flex items-start justify-between gap-2 px-4 py-3">
                <div className="min-w-0">
                  <p className="text-[11px]">
                    <SkeletonText className="h-2 w-40" />
                  </p>
                  <p className="mt-0.5 text-[11px]">
                    <SkeletonText className="h-2 w-28 bg-muted/70" />
                  </p>
                </div>
                <PillSkeleton />
              </li>
            ))}
          </ul>
        ) : isUnrecorded(runsQuery.error) ? (
          <UnrecordedHistory what={messages.title} />
        ) : runsQuery.isError ? (
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">
            {messages.loadFailed}
          </p>
        ) : runs.length === 0 ? (
          <div className="flex flex-col items-center px-6 py-10 text-center">
            <History aria-hidden className="h-5 w-5 text-muted-foreground" />
            <p className="mt-3 text-sm font-medium text-foreground">{messages.emptyTitle}</p>
            <p className="mt-1 max-w-[32ch] text-xs leading-5 text-muted-foreground">
              {workflow.triggers.length > 0 ? messages.emptySchedule : messages.emptyManual}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-border/40">
            {runs.map((run) => (
              <li key={run.id}>
                <button
                  type="button"
                  onClick={() => onSelectRun(run.id)}
                  className="flex w-full items-start justify-between gap-2 px-4 py-3 text-left transition-colors outline-none hover:bg-muted/40 focus-visible:bg-muted/60"
                >
                  <div className="min-w-0">
                    {/* Named by what it is about, else by when it moved; the id is on its page. */}
                    <p className="truncate text-[13px] text-foreground">
                      {run.subject?.primaryId ?? sentenceStart(runTime(run))}
                    </p>
                    <p className="mt-0.5 text-[11px] text-muted-foreground first-letter:uppercase">
                      {[run.subject ? runTime(run) : null, formatRunDuration(run)]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    {run.error && run.status === "failed" ? (
                      // What the step's code said, when it said something: the public message
                      // alone ("node execution failed") tells a row apart from none.
                      <p className="mt-1 truncate text-[0.75rem] text-red-600 dark:text-red-400">
                        {failureReason(run.error) ?? run.error.message}
                      </p>
                    ) : null}
                  </div>
                  <RunStatusPill status={run.status} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}

// --------------------------------------------------------------------------
// Run summary + run node detail
// --------------------------------------------------------------------------

function RunSummaryPanel({
  detail,
  totalSteps,
  onBack,
  onClose,
}: {
  detail: RunResult
  totalSteps: number
  onBack: () => void
  onClose: () => void
}) {
  const messages = useWorkflowMessages().canvas.runPanel
  const format = useFormat()
  const runTime = useRunTime()
  const now = useRunNowSentence(detail)
  const { run, nodes } = detail
  // Relative, so it fits its tile; the run's page has the full times.
  const date = (value: string | undefined) =>
    value ? format.relative(value) : messages.notRecorded

  return (
    <>
      <PanelHeader
        icon={<History className={PANEL_ICON} />}
        eyebrow={messages.eyebrow}
        badge={<RunStatusPill status={run.status} />}
        title={run.subject?.primaryId ?? sentenceStart(runTime(run))}
        copyValue={run.id}
        description={run.subject ? runTime(run) : undefined}
        onBack={onBack}
        onClose={onClose}
      />
      <PanelScroll>
        {now ? <p className="text-sm font-medium text-foreground">{now}</p> : null}

        <div className="flex flex-wrap gap-2">
          <WorkflowRunActions detail={detail} />
          <Button asChild variant="ghost" size="sm">
            <Link to={workflowRunHref(run.id)}>
              {messages.openRun}
              <ArrowUpRight />
            </Link>
          </Button>
        </div>

        {detail.flow?.changed ? (
          <p className="flex items-start gap-2 rounded-lg bg-muted/40 p-3 text-xs leading-5 text-muted-foreground">
            <Info aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {messages.changed}
          </p>
        ) : null}

        <div className="grid grid-cols-2 gap-2">
          <RunStat label={messages.duration} value={formatRunDuration(run)} />
          <RunStat
            label={messages.started}
            value={run.status === "queued" ? messages.notStarted : date(run.startedAt)}
          />
          <RunStat label={messages.finished} value={date(run.finishedAt)} />
          <RunStat label={messages.queued} value={date(run.queuedAt)} />
        </div>

        <RunProgress status={run.status} nodes={nodes} totalSteps={totalSteps} />

        {run.error && now ? (
          // The sentence above already says what failed: only the way to the details is left.
          <FailureSummary failure={run.error} detailsOnly />
        ) : run.error ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3">
            <FailureSummary failure={run.error} quiet />
          </div>
        ) : null}

        <p className="rounded-lg bg-muted/30 p-3 text-xs text-muted-foreground">
          {messages.selectStep}
        </p>
      </PanelScroll>
    </>
  )
}

function RunStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border/60 bg-background/30 px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </p>
      <p className="mt-0.5 truncate text-sm text-foreground">{value}</p>
    </div>
  )
}

function RunStartPanel({
  run,
  inputSchema,
  onBack,
  onClose,
}: {
  run: WorkflowRunDetail
  inputSchema: ValueSchema
  onBack: () => void
  onClose: () => void
}) {
  const messages = useWorkflowMessages()
  const fileLinks = workflowRunFileLinks(run.id, "input")

  return (
    <>
      <PanelHeader
        icon={<Play className={PANEL_ICON} />}
        eyebrow={messages.kinds.start}
        title={messages.canvas.runPanel.runInput}
        description={messages.canvas.runPanel.runInputDescription}
        onBack={onBack}
        onClose={onClose}
      />
      <PanelScroll>
        <PanelBlock
          label={messages.canvas.sections.input}
          icon={<ArrowDownToLine className={SECTION_ICON} />}
        >
          <ValueTree
            value={run.input}
            schema={inputSchema}
            emptyLabel={messages.canvas.runPanel.noInput}
            fileLinks={fileLinks}
          />
        </PanelBlock>
      </PanelScroll>
    </>
  )
}

function RunNodePanel({
  runNode,
  definitionNode,
  policy,
  valueTypes,
  index,
  onBack,
  onClose,
}: {
  runNode: WorkflowRunNode | undefined
  definitionNode: WorkflowNode | undefined
  policy: FlowPolicy | undefined
  valueTypes: ValueTypeSchemas
  index: number
  onBack: () => void
  onClose: () => void
}) {
  const messages = useWorkflowMessages()
  const format = useFormat()
  const kind: WorkflowNodeData["kind"] = definitionNode ? definitionNode.type : "step"
  // A node missing from the current definition has nothing declaring its IO,
  // so its recorded values render as open values.
  const io = definitionNode ? workflowNodeIoSchemas(definitionNode) : null
  const inputSchema = io?.input ? valueSchema(io.input, valueTypes) : undefined
  const outputSchema = io?.output ? valueSchema(io.output, valueTypes) : undefined
  const title = stepLabel(runNode?.nodeKey ?? definitionNode?.key ?? kind)
  const fileLinkForRoot = (root: "input" | "output") =>
    runNode ? workflowStepFileLinks(runNode.workflowRunId, runNode.nodeKey, root) : () => null
  const agentExecutionQuery = useQuery({
    ...getWorkflowAgentNodeExecutionOptions({
      path: {
        runId: runNode?.workflowRunId ?? "",
        nodeKey: runNode?.nodeKey ?? "",
      },
    }),
    // A skipped agent node never ran: it has no execution to read.
    enabled: runNode?.nodeType === "agent" && runNode.status !== "skipped",
  })

  return (
    <>
      <PanelHeader
        icon={<NodeKindIcon kind={kind} />}
        eyebrow={messages.kinds[kind]}
        badge={
          <span className="flex items-center gap-1.5">
            {index >= 0 ? (
              <Badge
                variant="secondary"
                className="rounded px-1.5 py-0 font-mono text-[10px] tabular-nums"
              >
                #{index + 1}
              </Badge>
            ) : null}
            {runNode ? <RunStatusPill status={runNode.status} /> : null}
          </span>
        }
        title={title}
        onBack={onBack}
        onClose={onClose}
      />
      <PanelScroll>
        {runNode ? (
          <>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>{messages.canvas.runPanel.startedAgo(format.relative(runNode.startedAt))}</span>
              <span>{formatNodeDuration(runNode)}</span>
              {runNode.finishedAt ? (
                <span>
                  {messages.canvas.runPanel.finishedAgo(format.relative(runNode.finishedAt))}
                </span>
              ) : null}
              {runNode.attempt > 1 ? (
                <span>
                  {policy?.attempts && policy.attempts > 1
                    ? messages.run.attemptOf(
                        runNode.attempt - (runNode.restartAttempt ?? 1) + 1,
                        policy.attempts
                      )
                    : messages.run.attemptOf(runNode.attempt, runNode.attempt)}
                </span>
              ) : null}
            </div>

            {runNode.nodeType === "agent" && runNode.status !== "skipped" ? (
              <AgentExecutionPanel
                summary={runNode.agentExecution}
                execution={agentExecutionQuery.data}
                nodeInput={runNode.input}
                nodeOutput={runNode.output}
                inputSchema={inputSchema}
                outputSchema={outputSchema}
                nodeError={runNode.error}
                inputFileLinks={fileLinkForRoot("input")}
                outputFileLinks={fileLinkForRoot("output")}
                loading={agentExecutionQuery.isLoading}
                failed={agentExecutionQuery.isError}
              />
            ) : null}

            {runNode.nodeType === "agent" ? null : (
              <WorkflowNodeExecutionPanel
                node={runNode}
                inputSchema={inputSchema}
                outputSchema={outputSchema}
                inputFileLinks={fileLinkForRoot("input")}
                outputFileLinks={fileLinkForRoot("output")}
              />
            )}
          </>
        ) : (
          <>
            <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
              <p className="text-sm text-foreground">{messages.canvas.runPanel.notRun}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {messages.canvas.runPanel.notRunDescription}
              </p>
            </div>
            {definitionNode ? <NodePanelSections node={definitionNode} policy={policy} /> : null}
          </>
        )}
      </PanelScroll>
    </>
  )
}
