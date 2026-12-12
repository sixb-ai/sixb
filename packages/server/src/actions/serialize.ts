import type { ActionRunRecord } from "@sixb/core/storage"
import { ActionRunDetailSchema, ActionRunSummarySchema } from "../schemas/actions"
import { toIsoString } from "../utils/http"

/** The run summary run listings answer with. */
export function serializeActionRunSummary(
  run: ActionRunRecord
): ReturnType<typeof ActionRunSummarySchema.parse> {
  return ActionRunSummarySchema.parse({
    id: run.id,
    projectId: run.projectId,
    actionId: run.actionId,
    subject: run.subject,
    status: run.status,
    phase: run.phase,
    startedAt: toIsoString(run.startedAt),
    finishedAt: toIsoString(run.finishedAt),
    error: run.error,
  })
}

/** The run detail every route that returns one run answers with. */
export function serializeActionRunDetail(
  run: ActionRunRecord
): ReturnType<typeof ActionRunDetailSchema.parse> {
  return ActionRunDetailSchema.parse({
    ...serializeActionRunSummary(run),
    params: run.params,
    simulate: run.simulate,
    writeback: run.writeback
      ? { ...run.writeback, completedAt: toIsoString(run.writeback.completedAt) }
      : undefined,
    effects: run.effects
      ? { ...run.effects, completedAt: toIsoString(run.effects.completedAt) }
      : undefined,
  })
}
