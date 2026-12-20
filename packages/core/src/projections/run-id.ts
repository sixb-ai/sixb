import { sha256Canonical } from "../materialization/identity"
import type { ProjectionMaterializationIdentity } from "../materialization/model"

/**
 * A projection run is named by what it applies, so every process derives the same id. A branch's
 * runs are kept in its own storage, so its ids are derived the same way: a run copied from
 * production with the branch's objects is the run a branch dispatching that version finds.
 *
 * A run that ended never starts again. Where its work is to be done once more, another run of the
 * same identity does it: the second carries its number, then the third.
 */
export function createProjectionRunId(
  projectId: string,
  identity: ProjectionMaterializationIdentity,
  number = 1
): string {
  const id = sha256Canonical({
    projectId,
    projectionId: identity.projectionId,
    projectionKind: identity.projectionKind,
    protocol: identity.protocol,
    datasetId: identity.datasetVersion.datasetId,
    versionId: identity.datasetVersion.versionId,
    createdAt: identity.datasetVersion.createdAt,
    ontologyRevision: identity.ontologyRevision,
    projectionRevision: identity.projectionRevision,
    ownershipHash: identity.ownershipHash,
  })
  return number === 1 ? id : `${id}-${number}`
}

/** Whether an id names a run of this identity, the first or a later one. */
export function isProjectionRunId(
  projectId: string,
  identity: ProjectionMaterializationIdentity,
  id: string
): boolean {
  const number = /-(\d+)$/.exec(id)?.[1]
  return id === createProjectionRunId(projectId, identity, number ? Number(number) : 1)
}
