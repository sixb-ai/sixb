import { randomUUID } from "node:crypto"
import { reportVectorIndexingFailure } from "../../error-reporting/capability"
import { captureSixbFailure, createSixbError } from "../../errors/internal"
import { createKernelRuntimeAuthorization } from "../../execution/authorization"
import { ensureExecutionRecord, executionRecordInputFromRuntime } from "../../execution/durable"
import type { ExecutionContext, ExecutionScope } from "../../execution/types"
import { MaterializationConflictError } from "../../materialization/errors"
import type { OntologyObjectRef } from "../../materialization/model"
import type { ObjectVectorWrite, PreparedObjectVector } from "../../materialization/vectors"
import type { OntologyMaterializerContract } from "../../materializer/materializer"
import type { SixbHostContext } from "../../runtime/types"
import { objectBatchKey } from "../../storage/objects/keys"
import {
  VECTOR_INDEXING_FAILURE_CODES,
  type VectorIndexingWork,
} from "../../storage/ontology/vector-indexing"
import { vectorConfiguration, vectorSources } from "./profile"

/** Return null when the requested representation is obsolete or already stored. */
export async function prepare(
  runtime: SixbHostContext,
  work: VectorIndexingWork
): Promise<PreparedObjectVector | null> {
  const [prepared] = await prepareMany(runtime, [work])
  return prepared ?? null
}

/** {@link prepare} for each work, reading the objects and their stored vectors in one call each. */
export async function prepareMany(
  runtime: SixbHostContext,
  works: readonly VectorIndexingWork[]
): Promise<(PreparedObjectVector | null)[]> {
  const { projectId } = runtime
  const profiles = works.map((work) => {
    const profile = runtime.ontology.getObjectTypeById(work.ref.objectTypeId)?.search?.vectors?.[
      work.profile
    ]
    return profile && vectorConfiguration(profile) === work.configuration ? profile : undefined
  })
  const refs = works.filter((_, index) => profiles[index]).map((work) => work.ref)
  if (!refs.length) return works.map(() => null)

  const [rows, storedVectors] = await Promise.all([
    runtime.storage.objects.getByPrimaryIdBatch({ projectId, items: refs }),
    runtime.storage.ontology.vectors!.listBatch({ projectId, refs }),
  ])
  const vectors = new Map(
    storedVectors.map((vector) => [vectorKey(vector.ref, vector.profile), vector])
  )

  return works.map((work, index) => {
    const profile = profiles[index]
    if (!profile) return null

    const row = rows.get(objectBatchKey(work.ref.objectTypeId, work.ref.primaryId))
    if (!row) return null

    const sources = vectorSources(profile.source, row.properties)
    if (sources.sourceFingerprint !== work.sourceFingerprint) return null

    const currentVector = vectors.get(vectorKey(work.ref, work.profile))
    const alreadyIndexed =
      currentVector?.configuration === work.configuration &&
      currentVector.sourceFingerprint === work.sourceFingerprint
    if (alreadyIndexed) return null

    return {
      projectId,
      ref: work.ref,
      profile: work.profile,
      configuration: work.configuration,
      ...sources,
      expectedObject: {
        ref: work.ref,
        exists: true,
        version: row.version,
        lastCommitId: row.lastCommitId,
      },
      expectedVectorCommitId: currentVector?.lastCommitId ?? null,
    }
  })
}

function vectorKey(ref: OntologyObjectRef, profile: string): string {
  return JSON.stringify([ref.objectTypeId, ref.primaryId, profile])
}

export async function storeVector(
  runtime: SixbHostContext,
  materializer: OntologyMaterializerContract,
  work: VectorIndexingWork,
  scope: ExecutionScope,
  signal: AbortSignal
): Promise<void> {
  const indexing = runtime.storage.ontology.vectorIndexing!
  const identity = { projectId: runtime.projectId, id: work.id }

  // Unrelated property changes renew the object fence without repeating a paid inference.
  for (let attempt = 0; attempt < 3; attempt++) {
    signal.throwIfAborted()
    const prepared = await prepare(runtime, work)

    if (!prepared) {
      await indexing.remove(identity)
      return
    }

    try {
      await commitPreparedVectors(materializer, scope, [{ input: prepared, values: work.values! }])
      await indexing.remove(identity)
      return
    } catch (error) {
      if (!(error instanceof MaterializationConflictError)) throw error

      const currentWork = await indexing.get(identity)
      if (!currentWork) return
    }
  }

  throw new VectorIndexingDeferred(new Date(Date.now() + 1000).toISOString())
}

export async function commitPreparedVectors(
  materializer: OntologyMaterializerContract,
  scope: ExecutionScope,
  writes: readonly ObjectVectorWrite[]
): Promise<void> {
  await materializer.edits.commit({
    scope,
    input: {
      mode: "atomic",
      source: { kind: "runtime", requestId: randomUUID() },
      operations: [],
      vectorWrites: writes,
      expectedObjects: writes.map((write) => write.input.expectedObject),
      expectedLinks: [],
      expectedLinkScopes: [],
    },
  })
}

export async function indexingScope(
  runtime: SixbHostContext,
  work: VectorIndexingWork,
  indexingId = work.id
): Promise<ExecutionScope> {
  const operation = { type: "ontology.indexVectors", indexingId } as const
  const execution: ExecutionContext = {
    id: `exec_vector_${indexingId}`,
    projectId: runtime.projectId,
    executor: { type: "kernel", operation },
    source: { type: "ontologyCommit", commitId: work.sourceCommitId },
    correlationId: `vector_${indexingId}`,
  }
  const authorization = createKernelRuntimeAuthorization({ execution, operation })

  await ensureExecutionRecord(runtime.storage.executions, {
    ...executionRecordInputFromRuntime({ execution, runtimeAuthorization: authorization }),
    requesterGroupIds: [],
  })

  return { execution, authorization }
}

/**
 * Fails each member still in the status it was read in, and reports them once: a group fails
 * together, so one report names the first member and counts the rest.
 */
export async function fail(
  runtime: SixbHostContext,
  works: readonly VectorIndexingWork[],
  error: unknown
): Promise<void> {
  const indexing = runtime.storage.ontology.vectorIndexing!
  const failure = captureSixbFailure(error, {
    allowedCodes: VECTOR_INDEXING_FAILURE_CODES,
    defaultCode: "internal.unexpected",
  })
  const availableAt = new Date().toISOString()

  const recorded: VectorIndexingWork[] = []
  for (const work of works) {
    const updated = await indexing.update({
      projectId: runtime.projectId,
      id: work.id,
      expectedStatus: work.status,
      status: "failed",
      availableAt,
      error: failure,
    })
    if (updated) recorded.push(work)
  }

  const [first] = recorded
  if (!first) return

  reportVectorIndexingFailure(runtime, error, {
    projectId: runtime.projectId,
    indexingId: first.id,
    failure,
    ...first.ref,
    profile: first.profile,
    count: recorded.length,
  })
}

/** Work left running was interrupted mid-call: the provider may have billed it, so never repeat it. */
export async function failInterrupted(
  runtime: SixbHostContext,
  works: readonly VectorIndexingWork[]
): Promise<void> {
  await fail(
    runtime,
    works,
    createSixbError(
      "vector.outcome_unknown",
      "[Sixb] Interrupted embedding call has an unknown outcome; inference was not repeated."
    )
  )
}

export function retryAt(details: unknown): string {
  const resetAt =
    details && typeof details === "object" && "resetAt" in details ? details.resetAt : undefined
  const resetTimestamp = typeof resetAt === "string" ? Date.parse(resetAt) : Number.NaN

  const minimumRetryTimestamp = Date.now() + 60_000
  const budgetResetTimestamp = Number.isFinite(resetTimestamp) ? resetTimestamp : 0
  const retryTimestamp = Math.max(minimumRetryTimestamp, budgetResetTimestamp)

  return new Date(retryTimestamp).toISOString()
}

export class VectorIndexingDeferred extends Error {
  constructor(readonly availableAt: string) {
    super("[Sixb] Vector indexing is deferred.")
  }
}
