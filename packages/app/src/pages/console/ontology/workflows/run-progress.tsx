import { cn } from "@sixb/ui/lib/utils"
import { useWorkflowMessages, type WorkflowMessages } from "./messages"
import type { WorkflowRunNode, WorkflowRunStatus } from "./utils"

const barColorByStatus: Record<WorkflowRunStatus, string> = {
  queued: "bg-sky-500",
  running: "bg-amber-500",
  waiting: "bg-amber-500",
  succeeded: "bg-emerald-500",
  failed: "bg-red-500",
  cancelled: "bg-zinc-400",
}

interface RunProgressProps {
  status: WorkflowRunStatus
  nodes: readonly WorkflowRunNode[]
  /** Total nodes defined by the workflow — the "of Y". */
  totalSteps: number
  className?: string
}

/**
 * Compact "Step X of Y" indicator with a progress bar. Reflects how far a run has
 * advanced through its defined steps — most useful while a run is streaming live.
 */
export function RunProgress({ status, nodes, totalSteps, className }: RunProgressProps) {
  const messages = useWorkflowMessages().canvas.progress
  if (totalSteps <= 0) return null

  // A run that succeeded is done with every node, those an `.endIf()` left out included; a
  // skipped node is done too.
  const succeeded =
    status === "succeeded"
      ? totalSteps
      : nodes.filter((node) => node.status === "succeeded" || node.status === "skipped").length
  // The node that pins "where we are": the one running, else the one that ended the run.
  const marker =
    nodes.find((node) => node.status === "running") ??
    nodes.find((node) => node.status === "failed") ??
    nodes.find((node) => node.status === "cancelled")
  const current = clamp(marker ? marker.nodeIndex + 1 : succeeded, 0, totalSteps)
  const percent = Math.round((current / totalSteps) * 100)

  return (
    <div className={cn("min-w-0 sm:w-56", className)}>
      <span className="block truncate text-xs font-medium tabular-nums text-foreground">
        {progressLabel(messages, status, current, succeeded, totalSteps)}
      </span>
      <div
        className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={current}
        aria-valuemin={0}
        aria-valuemax={totalSteps}
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-500 ease-out",
            barColorByStatus[status]
          )}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  )
}

function progressLabel(
  messages: WorkflowMessages["canvas"]["progress"],
  status: WorkflowRunStatus,
  current: number,
  succeeded: number,
  total: number
): string {
  switch (status) {
    case "queued":
      return messages.queued(total)
    case "running":
      return messages.running(current, total)
    case "failed":
      return messages.failed(current, total)
    case "cancelled":
      return messages.cancelled(current, total)
    default:
      return messages.done(succeeded, total)
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}
