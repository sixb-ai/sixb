import type { GetWorkflowResponse, GetWorkflowRunResponse } from "@sixb/client"
import {
  getWorkflowAgentNodeExecutionOptions,
  getWorkflowOptions,
  getWorkflowRunOptions,
} from "@sixb/client/hooks"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import {
  ArrowUpRight,
  Ban,
  Bot,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Flag,
  Hourglass,
  Info,
  type LucideIcon,
  Repeat,
  RotateCcw,
  UserCheck,
  Workflow,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { Link, useParams } from "react-router-dom"
import { AgentExecutionTrace } from "../../agent/agent-execution-trace"
import { useAppMessages } from "../../locale"
import { workflowCanvasHref, workflowHref, workflowRunHref } from "../routes"
import { DetailFallback, SectionPage } from "../section-page"
import {
  CopyButton,
  FailureSummary,
  formatDuration,
  IconTile,
  MetaDot,
  PageSection,
  Panel,
  PanelEmpty,
  RunStatusPill,
  SkeletonText,
  Stats,
  useFormat,
  useNumbers,
} from "../section-ui"
import {
  fieldRecordSchema,
  useValueTypes,
  ValuePanel,
  type ValueTypeSchemas,
  valueSchema,
  workflowRunFileLinks,
  workflowStepFileLinks,
} from "../values"
import { useWorkflowRunLiveUpdates } from "./live-updates"
import { RunLogs } from "./logs"
import { useConsoleMessages } from "./messages"
import { WorkflowInterventionPanel } from "./ontology/workflows/intervention-panel"
import {
  failureReason,
  isModelFailure,
  nodeKind,
  runTitle,
  skippedBecause,
  stepLabel,
  workflowLabel,
} from "./ontology/workflows/labels"
import { useWorkflowMessages } from "./ontology/workflows/messages"
import { NodeKindIcon } from "./ontology/workflows/node-kinds"
import {
  useRunNowSentence,
  useStepName,
  useTick,
  useWaitingChild,
  WorkflowRunActions,
} from "./ontology/workflows/run-actions"
import {
  conditionLabel,
  isActiveRunStatus,
  workflowNodeIoSchemas,
  workflowSchemas,
} from "./ontology/workflows/utils"
import { PillSkeleton, StatsSkeleton } from "./skeletons"
import { ChildRunCounts, ChildRuns, childrenEnded, childrenExpected } from "./workflow-run-children"

type RunDetail = GetWorkflowRunResponse
type Run = RunDetail["run"]
type RunNode = RunDetail["nodes"][number]
type FlowNode = NonNullable<RunDetail["flow"]>["nodes"][number]
type WorkflowNode = GetWorkflowResponse["nodes"][number]

const noSchemas: readonly unknown[] = []

/**
 * One workflow run: where it stands in a sentence, what it was started with, and every step of the
 * version it ran, with what each read and wrote. Its actions sit in its header.
 */
export function ConsoleWorkflowRunPage() {
  const runId = useParams().runId ?? ""
  // A step left open belongs to this run; another run starts with every step closed.
  return <WorkflowRunDetail key={runId} runId={runId} />
}

function WorkflowRunDetail({ runId }: { readonly runId: string }) {
  const messages = useWorkflowMessages()
  const sectionMessages = useAppMessages().sections.console
  const format = useFormat()
  useWorkflowRunLiveUpdates(runId)

  const runQuery = useQuery({ ...getWorkflowRunOptions({ path: { runId } }), retry: false })
  const detail = runQuery.data
  const run = detail?.run

  // The definition declares the run's input and each step's IO. A workflow removed since keeps its
  // runs, whose values then draw as open values.
  const workflowQuery = useQuery({
    ...getWorkflowOptions({ path: { workflowId: run?.workflowId ?? "" } }),
    enabled: Boolean(run) && !detail?.flow?.removed,
    retry: false,
  })
  const workflow = workflowQuery.data
  const declared = useMemo(() => (workflow ? workflowSchemas(workflow) : noSchemas), [workflow])
  const valueTypes = useValueTypes(declared)

  // A child run's way back is its parent's page.
  const parentQuery = useQuery({
    ...getWorkflowRunOptions({ path: { runId: run?.parentRunId ?? "" } }),
    enabled: Boolean(run?.parentRunId),
    retry: false,
  })
  const parent = parentQuery.data?.run
  const now = useRunNowSentence(detail)
  const active = run?.status === "queued" || run?.status === "running" || run?.status === "waiting"
  useTick(active)

  const back = run?.parentRunId
    ? {
        href: workflowRunHref(run.parentRunId),
        label: parent ? runTitle(parent) : sectionMessages.pages.workflows,
      }
    : run && !detail?.flow?.removed
      ? { href: workflowCanvasHref(run.workflowId, run.id), label: workflowLabel(run.workflowId) }
      : { href: "/console/workflows", label: sectionMessages.pages.workflows }

  if (!detail || !run) {
    return (
      <DetailFallback
        section="console"
        page="workflows"
        back={back}
        name=""
        id={runId}
        icon={Workflow}
        error={runQuery.error}
        notFound={messages.run.notFound(runId)}
        denied={messages.run.denied}
        onRetry={() => void runQuery.refetch()}
        loading={{
          icon: <IconTile icon={Workflow} size="lg" />,
          meta: (
            <>
              <PillSkeleton />
              <SkeletonText className="h-2 w-28" />
            </>
          ),
          children: (
            <StatsSkeleton
              labels={[
                messages.run.stats.queued,
                messages.run.stats.started,
                messages.run.stats.took,
                messages.run.stats.finished,
              ]}
            />
          ),
        }}
      />
    )
  }

  const timeline = runTimeline(detail)
  const endedEarly =
    run.status === "succeeded" &&
    detail.nodes.some((node) => node.nodeType === "end" && node.status === "succeeded")
  const elapsed = formatDuration(run.startedAt, new Date().toISOString())

  return (
    <SectionPage
      section="console"
      page="workflows"
      back={back}
      icon={<IconTile icon={Workflow} size="lg" />}
      title={runTitle(run)}
      meta={
        <>
          <RunStatusPill status={run.status} />
          {run.parentRunId && parent ? (
            <Link
              to={workflowRunHref(run.parentRunId)}
              className="underline-offset-2 hover:text-foreground hover:underline"
            >
              {messages.run.startedBy(workflowLabel(parent.workflowId))}
            </Link>
          ) : null}
          <span className="inline-flex items-center" title={run.id}>
            <span className="sr-only">{run.id}</span>
            <CopyButton value={run.id} compact />
          </span>
        </>
      }
      actions={<WorkflowRunActions detail={detail} />}
    >
      <RunNow detail={detail} sentence={now} endedEarly={endedEarly} />

      {detail.flow?.removed ? (
        <Note>{messages.run.removed}</Note>
      ) : detail.flow?.changed ? (
        <Note>{messages.run.changed}</Note>
      ) : // A run records its version when a worker first takes it: one cancelled in the queue never
      // ran any, and has nothing to say about it.
      detail.flow && !detail.flow.recorded && detail.nodes.length > 0 ? (
        <Note>{messages.run.unrecorded}</Note>
      ) : null}

      <Stats
        items={[
          {
            label: messages.run.stats.queued,
            value: run.queuedAt ? (
              <span title={format.dateTime(run.queuedAt)}>{format.relative(run.queuedAt)}</span>
            ) : (
              "—"
            ),
          },
          {
            label: messages.run.stats.started,
            value:
              run.status === "queued" ? (
                messages.run.stats.notStarted
              ) : (
                <span title={format.dateTime(run.startedAt)}>{format.relative(run.startedAt)}</span>
              ),
          },
          {
            label: messages.run.stats.took,
            value:
              run.status === "running"
                ? messages.run.stats.runningFor(elapsed)
                : run.status === "waiting"
                  ? messages.run.stats.waitingFor(elapsed)
                  : run.status === "queued"
                    ? "—"
                    : formatDuration(run.startedAt, run.finishedAt),
          },
          {
            label: messages.run.stats.finished,
            value: run.finishedAt ? (
              <span title={format.dateTime(run.finishedAt)}>{format.relative(run.finishedAt)}</span>
            ) : (
              "—"
            ),
          },
        ]}
      />

      <ValuePanel
        title={messages.run.input}
        value={run.input}
        schema={workflow ? valueSchema(fieldRecordSchema(workflow.input), valueTypes) : undefined}
        fileLinks={workflowRunFileLinks(run.id, "input")}
        emptyLabel={messages.canvas.runPanel.noInput}
      />

      <StepsSection
        detail={detail}
        timeline={timeline}
        endedEarly={endedEarly}
        workflow={workflow}
        valueTypes={valueTypes}
      />

      <ValuePanel
        title={messages.run.result}
        value={run.output}
        fileLinks={workflowRunFileLinks(run.id, "output")}
        // A run still going may give one; an ended run that gave none never will.
        emptyLabel={
          isActiveRunStatus(run.status) ? messages.run.noResultYet : messages.run.noResult
        }
      />

      <RunLogs kind="workflow" runId={run.id} />
    </SectionPage>
  )
}

interface TimelineEntry {
  readonly index: number
  /** The node in the version the run ran, when it pairs with the node run by id, kind and key. */
  readonly flowNode?: FlowNode
  readonly node?: RunNode
}

/**
 * Every node of the version the run ran, each with its node run where one pairs with it by index,
 * id, kind and key; then the node runs no node of that flow covers, as they were recorded.
 */
function runTimeline(detail: RunDetail): readonly TimelineEntry[] {
  const paired = new Set<string>()
  const entries: TimelineEntry[] = (detail.flow?.nodes ?? []).map((flowNode, index) => {
    const node = detail.nodes.find(
      (candidate) =>
        candidate.nodeIndex === index &&
        candidate.nodeId === flowNode.id &&
        candidate.nodeType === flowNode.type &&
        candidate.nodeKey === flowNode.key
    )
    if (node) paired.add(node.id)
    return { index, flowNode, ...(node ? { node } : {}) }
  })

  const unpaired = detail.nodes
    .filter((node) => !paired.has(node.id))
    .map((node) => ({ index: node.nodeIndex, node }))

  return [...entries, ...unpaired].sort((left, right) => left.index - right.index)
}

function StepsSection({
  detail,
  timeline,
  endedEarly,
  workflow,
  valueTypes,
}: {
  readonly detail: RunDetail
  readonly timeline: readonly TimelineEntry[]
  readonly endedEarly: boolean
  readonly workflow: GetWorkflowResponse | undefined
  readonly valueTypes: ValueTypeSchemas
}) {
  const messages = useConsoleMessages().run
  const active = ["queued", "running", "waiting"].includes(detail.run.status)

  return (
    <PageSection title={messages.steps} description={messages.stepsDescription}>
      <Panel>
        {timeline.length === 0 ? (
          <PanelEmpty icon={Clock} title={messages.steps} description={messages.noSteps} />
        ) : (
          <ol aria-label={messages.steps} className="divide-y divide-border">
            {timeline.map(({ index, flowNode, node }) => (
              <li key={node?.id ?? `${index}:${flowNode?.id}`}>
                {node ? (
                  <StepRow
                    detail={detail}
                    node={node}
                    flowNode={flowNode}
                    definition={workflow?.nodes[index]}
                    valueTypes={valueTypes}
                  />
                ) : flowNode ? (
                  <UnreachedRow
                    flowNode={flowNode}
                    state={active ? "ahead" : endedEarly ? "ended" : "notReached"}
                  />
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </Panel>
    </PageSection>
  )
}

interface NowLook {
  readonly icon: LucideIcon
  readonly tone: string
}

const WAIT_LOOKS: Record<string, NowLook> = {
  retry: { icon: RotateCcw, tone: "text-amber-600 dark:text-amber-400" },
  sleep: { icon: Hourglass, tone: "text-violet-600 dark:text-violet-400" },
  intervention: { icon: UserCheck, tone: "text-violet-600 dark:text-violet-400" },
  agent: { icon: Bot, tone: "text-violet-600 dark:text-violet-400" },
  children: { icon: Repeat, tone: "text-violet-600 dark:text-violet-400" },
}

/** The icon and tone of where a run stands: the kind of what it waits on, while it waits. */
function nowLook(run: Run, endedEarly: boolean): NowLook {
  switch (run.status) {
    case "queued":
      return { icon: CircleDashed, tone: "text-sky-600 dark:text-sky-400" }
    case "running":
      return { icon: Clock, tone: "text-amber-600 dark:text-amber-400" }
    case "waiting":
      return (
        WAIT_LOOKS[run.wait?.reason ?? ""] ?? {
          icon: Clock,
          tone: "text-violet-600 dark:text-violet-400",
        }
      )
    case "succeeded":
      return endedEarly
        ? { icon: Flag, tone: "text-sky-600 dark:text-sky-400" }
        : { icon: CircleCheck, tone: "text-emerald-600 dark:text-emerald-400" }
    case "failed":
      return { icon: CircleX, tone: "text-red-600 dark:text-red-400" }
    case "cancelled":
      return { icon: Ban, tone: "text-muted-foreground" }
  }
}

/**
 * Where the run stands, first thing on the page: one sentence, and what it leads to: the review
 * it waits for, answered here; the runs it waits on; for a failure, the details and where a retry
 * restarts it, or why it can't.
 */
function RunNow({
  detail,
  sentence,
  endedEarly,
}: {
  readonly detail: RunDetail
  readonly sentence: string | null
  readonly endedEarly: boolean
}) {
  const messages = useWorkflowMessages().run
  const stepName = useStepName()
  const child = useWaitingChild(detail)
  const { run, nodes } = detail
  const { icon: Icon, tone } = nowLook(run, endedEarly)
  const failedNode = [...nodes].reverse().find((node) => node.status === "failed")
  const waitingOn = run.wait ? nodes.find((node) => node.id === run.wait?.nodeRunId) : undefined
  const failure = failedNode?.error ?? run.error
  const plan = run.retry
  const restartNode = plan?.retryable ? detail.flow?.nodes[plan.nodeIndex] : undefined
  const childReview =
    run.status === "waiting" && child?.status === "waiting" && child.wait?.reason === "intervention"

  return (
    <Panel>
      <div className="flex items-start gap-3 px-4 py-4 sm:px-5">
        <Icon aria-hidden className={cn("mt-0.5 size-5 shrink-0", tone)} />
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <p className="text-[0.9375rem] leading-6 font-medium" role="status" aria-live="polite">
            {sentence}
          </p>

          {run.status === "waiting" && run.wait?.reason === "intervention" && waitingOn ? (
            <WorkflowInterventionPanel node={waitingOn} />
          ) : null}

          {childReview && child ? (
            <Link
              to={workflowRunHref(child.id)}
              className="inline-flex w-fit items-center gap-1 text-[0.8125rem] font-medium underline-offset-2 hover:underline"
            >
              {messages.answerIt}
              <ArrowUpRight aria-hidden className="size-3.5" />
            </Link>
          ) : null}

          {run.status === "waiting" && waitingOn?.nodeType === "forEach" && waitingOn.children ? (
            <ChildRunCounts counts={waitingOn.children} />
          ) : null}

          {run.status === "failed" && failedNode?.children ? (
            <ChildRunCounts counts={failedNode.children} />
          ) : null}

          {/* The sentence above says what failed in plain words. A failed step's row has its details;
              a failure no step owns has them here. */}
          {run.status === "failed" && failure && !failedNode?.error ? (
            <FailureSummary failure={failure} detailsOnly />
          ) : null}

          {run.status === "failed" && plan ? (
            <p className="text-[0.8125rem] leading-5 text-muted-foreground">
              {plan.retryable
                ? restartNode
                  ? messages.retryRestarts(stepName(restartNode))
                  : messages.retryRestartsAfter
                : messages.refusals[plan.reason]}
            </p>
          ) : null}
        </div>
      </div>
    </Panel>
  )
}

function Note({ children }: { readonly children: string }) {
  return (
    <div className="-mt-4 flex items-start gap-2.5 rounded-xl border border-border bg-muted/40 px-4 py-3 text-[0.8125rem] leading-5 text-muted-foreground">
      <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
      <p>{children}</p>
    </div>
  )
}

/** A node of the version the run ran that it hasn't reached yet, never did, or skipped by ending. */
function UnreachedRow({
  flowNode,
  state,
}: {
  readonly flowNode: FlowNode
  readonly state: "ahead" | "ended" | "notReached"
}) {
  const messages = useWorkflowMessages()
  const kind = nodeKind(flowNode.type)

  return (
    <div className="flex items-center gap-3.5 px-4 py-3.5 text-muted-foreground">
      <span
        aria-hidden
        className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-dashed border-border"
      >
        <NodeKindIcon kind={kind} className="size-4 text-muted-foreground/70" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{stepLabel(flowNode.key)}</span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[0.8125rem]">
          <span>{messages.kinds[kind]}</span>
          {flowNode.condition && state === "ahead" ? (
            <>
              <MetaDot />
              <span className="truncate">
                {messages.run.runsWhen(conditionLabel(flowNode.condition))}
              </span>
            </>
          ) : null}
        </span>
      </span>
      {state === "ahead" ? null : (
        <span className="shrink-0 text-right text-[0.75rem]">
          {state === "ended" ? messages.run.skippedEnded : messages.run.notReached}
        </span>
      )}
    </div>
  )
}

function StepRow({
  detail,
  node,
  flowNode,
  definition,
  valueTypes,
}: {
  readonly detail: RunDetail
  readonly node: RunNode
  /** The node in the version the run ran: its condition and policy. */
  readonly flowNode: FlowNode | undefined
  /** `undefined` once the step left the workflow's definition: its values draw as open values. */
  readonly definition: WorkflowNode | undefined
  readonly valueTypes: ValueTypeSchemas
}) {
  const { run } = detail
  const messages = useConsoleMessages().run
  const workflowMessages = useWorkflowMessages()
  const format = useFormat()
  const waiting = run.status === "waiting" && run.wait?.nodeRunId === node.id
  // A failed step is what the reader came for, so it starts open; a review is answered above.
  const [open, setOpen] = useState(
    node.status === "failed" || (waiting && node.nodeType !== "intervention")
  )

  // One that fails while the page is open, as a review answered after a deploy, opens then.
  const failed = node.status === "failed"
  useEffect(() => {
    if (failed) setOpen(true)
  }, [failed])
  const matches = definition?.id === node.nodeId && definition.type === node.nodeType
  const io = definition && matches ? workflowNodeIoSchemas(definition) : null
  const files = (root: "input" | "output") => workflowStepFileLinks(run.id, node.nodeKey, root)
  const isIntervention = node.nodeType === "intervention"
  const condition = flowNode?.condition
  const declared = flowNode?.attempts
  const attempt = node.attempt - (node.restartAttempt ?? 1) + 1
  const retrying = waiting && run.wait?.reason === "retry"
  const reason = failureReason(node.error)
  const panelId = `step-${node.id}`
  // What a `.forEach()` records to check its items again: not something to read.
  const { itemsHash: _itemsHash, ...shownInput } = node.input

  const facts: string[] = [workflowMessages.kinds[nodeKind(node.nodeType)]]
  // A node its condition skipped never started a run: the skip alone says so.
  if (node.children && node.status !== "skipped") {
    facts.push(messages.childrenDone(childrenEnded(node.children), childrenExpected(node)))
  }
  if (node.attempt > 1) {
    const attemptText =
      declared && declared > 1
        ? workflowMessages.run.attemptOf(attempt, declared)
        : messages.attempt(node.attempt)
    facts.push(
      node.restartAttempt ? `${attemptText} ${workflowMessages.run.afterRetry}` : attemptText
    )
  }
  if (waiting && run.wait?.reason === "sleep" && run.wait.wakeAt) {
    facts.push(messages.sleepingUntil(format.dateTime(run.wait.wakeAt)))
  }
  if (node.status === "skipped" && condition) {
    facts.push(workflowMessages.run.skipped(skippedBecause(condition)))
  } else if (node.nodeType === "end" && node.status === "succeeded") {
    facts.push(workflowMessages.run.endedHere)
  } else if (node.finishedAt) {
    facts.push(formatDuration(node.startedAt, node.finishedAt))
  }

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-3.5 px-4 py-3.5 text-left transition-colors outline-none hover:bg-muted/40 focus-visible:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span
          aria-hidden
          className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background shadow-[0_1px_2px_0_rgb(0_0_0/0.04)]"
        >
          <NodeKindIcon kind={nodeKind(node.nodeType)} className="size-4 text-muted-foreground" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{stepLabel(node.nodeKey)}</span>
          <span className="mt-0.5 block text-[0.8125rem] text-muted-foreground">
            {facts.join(" · ")}
          </span>
        </span>
        <RunStatusPill status={node.status} />
        <ChevronRight
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground/60 transition-transform",
            open && "rotate-90"
          )}
        />
      </button>
      {open ? (
        <div
          id={panelId}
          className="flex flex-col gap-4 border-t border-border/60 bg-muted/20 px-4 py-4"
        >
          {condition && node.status !== "skipped" && node.nodeType !== "end" ? (
            <p className="text-[0.8125rem] text-muted-foreground">
              {workflowMessages.run.runsWhen(conditionLabel(condition))}
            </p>
          ) : null}

          {retrying && node.error ? (
            // Between two attempts: a warning, not a failure, until the last attempt fails.
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[0.8125rem] text-amber-800 dark:text-amber-200">
              <p>{workflowMessages.run.attemptFailed(reason)}</p>
              <FailureSummary failure={node.error} detailsOnly />
            </div>
          ) : node.error && !(node.children && node.error.code === "workflow.child_failed") ? (
            <div className="flex flex-col gap-1">
              {reason ? (
                <p className="text-[0.8125rem] text-red-600 dark:text-red-400">
                  {workflowMessages.run.failedReason(reason)}
                </p>
              ) : null}
              <FailureSummary
                failure={node.error}
                quiet={!reason || isModelFailure(node.error)}
                detailsOnly={Boolean(reason)}
              />
            </div>
          ) : null}

          {node.earlierErrors?.length ? <EarlierAttempts failures={node.earlierErrors} /> : null}

          {(node.nodeType === "workflow" || node.nodeType === "forEach") && flowNode?.workflowId ? (
            <Link
              to={workflowHref(flowNode.workflowId)}
              className="inline-flex w-fit items-center gap-1 text-[0.8125rem] font-medium underline-offset-2 hover:underline"
            >
              {workflowMessages.canvas.openWorkflow(workflowLabel(flowNode.workflowId))}
              <ArrowUpRight aria-hidden className="size-3.5 text-muted-foreground" />
            </Link>
          ) : null}
          {node.nodeType === "agent" && node.status !== "skipped" ? (
            <AgentTrace run={run} node={node} />
          ) : null}
          {node.children && node.children.total > 0 ? <ChildRuns run={run} node={node} /> : null}
          {/* Input over output: side by side, a step's row leaves its values too little room. */}
          {node.status === "skipped" || isIntervention ? null : (
            <div className="grid gap-4">
              <ValuePanel
                title={messages.input}
                value={shownInput}
                schema={io?.input ? valueSchema(io.input, valueTypes) : undefined}
                fileLinks={files("input")}
                emptyLabel={messages.noInput}
              />
              <ValuePanel
                title={messages.output}
                value={node.output}
                schema={io?.output ? valueSchema(io.output, valueTypes) : undefined}
                fileLinks={files("output")}
                emptyLabel={messages.noOutput}
              />
            </div>
          )}
          {isIntervention && node.status !== "waiting" ? (
            <div className="grid gap-4">
              <ValuePanel
                title={messages.input}
                value={node.input}
                schema={io?.input ? valueSchema(io.input, valueTypes) : undefined}
                fileLinks={files("input")}
                emptyLabel={messages.noInput}
              />
              <ValuePanel
                title={messages.response}
                value={node.output}
                schema={io?.output ? valueSchema(io.output, valueTypes) : undefined}
                fileLinks={files("output")}
                emptyLabel={messages.noResponse}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** The errors of a step's earlier attempts, folded: the latest one is what the reader needs. */
function EarlierAttempts({
  failures,
}: {
  readonly failures: NonNullable<RunNode["earlierErrors"]>
}) {
  const messages = useWorkflowMessages().run
  const [open, setOpen] = useState(false)

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-fit items-center gap-1 rounded-md text-[0.8125rem] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight
          aria-hidden
          className={cn("size-3.5 transition-transform", open && "rotate-90")}
        />
        {messages.earlierAttempts(failures.length)}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ol className="mt-2 flex flex-col gap-2 border-l border-border pl-3">
          {failures.map((failure, index) => (
            <li key={`${failure.at}:${index}`} className="text-[0.8125rem]">
              <p className="text-muted-foreground">{failureReason(failure) ?? failure.message}</p>
              <FailureSummary failure={failure} detailsOnly />
            </li>
          ))}
        </ol>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** An agent step's model, usage and what it did, read when the step opens. */
function AgentTrace({ run, node }: { readonly run: Run; readonly node: RunNode }) {
  const messages = useConsoleMessages().run
  const numbers = useNumbers()
  const executionQuery = useQuery({
    ...getWorkflowAgentNodeExecutionOptions({ path: { runId: run.id, nodeKey: node.nodeKey } }),
    retry: false,
  })
  const summary = executionQuery.data ?? node.agentExecution
  const trace = executionQuery.data?.trace ?? []

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-4 py-2.5">
        <h3 className="text-[0.8125rem] font-semibold">{messages.agentTrace}</h3>
        {summary ? (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className="font-mono">
              {messages.agentSummary(summary.modelId ?? messages.modelUnknown, summary.attempt)}
            </span>
            {summary.usage?.totalTokens === undefined ? null : (
              <>
                <MetaDot />
                <span className="tabular-nums">
                  {messages.tokens(numbers.count(summary.usage.totalTokens))}
                </span>
              </>
            )}
          </span>
        ) : null}
      </div>
      <div className="px-4 py-3.5">
        {trace.length > 0 ? (
          <AgentExecutionTrace parts={trace} variant="debug" />
        ) : (
          <p className="text-[0.8125rem] text-muted-foreground">
            {executionQuery.isPending ? messages.agentLoading : messages.agentUnavailable}
          </p>
        )}
      </div>
    </section>
  )
}
