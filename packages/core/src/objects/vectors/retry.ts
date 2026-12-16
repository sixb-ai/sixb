import { AuthorizationError } from "../../authorization/errors"
import {
  formatUnknownObjectTypeMessage,
  OntologyNotFoundError,
  OntologyValidationError,
} from "../../ontology/errors"
import type { SixbRuntimeContext } from "../../runtime/types"
import {
  VECTOR_INDEXING_FAILURE_CODES,
  type VectorIndexingFailureCode,
} from "../../storage/ontology/vector-indexing"
import { assertCanEditType } from "../conditional-writes"

export interface RetryFailedVectorsInput {
  readonly objectTypeId: string
  /** Only failures of this code; every failure when omitted. */
  readonly code?: VectorIndexingFailureCode
}

/**
 * Puts an object type's failed automatic indexing back to pending, to be dispatched by the next
 * maintenance pass. Whoever may edit the type and see all of its objects may ask.
 */
export async function retryFailedVectors(
  runtime: SixbRuntimeContext,
  input: RetryFailedVectorsInput
): Promise<{ retried: number }> {
  if (!runtime.ontology.getObjectTypeById(input.objectTypeId)) {
    throw new OntologyNotFoundError(formatUnknownObjectTypeMessage(input.objectTypeId))
  }
  if (input.code !== undefined && !VECTOR_INDEXING_FAILURE_CODES.includes(input.code)) {
    throw new OntologyValidationError(
      `[Sixb] Unknown vector indexing failure code: ${input.code}. Use one of ${VECTOR_INDEXING_FAILURE_CODES.join(", ")}.`
    )
  }
  await assertCanEditType(runtime, input.objectTypeId)
  // The retry reaches every failed object of the type, so it is for whoever sees all of them.
  if (runtime.objectReader.viewsThroughCondition(input.objectTypeId)) {
    throw new AuthorizationError(
      `view:object:${input.objectTypeId}`,
      `[Sixb] Retrying failed vector indexing of '${input.objectTypeId}' requires seeing every object of the type.`
    )
  }

  const indexing = runtime.storage.ontology.vectorIndexing
  if (!indexing) return { retried: 0 }

  const retried = await indexing.retryFailed({
    projectId: runtime.projectId,
    objectTypeId: input.objectTypeId,
    ...(input.code === undefined ? {} : { code: input.code }),
    now: new Date().toISOString(),
  })
  return { retried }
}
