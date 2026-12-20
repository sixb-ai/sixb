import {
  MaterializationConflictError,
  UniqueValueViolationError,
} from "../../materialization/errors"
import type {
  EditCommitResult,
  ProjectionCommitResult,
  TelemetryCommitResult,
} from "../../materialization/model"
import { isStorageSerializationFailure } from "../../storage"
import type { OntologyCommitRecord } from "../../storage/ontology"
import type { MaterializerContext, MaterializerStorage } from "../context"
import type { CommitIdentity } from "../shared/identity"

export async function replayCommitRecord(
  context: Pick<MaterializerContext, "projectId" | "storage">,
  identity: CommitIdentity,
  executionId: string,
  storage: Pick<MaterializerStorage, "ontology"> = context.storage
): Promise<OntologyCommitRecord | null> {
  const existing = await storage.ontology.commits.getByIdempotencyKey({
    projectId: context.projectId,
    idempotencyKey: identity.idempotencyKey,
  })
  if (!existing) return null
  if (existing.requestHash !== identity.requestHash) {
    throw new MaterializationConflictError(
      "idempotency",
      `Idempotency key '${identity.idempotencyKey}' was reused with different intent.`
    )
  }
  if (existing.executionId !== executionId) {
    throw new MaterializationConflictError(
      "idempotency",
      `Idempotency key '${identity.idempotencyKey}' belongs to execution '${existing.executionId}', not '${executionId}'.`
    )
  }
  return existing
}

export async function replayCommit<
  TResult extends EditCommitResult | ProjectionCommitResult | TelemetryCommitResult,
>(
  context: Pick<MaterializerContext, "projectId" | "storage">,
  identity: CommitIdentity,
  executionId: string,
  storage: Pick<MaterializerStorage, "ontology"> = context.storage
): Promise<TResult | null> {
  const existing = await replayCommitRecord(context, identity, executionId, storage)
  if (!existing) return null
  return { ...structuredClone(existing.result), created: false } as TResult
}

/**
 * A write that another commit overtook between this one's read and its write: what it decided
 * rests on a state that is gone, so its transaction runs again.
 */
export class OvertakenWriteError extends Error {
  constructor(override readonly cause: unknown) {
    super("[Sixb] Another commit changed what this one read.", { cause })
  }
}

/**
 * Runs a commit's transaction again when it lost to another one. The last attempt runs `alone`:
 * no commit of its types runs beside it, so nothing can overtake it, and what it throws is final.
 */
export async function withSerializationRetry<T>(
  context: Pick<MaterializerContext, "maxSerializationRetries" | "onSerializationRetry">,
  run: (attempt: { readonly alone: boolean }) => Promise<T>
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const last = attempt >= context.maxSerializationRetries
    try {
      return await run({ alone: last })
    } catch (error) {
      const overtaken = error instanceof OvertakenWriteError
      const cause = overtaken ? error.cause : error
      if (last || !(overtaken || isStorageSerializationFailure(error))) throw cause

      context.onSerializationRetry?.(attempt + 1, cause)
    }
  }
}

/**
 * Whether applying a plan failed because the state it was planned from moved. A unique value held
 * by another object is one only when the commit had read it as free: any other commit never
 * looked, and is refused.
 */
export function wasOvertaken(
  error: unknown,
  options: { readonly readUniqueValues: boolean }
): boolean {
  if (error instanceof UniqueValueViolationError) return options.readUniqueValues
  return (
    error instanceof MaterializationConflictError &&
    (error.kind === "effective-state" || error.kind === "timeseries-point")
  )
}
