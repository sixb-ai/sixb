import type { NewQueueJob, Queue, WorkflowQueueJob } from "../queues"
import type { WorkflowRunRecord } from "../storage/workflow-runs"
import { resumeJobId } from "../workers/job-ids"

/**
 * Ask for a due run's resume. Whatever made the run due set its wake time in the transaction that
 * did so; this runs after that commit. A lost enqueue costs a wait, not the run: the `runs` pass
 * finds the wake time and asks again.
 */
export async function enqueueWorkflowResume(
  queue: Pick<Queue<WorkflowQueueJob>, "enqueue">,
  input: {
    readonly projectId: string
    readonly run: WorkflowRunRecord
    /** `"settled"` asks only when no job is waiting or running, keeping its place and tries. */
    readonly replace?: true | "settled"
  }
): Promise<WorkflowQueueJob | undefined> {
  const job = workflowResumeJob(input.run, input.replace)
  if (!job) return undefined

  const [enqueued] = await queue.enqueue({ projectId: input.projectId, jobs: [job] })
  return enqueued
}

/**
 * The one job a due run keeps, available at its wake time. A wake replaces whatever job the id
 * holds, since a settled one would drop it as a repeat; `"settled"` asks again only for a job that
 * settled, and leaves one waiting or running with its place and its tries.
 */
export function workflowResumeJob(
  run: WorkflowRunRecord,
  replace: true | "settled" = true
): NewQueueJob<WorkflowQueueJob> | null {
  if (run.status !== "waiting" || !run.wait?.wakeAt) return null

  return {
    id: resumeJobId(run.id),
    type: "workflow.run.resume.requested",
    payload: { runId: run.id, nodeRunId: run.wait.nodeRunId },
    availableAt: run.wait.wakeAt.toISOString(),
    replace,
  }
}
