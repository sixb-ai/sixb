import type { Queue, WorkflowQueueJob } from "../queues"
import type { WorkflowRunRecord, WorkflowRunStorage } from "../storage/workflow-runs"
import { WorkflowDefinitionError, WorkflowValidationError } from "./errors"
import type { WorkflowConcurrencyDefinition, WorkflowDefinition, WorkflowIOSnapshot } from "./types"

/** A key long enough for any id, and short enough to index. */
const MAX_CONCURRENCY_KEY_LENGTH = 512

/**
 * The key of a workflow-wide limit. A key a workflow computes is never empty, so the two never
 * meet, and a deploy that adds or drops `key` leaves runs already requested in the group they
 * were requested in.
 */
const WORKFLOW_WIDE_KEY = ""

/** `.concurrency()`'s config, checked once, when the workflow is defined. */
export function workflowConcurrency(
  workflowId: string,
  config: unknown
): WorkflowConcurrencyDefinition {
  const subject = `Workflow "${workflowId}" .concurrency(...)`

  if (!isRecord(config)) {
    throw new WorkflowDefinitionError(`${subject} takes an object: { key, limit, join }.`)
  }

  const unknown = Object.keys(config).filter((name) => !["key", "limit", "join"].includes(name))
  if (unknown.length > 0) {
    throw new WorkflowDefinitionError(
      `${subject} has unknown option ${unknown.map((name) => `"${name}"`).join(", ")}. Use key, limit and join.`
    )
  }

  const { key, limit = 1, join = false } = config

  if (key !== undefined && typeof key !== "function") {
    throw new WorkflowDefinitionError(
      `${subject} key must be a function of the input, such as ({ input }) => input.threadId.`
    )
  }

  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
    throw new WorkflowDefinitionError(`${subject} limit must be an integer of at least 1.`)
  }

  if (typeof join !== "boolean") {
    throw new WorkflowDefinitionError(`${subject} join must be true or false.`)
  }

  return Object.freeze({
    ...(key === undefined ? {} : { key: key as WorkflowConcurrencyDefinition["key"] }),
    limit,
    join,
  })
}

/**
 * The key a new run of `workflow` is stored with, computed once from its input as the run stores
 * it. `undefined` for a workflow with no limit: its runs never wait for one another.
 */
export function workflowRunConcurrencyKey(
  workflow: WorkflowDefinition,
  input: WorkflowIOSnapshot
): string | undefined {
  const { concurrency } = workflow
  if (!concurrency) return undefined
  if (!concurrency.key) return WORKFLOW_WIDE_KEY

  const subject = `[Sixb] Workflow "${workflow.id}" concurrency key`

  let key: unknown
  try {
    key = concurrency.key({ input })
  } catch (error) {
    throw new WorkflowValidationError(`${subject} threw: ${describeError(error)}`, {
      cause: error,
    })
  }

  if (typeof key !== "string" || key.length === 0) {
    throw new WorkflowValidationError(
      `${subject} must be a non-empty string, got ${describeValue(key)}. Return an id from the input, such as input.thread.primaryId.`
    )
  }

  if (key.length > MAX_CONCURRENCY_KEY_LENGTH) {
    throw new WorkflowValidationError(
      `${subject} is ${key.length} characters long; keep it under ${MAX_CONCURRENCY_KEY_LENGTH}, an id rather than a payload.`
    )
  }

  return key
}

/**
 * How many runs of each workflow may be in progress per key, by workflow id: what a worker's claim
 * holds a queued run to. A workflow with no limit is left out.
 */
export function workflowConcurrencyLimits(
  workflows: readonly WorkflowDefinition[]
): ReadonlyMap<string, number> {
  return new Map(
    workflows.flatMap((workflow) =>
      workflow.concurrency ? [[workflow.id, workflow.concurrency.limit] as const] : []
    )
  )
}

/**
 * A run that ended, or one that started with room left for another, lets the run next in line for
 * its key start now instead of at its next look. Its job goes again under its own id with
 * `replace`, so one waiting out its backoff is delivered at once, and one lost is asked for again.
 * The run decides at its claim whether it may start, so waking one too many costs one claim.
 *
 * A lost wake costs a wait, never the run: the held run's own job looks again, with backoff.
 */
export async function wakeNextWorkflowRun(
  queue: Pick<Queue<WorkflowQueueJob>, "enqueue">,
  runs: Pick<WorkflowRunStorage, "oldestQueued">,
  run: Pick<WorkflowRunRecord, "projectId" | "id" | "workflowId" | "concurrencyKey">
): Promise<void> {
  const { concurrencyKey } = run
  if (concurrencyKey === undefined) return

  try {
    const next = await runs.oldestQueued({
      projectId: run.projectId,
      workflowId: run.workflowId,
      concurrencyKey,
    })
    if (!next) return

    await queue.enqueue({
      projectId: run.projectId,
      jobs: [
        {
          id: next.id,
          type: "workflow.run.requested",
          payload: { runId: next.id },
          replace: true,
        },
      ],
    })
  } catch (error) {
    console.error(
      `[Sixb] Could not wake the run next in line after workflow run '${run.id}'.`,
      error
    )
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function describeValue(value: unknown): string {
  if (value === "") return "an empty string"
  if (value === null) return "null"

  return typeof value
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
