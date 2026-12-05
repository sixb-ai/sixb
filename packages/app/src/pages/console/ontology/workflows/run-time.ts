import { useFormat } from "../../../section-ui"
import { useWorkflowMessages } from "./messages"
import type { WorkflowRunDetail, WorkflowSummary } from "./utils"

type RunTimes = Pick<WorkflowRunDetail, "status" | "queuedAt" | "startedAt" | "finishedAt">

/** When a run last moved, in words: "finished 2 minutes ago", "waiting since 9:41". */
export function useRunTime(): (
  run: RunTimes | NonNullable<WorkflowSummary["latestRun"]>
) => string {
  const when = useWorkflowMessages().when
  const format = useFormat()

  return (run) => {
    if (run.status === "queued") return when.queued(format.relative(run.queuedAt ?? run.startedAt))
    if (run.status === "running") return when.started(format.relative(run.startedAt))
    if (run.status === "waiting") return when.waiting(format.relative(run.startedAt))
    if (run.finishedAt) return when.finished(format.relative(run.finishedAt))
    return when.started(format.relative(run.startedAt))
  }
}
