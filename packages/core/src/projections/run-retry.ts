import type { ProjectionRunRecord, ProjectionRunStorage } from "../storage"
import { ProjectionRunRetryError } from "./errors"
import type { ProjectionDefinitionCatalog } from "./registry"
import { mayRetry, type ProjectionRunDispatchPort } from "./run-dispatch"

export interface RetryProjectionRunInput {
  readonly runs: ProjectionRunStorage
  readonly projections: Pick<ProjectionDefinitionCatalog, "getById">
  readonly dispatcher: ProjectionRunDispatchPort
  readonly run: ProjectionRunRecord
}

/**
 * Applies the dataset version of a run that failed or was cancelled once more, as another run. The
 * first keeps its record, and what it saved: the new one writes what differs.
 *
 * Only the projection's latest run is retried. An older one has a run of a later version, or of
 * another definition, in its place, which already brings the objects further.
 */
export async function retryProjectionRun(
  input: RetryProjectionRunInput
): Promise<ProjectionRunRecord> {
  const { runs, projections, dispatcher, run } = input
  const { projectId } = run
  const { projectionId, datasetVersion } = run.identity

  if (!mayRetry(run)) {
    throw refused(run, `it is ${run.status}; only a run that failed or was cancelled is retried.`)
  }

  if (!projections.getById(projectionId)) {
    throw refused(run, `projection '${projectionId}' is no longer deployed.`)
  }

  const { runs: latest } = await runs.listLatestByProjectionIds({
    projectId,
    projectionIds: [projectionId],
  })
  if (latest[0] && latest[0].id !== run.id) {
    throw refused(run, `run '${latest[0].id}' came after it; retry that one if it did not succeed.`)
  }

  const { runId } = await dispatcher.dispatch({ projectionId, datasetVersion, retry: true })
  const retried = await runs.getById({ projectId, id: runId })
  if (!retried || retried.id === run.id) {
    throw refused(run, "its dataset version is already applied.")
  }
  return retried
}

function refused(run: ProjectionRunRecord, why: string): ProjectionRunRetryError {
  return new ProjectionRunRetryError(`[Sixb] Projection run '${run.id}' can't be retried: ${why}`)
}
