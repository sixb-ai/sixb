import { createFailureRedactor } from "../errors/redaction"
import type { LoggingService } from "../logging/service"
import type { LoggedRun } from "../logging/types"
import { webhookDefinitionId } from "../webhooks/registry"
import { normalizeReportedError } from "./normalize"
import type { SixbErrorContext, SixbFailedRun } from "./types"

/**
 * Writes a run's failure to its logs; a failure that is no run's has none.
 *
 * The run's record keeps the message its error code allows everyone to read. The logs are the
 * developer's, so they keep the error itself, its stack included, without the credentials found in
 * it.
 */
export async function logRunFailure(
  logs: LoggingService,
  thrown: unknown,
  context: SixbErrorContext
): Promise<void> {
  if (context.type !== "run.failed" && context.type !== "action.phase.failed") return

  const { text } = createFailureRedactor()
  const error = normalizeReportedError(thrown)
  // The stack of a value that is no error would be Sixb's own.
  const stack = thrown instanceof Error ? thrown.stack : undefined
  const failure = {
    message: text(error.message) || context.failure.message,
    fields: {
      error: {
        name: error.name,
        code: context.failure.code,
        ...(stack === undefined ? {} : { stack: text(stack) }),
      },
    },
  }

  if (context.type === "run.failed") return logs.recordFailure(failedRun(context), failure)

  return logs.recordFailure(
    { kind: "action", id: context.runId, definitionId: context.actionId },
    { ...failure, phase: context.phase }
  )
}

function failedRun({ runKind, run }: SixbFailedRun): LoggedRun {
  const { runId: id } = run
  switch (runKind) {
    case "action":
      return { kind: runKind, id, definitionId: run.actionId }
    case "agent":
      return { kind: runKind, id }
    case "pipeline":
      return { kind: runKind, id, definitionId: run.pipelineId }
    case "projection":
      return { kind: runKind, id, definitionId: run.projectionId }
    case "sync":
      return { kind: runKind, id, definitionId: run.syncId }
    case "webhook":
      return { kind: runKind, id, definitionId: webhookDefinitionId(run) }
    case "workflow":
      return { kind: runKind, id, definitionId: run.workflowId }
  }
}
