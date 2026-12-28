import { NO_RULE_PROPERTIES, type RuleProperties } from "../events/rule-properties"
import { MaterializationValidationError } from "../materialization/errors"
import type { OntologyRegistry } from "../ontology"
import type { GroupCatalog } from "../ontology/group-ref"
import type { ProjectionRegistry } from "../projections/registry"
import { computeOntologyRevision } from "../projections/revision"
import type { Storage, StorageTransaction } from "../storage"
import { type MaterializationBatching, resolveMaterializationBatching } from "./shared/batching"

export type MaterializerStorage = Storage
export type MaterializerTransaction = StorageTransaction

export interface OntologyMaterializerDependencies {
  readonly batching?: Partial<MaterializationBatching>
  readonly clock?: () => Date
  readonly maxSerializationRetries?: number
  readonly onSerializationRetry?: (attempt: number, error: unknown) => void
  /** @internal Bounded-memory instrumentation for core semantic buffers. */
  readonly observeCoreBuffer?: (boundary: string, rows: number) => void
}

export interface MaterializerContext {
  readonly projectId: string
  readonly ontology: OntologyRegistry
  /** The groups an edit may make an object reference. None when absent. */
  readonly groups?: GroupCatalog
  readonly ruleProperties: RuleProperties
  readonly projectionRegistry: ProjectionRegistry
  readonly storage: MaterializerStorage
  readonly batching: MaterializationBatching
  readonly clock: () => Date
  readonly maxSerializationRetries: number
  readonly onSerializationRetry?: (attempt: number, error: unknown) => void
  readonly observeCoreBuffer?: (boundary: string, rows: number) => void
}

export function createMaterializerContext(input: {
  readonly projectId: string
  readonly ontology: OntologyRegistry
  readonly projections: ProjectionRegistry
  readonly storage: MaterializerStorage
  readonly groups?: GroupCatalog
  readonly ruleProperties?: RuleProperties
  readonly dependencies?: OntologyMaterializerDependencies
}): MaterializerContext {
  if (input.projectId.trim().length === 0) {
    throw new MaterializationValidationError("Materializer project id must be nonblank.")
  }
  if (!input.storage?.ontology) {
    throw new MaterializationValidationError("Storage does not provide ontology capabilities.")
  }
  if (computeOntologyRevision(input.ontology) !== input.projections.ontologyRevision) {
    throw new MaterializationValidationError(
      "Materializer Ontology does not match the Ontology pinned by its projection registry."
    )
  }
  if (
    (!input.storage.ontology.vectors || !input.storage.ontology.vectorIndexing) &&
    input.ontology
      .listObjectTypes()
      .some((type) => Object.keys(type.search?.vectors ?? {}).length > 0)
  ) {
    throw new MaterializationValidationError(
      "Storage does not support transactional vector profiles and automatic indexing."
    )
  }
  const dependencies = input.dependencies ?? {}
  const maxSerializationRetries = dependencies.maxSerializationRetries ?? 2
  if (!Number.isSafeInteger(maxSerializationRetries) || maxSerializationRetries < 0) {
    throw new MaterializationValidationError(
      "Materializer serialization retry count must be a nonnegative safe integer."
    )
  }
  return {
    projectId: input.projectId,
    ontology: input.ontology,
    ...(input.groups === undefined ? {} : { groups: input.groups }),
    ruleProperties: input.ruleProperties ?? NO_RULE_PROPERTIES,
    projectionRegistry: input.projections,
    storage: input.storage,
    batching: resolveMaterializationBatching(dependencies.batching),
    clock: dependencies.clock ?? (() => new Date()),
    maxSerializationRetries,
    ...(dependencies.onSerializationRetry !== undefined
      ? { onSerializationRetry: dependencies.onSerializationRetry }
      : {}),
    ...(dependencies.observeCoreBuffer !== undefined
      ? { observeCoreBuffer: dependencies.observeCoreBuffer }
      : {}),
  }
}
