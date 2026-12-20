import { MaterializationValidationError } from "../../../materialization/errors"
import type {
  LinkSlotOverride,
  OntologyMaterializationOrigin,
  ProjectionEntityRef,
} from "../../../materialization/model"
import type { ExecutionRecord } from "../../executions/types"
import type { OntologyCommitOriginSelector, OntologyCommitRecord } from "../commits"
import type {
  MaterializationWorkRecord,
  StoredLinkOverride,
  StoredLinkSlotOverride,
  StoredObjectOverride,
} from "../materializations"
import type { OntologyMigrationRunRecord, StagedObjectValues } from "../migrations"
import type { OntologyMaterializationEventDraft, OntologyOutboxRecord } from "../outbox"
import type {
  OntologySourceRecord,
  StageSourceAssertion,
  StoredSourceAssertion,
  StoredSourceLinkAssertion,
} from "../sources"
import type { StoredTypeShape } from "../type-shapes"
import type { VectorIndexingWork } from "../vector-indexing"
import type { StoredObjectVector } from "../vectors"
import type { InMemoryCommitTouches, InMemoryReplacementPlan } from "./replacement-plans"

export interface InMemorySourceRoot {
  readonly root: ProjectionEntityRef
  readonly stagingOrdinal: number
  readonly deleted: boolean
  readonly entityKeys: Set<string>
  /** Null once a migration rewrites the root's rows. */
  assertionsHash: string | null
  active: boolean
  retiredAt: string | null
}

export interface InMemorySourceMaterialization extends OntologySourceRecord {
  readonly roots: Map<string, InMemorySourceRoot>
  readonly rowsByEntity: Map<string, StageSourceAssertion>
  readonly rootOrdinals: Map<string, number>
  readonly ordinalRoots: Map<number, string>
}

export interface InMemoryStoredObjectOverride extends StoredObjectOverride {
  readonly projectId: string
}

export interface InMemoryStoredLinkOverride extends StoredLinkOverride {
  readonly projectId: string
}

export interface InMemoryStoredLinkSlotOverride extends Omit<StoredLinkSlotOverride, "value"> {
  readonly projectId: string
  readonly value: LinkSlotOverride
}

export interface InMemoryOntologyState {
  readonly vectorIndexing: Map<
    string,
    VectorIndexingWork & { projectId: string; dispatchAt: string }
  >
  readonly vectors: Map<string, Map<string, StoredObjectVector>>
  readonly commitsById: Map<string, OntologyCommitRecord>
  readonly commitIdByIdempotency: Map<string, string>
  readonly commitIdByOrigin: Map<string, string>
  readonly sourceMaterializations: Map<string, InMemorySourceMaterialization>
  readonly activeSourceHeads: Map<string, string>
  readonly activeSourceRoots: Map<string, Map<string, string>>
  readonly activeSourceRows: Map<string, Map<string, StoredSourceAssertion>>
  readonly activeSourceLinkScopes: Map<string, Map<string, StoredSourceLinkAssertion>>
  readonly objectOverrides: Map<string, InMemoryStoredObjectOverride>
  readonly linkOverrides: Map<string, InMemoryStoredLinkOverride>
  readonly linkSlotOverrides: Map<string, InMemoryStoredLinkSlotOverride>
  readonly outbox: Map<string, InMemoryOutboxRow>
  readonly replacementPlans: Map<string, InMemoryReplacementPlan>
  /** What each commit touched among the inputs plans read, keyed by its `commitsById` ordinal. */
  readonly commitTouches: Map<number, InMemoryCommitTouches>
  readonly typeShapes: Map<string, StoredTypeShape & { readonly projectId: string }>
  /** Keyed by `[projectId, runId]`. */
  readonly migrationRuns: Map<string, OntologyMigrationRunRecord>
  /** Keyed by `[projectId, objectTypeId, migrationId]`, with when each settled. */
  readonly settledMigrations: Map<string, string>
  /** What a run's value steps gave each object, by `[projectId, runId, objectTypeId]` and primary id. */
  readonly stagedMigrationValues: Map<string, Map<string, StagedObjectValues>>
}

/** Reads one execution of the same storage, the record an ontology commit references. */
export type InMemoryExecutionReader = (
  projectId: string,
  executionId: string
) => Promise<ExecutionRecord | null>

/** An outbox row as stored: the event's draft, rebuilt from its commit when claimed. */
export interface InMemoryOutboxRow extends Omit<OntologyOutboxRecord, "envelope"> {
  readonly projectId: string
  readonly id: string
  readonly commitId: string
  readonly commitOrdinal: number
  readonly event: OntologyMaterializationEventDraft
}

/** @internal Test-only failure injection for the in-memory ontology provider. */
export interface InMemoryOntologyStorageTestHooks {
  readonly beforeRead?: (boundary: string) => void
  readonly beforeWrite?: (boundary: string, ordinal: number) => void
  readonly observeBuffer?: (boundary: string, rows: number) => void
  readonly observeWork?: (records: readonly MaterializationWorkRecord[]) => void
}

export function createInMemoryOntologyState(): InMemoryOntologyState {
  return {
    vectors: new Map(),
    vectorIndexing: new Map(),
    commitsById: new Map(),
    commitIdByIdempotency: new Map(),
    commitIdByOrigin: new Map(),
    sourceMaterializations: new Map(),
    activeSourceHeads: new Map(),
    activeSourceRoots: new Map(),
    activeSourceRows: new Map(),
    activeSourceLinkScopes: new Map(),
    objectOverrides: new Map(),
    linkOverrides: new Map(),
    linkSlotOverrides: new Map(),
    outbox: new Map(),
    replacementPlans: new Map(),
    commitTouches: new Map(),
    typeShapes: new Map(),
    migrationRuns: new Map(),
    settledMigrations: new Map(),
    stagedMigrationValues: new Map(),
  }
}

export function projectEntityKey(projectId: string, entityKey: string): string {
  return JSON.stringify([projectId, entityKey])
}

export function sourceMaterializationKey(
  projectId: string,
  sourceId: string,
  materializationId: string
): string {
  return JSON.stringify([projectId, sourceId, materializationId])
}

export function sourceMaterializationRecord(
  materialization: InMemorySourceMaterialization
): OntologySourceRecord {
  const {
    rowsByEntity: _rows,
    rootOrdinals: _roots,
    ordinalRoots: _ordinals,
    roots: _sourceRoots,
    ...record
  } = materialization
  return structuredClone(record)
}

export function commitKey(projectId: string, commitId: string): string {
  return JSON.stringify([projectId, commitId])
}

export function idempotencyKey(projectId: string, key: string): string {
  return JSON.stringify([projectId, key])
}

export function ontologyCommitOriginSelector(
  origin: OntologyMaterializationOrigin
): OntologyCommitOriginSelector | null {
  if (origin.kind === "action") return { kind: "action", actionRunId: origin.runId }
  if (origin.kind === "projection") {
    // A run has many commits. The one that ends it is the only one its run names.
    return origin.batchOrdinal === undefined
      ? { kind: "projection", projectionRunId: origin.projectionRunId }
      : null
  }
  if (origin.kind === "telemetry" && origin.source.kind === "projection") {
    return {
      kind: "telemetry",
      projectionRunId: origin.source.projectionRunId,
      batchOrdinal: origin.source.batchOrdinal,
    }
  }
  return null
}

export function commitOriginKey(projectId: string, origin: OntologyCommitOriginSelector): string {
  switch (origin.kind) {
    case "action":
      return JSON.stringify([projectId, origin.kind, origin.actionRunId])
    case "projection":
      return JSON.stringify([projectId, origin.kind, origin.projectionRunId])
    case "telemetry":
      return JSON.stringify([projectId, origin.kind, origin.projectionRunId, origin.batchOrdinal])
  }
}

export function outboxKey(projectId: string, eventId: string): string {
  return JSON.stringify([projectId, eventId])
}

export function cloneOntologyState(state: InMemoryOntologyState): InMemoryOntologyState {
  return structuredClone(state)
}

export function restoreOntologyState(
  target: InMemoryOntologyState,
  snapshot: InMemoryOntologyState
): void {
  for (const key of Object.keys(target) as (keyof InMemoryOntologyState)[]) {
    const targetMap = target[key] as Map<unknown, unknown>
    const sourceMap = structuredClone(snapshot[key]) as Map<unknown, unknown>
    targetMap.clear()
    for (const [entryKey, value] of sourceMap) targetMap.set(entryKey, value)
  }
}

/** Insert `value` into a sorted, size-bounded accumulator, dropping the largest entry past `limit`. */
export function insertBounded<T>(
  values: T[],
  value: T,
  limit: number,
  compare: (left: T, right: T) => number
): void {
  if (limit <= 0) return
  if (values.length >= limit && compare(value, values[values.length - 1]!) >= 0) return
  let low = 0
  let high = values.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (compare(value, values[middle]!) < 0) high = middle
    else low = middle + 1
  }
  values.splice(low, 0, value)
  if (values.length > limit) values.pop()
}

export function assertNonblank(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new MaterializationValidationError(`${label} must be nonblank.`)
  }
}

export function assertTimestamp(value: string, label: string): number {
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) {
    throw new MaterializationValidationError(`${label} must be a canonical UTC timestamp.`)
  }
  return milliseconds
}
