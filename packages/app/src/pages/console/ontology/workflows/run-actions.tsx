import type { GetWorkflowRunResponse } from "@sixb/client"
import {
  cancelWorkflowRunMutation,
  listWorkflowRunsOptions,
  requestWorkflowRunMutation,
  retryWorkflowRunMutation,
} from "@sixb/client/hooks"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
} from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { CircleStop, Loader2, Play, RotateCcw, UserCheck } from "lucide-react"
import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { workflowRunHref } from "../../../routes"
import { notify } from "../../../section-page"
import { formatDuration, useFormat } from "../../../section-ui"
import { failureReason, isModelFailure, runTitle, stepLabel, workflowLabel } from "./labels"
import { useWorkflowMessages } from "./messages"
import { conditionLabel } from "./utils"

type RunDetail = GetWorkflowRunResponse
type Run = RunDetail["run"]
type RunNode = RunDetail["nodes"][number]
type FlowNode = NonNullable<RunDetail["flow"]>["nodes"][number]

const ACTIVE = new Set<Run["status"]>(["queued", "running", "waiting"])

/** Refusals after which the same input can still start a new run of the same workflow. */
const RUN_AGAIN = new Set(["agent_step", "workflow_changed"])

/** The step a node run is, by the flow it ran, named in quotes for a sentence. */
export function useStepName() {
  const quote = useWorkflowMessages().quote
  return (node: Pick<FlowNode, "key"> | Pick<RunNode, "nodeKey"> | undefined): string => {
    if (!node) return ""
    return quote(stepLabel("key" in node ? node.key : node.nodeKey))
  }
}

/** The flow node a run node ran, only when id, kind and key all match. */
export function flowNodeOf(detail: RunDetail, node: RunNode): FlowNode | undefined {
  const flowNode = detail.flow?.nodes[node.nodeIndex]
  return flowNode &&
    flowNode.id === node.nodeId &&
    flowNode.type === node.nodeType &&
    flowNode.key === node.nodeKey
    ? flowNode
    : undefined
}

/** The runs a node started still in progress, which cancelling its run stops too. */
function activeChildren(nodes: readonly RunNode[]): number {
  return nodes.reduce(
    (sum, node) =>
      sum +
      (node.children ? node.children.queued + node.children.running + node.children.waiting : 0),
    0
  )
}

/**
 * What can be done to a run, from its header: Answer review while it waits for one, Cancel while it
 * is in progress, Retry once it failed, or Run again with the same input when a retry can't. Each
 * change goes through a confirmation that names the run and says what happens.
 */
export function WorkflowRunActions({
  detail,
  size = "sm",
}: {
  readonly detail: RunDetail
  readonly size?: "sm" | "default"
}) {
  const messages = useWorkflowMessages().run
  const stepName = useStepName()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [confirm, setConfirm] = useState<"cancel" | "retry" | null>(null)
  const { run, nodes } = detail
  const title = runTitle(run)

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: [{ _id: "getWorkflowRun" }] }),
      queryClient.invalidateQueries({ queryKey: [{ _id: "listWorkflowRuns" }] }),
      queryClient.invalidateQueries({ queryKey: [{ _id: "getWorkflow" }] }),
    ])

  const cancel = useMutation({
    ...cancelWorkflowRunMutation(),
    onSuccess: async () => {
      setConfirm(null)
      notify.success(messages.actions.cancelled)
      await refresh()
    },
    onError: () => notify.error(messages.actions.cancelFailed),
  })
  const retry = useMutation({
    ...retryWorkflowRunMutation(),
    onSuccess: async () => {
      setConfirm(null)
      notify.success(messages.actions.retried)
      await refresh()
    },
    onError: async (error) => {
      // A refusal says why; the run's detail then shows it too.
      const reason = (error as { reason?: keyof typeof messages.refusals } | undefined)?.reason
      setConfirm(null)
      notify.error(reason ? messages.refusals[reason] : messages.actions.retryFailed)
      await refresh()
    },
  })
  const again = useMutation({
    ...requestWorkflowRunMutation(),
    onSuccess: (started) => {
      notify.success(messages.actions.started)
      navigate(workflowRunHref(started.runId))
    },
    onError: () => notify.error(messages.actions.runAgainFailed),
  })

  const waitingForReview = run.status === "waiting" && run.wait?.reason === "intervention"
  const answer = waitingForReview ? (
    <Button asChild size={size}>
      <a href="#review">
        <UserCheck />
        {messages.answerReview}
      </a>
    </Button>
  ) : null

  if (ACTIVE.has(run.status)) {
    return (
      <>
        {answer}
        <Button
          type="button"
          variant="outline"
          size={size}
          onClick={() => setConfirm("cancel")}
          disabled={cancel.isPending}
        >
          {cancel.isPending ? <Loader2 className="animate-spin" /> : <CircleStop />}
          {messages.actions.cancel}
        </Button>
        <AlertDialog
          open={confirm === "cancel"}
          onOpenChange={(open) => (open ? undefined : setConfirm(null))}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{messages.actions.cancelTitle(title)}</AlertDialogTitle>
              <AlertDialogDescription>
                {messages.actions.cancelBody(activeChildren(nodes))}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={cancel.isPending}>
                {messages.actions.keepRunning}
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={cancel.isPending}
                onClick={(event) => {
                  // Stays open until the run is cancelled, so a failure is seen where it happened.
                  event.preventDefault()
                  cancel.mutate({ path: { runId: run.id }, body: {} })
                }}
              >
                {cancel.isPending ? <Loader2 className="animate-spin" /> : null}
                {messages.actions.confirmCancel}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    )
  }

  const plan = run.retry
  if (run.status !== "failed" || !plan) return null

  // A retry can't go back, but the same input can start afresh while the workflow is deployed.
  if (!plan.retryable && RUN_AGAIN.has(plan.reason) && !detail.flow?.removed) {
    return (
      <Button
        type="button"
        size={size}
        title={messages.actions.runAgainTitle}
        disabled={again.isPending}
        onClick={() =>
          again.mutate({ path: { workflowId: run.workflowId }, body: { input: run.input } })
        }
      >
        {again.isPending ? <Loader2 className="animate-spin" /> : <Play />}
        {messages.actions.runAgain}
      </Button>
    )
  }

  const restartNode = plan.retryable ? detail.flow?.nodes[plan.nodeIndex] : undefined
  const restartRun = plan.retryable
    ? nodes.find((node) => node.nodeIndex === plan.nodeIndex)
    : undefined
  const kept = plan.retryable
    ? nodes
        .filter((node) => node.nodeIndex < plan.nodeIndex && node.status === "succeeded")
        .slice(-2)
        .map((node) => stepName(node))
    : []

  const retryBody = !plan.retryable
    ? ""
    : restartRun?.nodeType === "forEach" && restartRun.children
      ? messages.actions.retryForEach(
          stepName(restartNode),
          restartRun.children.failed + restartRun.children.cancelled,
          restartRun.children.succeeded
        )
      : restartNode
        ? messages.actions.retryBody(title, stepName(restartNode), kept)
        : messages.actions.retryBodyAfter(title)

  return (
    <>
      <Button
        type="button"
        size={size}
        onClick={() => setConfirm("retry")}
        disabled={!plan.retryable || retry.isPending}
        title={plan.retryable ? undefined : messages.refusals[plan.reason]}
      >
        {retry.isPending ? <Loader2 className="animate-spin" /> : <RotateCcw />}
        {messages.actions.retry}
      </Button>
      <AlertDialog
        open={confirm === "retry"}
        onOpenChange={(open) => (open ? undefined : setConfirm(null))}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{messages.actions.retryTitle(title)}</AlertDialogTitle>
            <AlertDialogDescription>{retryBody}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={retry.isPending}>
              {messages.actions.notNow}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={retry.isPending}
              onClick={(event) => {
                event.preventDefault()
                retry.mutate({ path: { runId: run.id }, body: {} })
              }}
            >
              {retry.isPending ? <Loader2 className="animate-spin" /> : null}
              {messages.actions.confirmRetry}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** Re-renders every second while `active`: a sentence such as "Retrying in 8s" counts down. */
export function useTick(active: boolean): void {
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setTick((tick) => tick + 1), 1000)
    return () => clearInterval(timer)
  }, [active])
}

/** What a run is waiting for, when it waits through a child: the child's own wait. */
export function useWaitingChild(detail: RunDetail | undefined) {
  const node =
    detail?.run.wait?.reason === "children"
      ? detail.nodes.find((candidate) => candidate.id === detail.run.wait?.nodeRunId)
      : undefined
  const failedNode = detail?.nodes.find(
    (candidate) =>
      candidate.status === "failed" &&
      candidate.error?.code === "workflow.child_failed" &&
      candidate.children !== undefined
  )
  const parentNode = node ?? failedNode

  return useQuery({
    ...listWorkflowRunsOptions({
      query: {
        parentRunId: detail?.run.id ?? "",
        parentNodeRunId: parentNode?.id ?? "",
        ...(failedNode && !node ? { status: "failed" as const } : {}),
        limit: "1",
        order: "asc",
      },
    }),
    enabled: parentNode !== undefined,
  }).data?.runs[0]
}

/**
 * Where a run stands, in one sentence: what it waits for and until when, what it runs, or how it
 * ended, with why when a step failed. Counts down once a second while it waits for a time.
 */
export function useRunNowSentence(detail: RunDetail | undefined): string | null {
  const messages = useWorkflowMessages().run
  const now = messages.now
  const stepName = useStepName()
  const locale = useLocale()
  const format = useFormat()
  const child = useWaitingChild(detail)
  useTick(Boolean(detail?.run.wait?.wakeAt))
  if (!detail) return null

  const { run, nodes } = detail

  // "14:05" today, with its date on another day.
  const wakeTime = (at: string) => {
    const wakeAt = new Date(at)
    return wakeAt.toDateString() === new Date().toDateString()
      ? wakeAt.toLocaleTimeString(locale, { timeStyle: "short" })
      : wakeAt.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })
  }

  const current = run.wait
    ? nodes.find((node) => node.id === run.wait?.nodeRunId)
    : [...nodes].reverse().find((node) => node.status === "running")
  const attempts = (node: RunNode | undefined) => {
    const declared = node ? flowNodeOf(detail, node)?.attempts : undefined
    if (!node || declared === undefined) return null
    return { attempt: node.attempt - (node.restartAttempt ?? 1) + 1, of: declared }
  }

  switch (run.status) {
    case "queued":
      if (!run.waitingBehind) return now.queued
      return run.subject
        ? now.heldOn(run.waitingBehind, run.subject.primaryId)
        : now.held(run.waitingBehind)

    case "running": {
      if (!current) return now.queued
      const step = stepName(current)
      const tries = attempts(current)
      return tries && tries.of > 1 && tries.attempt > 1
        ? now.runningAttempt(step, tries.attempt, tries.of)
        : now.running(step)
    }

    case "waiting": {
      const wait = run.wait
      if (wait?.reason === "intervention") return now.review
      if (wait?.reason === "agent") return now.agent

      if (wait?.reason === "children" && current?.nodeType === "workflow") {
        const name = workflowLabel(flowNodeOf(detail, current)?.workflowId ?? current.nodeId)
        // Why it waits, as far as its child says: a review someone can answer, a sleep, a retry.
        const childWait = child?.status === "waiting" ? child.wait : undefined
        if (childWait?.reason === "intervention") return now.childReview(name)
        if (childWait?.reason === "sleep" && childWait.wakeAt) {
          return now.childSleeping(name, wakeTime(childWait.wakeAt))
        }
        if (childWait?.reason === "retry") return now.childRetrying(name)
        return now.child(name)
      }

      if (wait?.reason === "children" && current?.children) {
        const { succeeded, failed, cancelled } = current.children
        const total =
          current.nodeType === "forEach" ? Number(current.input.items) : current.children.total
        return now.children(succeeded + failed + cancelled, Number.isSafeInteger(total) ? total : 0)
      }

      if (wait?.reason === "sleep" && wait.wakeAt) return now.sleepingUntil(wakeTime(wait.wakeAt))

      if (wait?.reason === "retry" && current) {
        const tries = attempts(current) ?? { attempt: current.attempt, of: current.attempt }
        const timeNow = new Date().toISOString()
        const failed = now.stepFailed(stepName(current), failureReason(current.error))
        const next =
          wait.wakeAt && wait.wakeAt > timeNow
            ? now.retryingIn(formatDuration(timeNow, wait.wakeAt), tries.attempt, tries.of)
            : now.retryingSoon(tries.attempt, tries.of)
        return `${failed} ${next}`
      }

      return now.waiting
    }

    case "succeeded": {
      const end = nodes.find((node) => node.nodeType === "end" && node.status === "succeeded")
      const condition = end ? flowNodeOf(detail, end)?.condition : undefined
      if (end && condition) {
        return now.endedEarly(conditionLabel(condition))
      }
      return now.succeeded(formatDuration(run.startedAt, run.finishedAt))
    }

    case "failed": {
      const failedNode = [...nodes].reverse().find((node) => node.status === "failed")
      if (!failedNode) return now.failed

      const step = stepName(failedNode)
      if (failedNode.error?.code === "workflow.child_failed" && failedNode.children) {
        const name = workflowLabel(flowNodeOf(detail, failedNode)?.workflowId ?? failedNode.nodeId)
        if (failedNode.nodeType === "workflow") {
          return now.childFailed(name, failureReason(child?.error))
        }

        const { failed, cancelled, total } = failedNode.children
        const reason = failureReason(child?.error)
        const first =
          child && reason
            ? ` ${now.firstFailure(child.subject?.primaryId ?? child.id, reason)}`
            : ""
        return `${now.itemsFailed(failed + cancelled, total, name)}${first}`
      }

      if (failedNode.nodeType === "agent" && isModelFailure(failedNode.error)) {
        return now.agentFailed(step)
      }

      const reason = failureReason(failedNode.error)
      return reason ? now.stepFailed(step, reason) : now.failedAt(step)
    }

    case "cancelled":
      return now.cancelled(format.relative(run.finishedAt ?? run.startedAt))
  }
}
