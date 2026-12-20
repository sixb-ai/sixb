import type { LinkEventPayload } from "../events/types/links"
import type { ObjectEventPayload } from "../events/types/objects"
import type { TelemetryAppendedEventPayload } from "../events/types/telemetry"
import type {
  AuthorizablePrincipal,
  KernelOperation,
  TrustedPrimitiveKind,
} from "../execution/types"
import type { JsonValue } from "../json"

/**
 * Workload that made an ontology change, copied from its execution, as lineage shows it.
 *
 * It names what ran; `requestedBy` names on whose behalf. A primitive carries its definition id so
 * a consumer can tell which workflow, sync, or webhook wrote without reading the run. An Agent
 * `runId` is its Agent run, or the step run of a Workflow Agent step.
 */
export type EventExecutor =
  | { readonly type: "request"; readonly requestId: string }
  | {
      readonly type: "primitive"
      readonly kind: TrustedPrimitiveKind
      readonly id: string
      readonly runId: string
    }
  | { readonly type: "agent"; readonly runId: string }
  | { readonly type: "kernel"; readonly operation: KernelOperation }
  /** A `sixb run` script, by its path relative to the project. */
  | { readonly type: "script"; readonly runId: string; readonly path: string }

interface OntologyMaterializationEventBase {
  readonly id: string
  readonly schemaVersion: 1
  readonly projectId: string
  readonly occurredAt: string
  readonly correlationId: string
  readonly commitId: string
  readonly partitionKey: string
}

/**
 * The values Sixb's own rules read, which an object or link event stores and never delivers: view
 * conditions decide who receives it on them, and schedule conditions whether it fires. Only the
 * properties `ruleProperties` names for its type or link, and only when it names some.
 */
export interface StoredRuleValues {
  /**
   * Each of those properties as the event left it, or as a deletion found it, null when unset. A
   * property it does not hold is one no rule read when the event was written.
   */
  readonly values?: Readonly<Record<string, JsonValue>>
  /** An update's values before it, of those properties it updated or cleared. */
  readonly previous?: Readonly<Record<string, JsonValue>>
}

type StoredObjectEventPayload = Readonly<ObjectEventPayload> & StoredRuleValues
type StoredLinkEventPayload = Readonly<LinkEventPayload> & StoredRuleValues

type OntologyObjectMaterializationEvent = OntologyMaterializationEventBase & {
  readonly type: "object.created" | "object.updated" | "object.deleted"
  readonly topic: "objects"
  readonly payload: StoredObjectEventPayload
}

type OntologyLinkMaterializationEvent = OntologyMaterializationEventBase & {
  readonly type: "link.created" | "link.updated" | "link.deleted"
  readonly topic: "links"
  readonly payload: StoredLinkEventPayload
}

type OntologyTelemetryMaterializationEvent = OntologyMaterializationEventBase & {
  readonly type: "telemetry.appended"
  readonly topic: "telemetry"
  readonly payload: Readonly<TelemetryAppendedEventPayload<JsonValue>>
}

/** Exact JSON-safe domain event, logged in the transaction of the commit that caused it. */
export type OntologyMaterializationEvent =
  | OntologyObjectMaterializationEvent
  | OntologyLinkMaterializationEvent
  | OntologyTelemetryMaterializationEvent

type DraftOf<TEvent> = TEvent extends {
  readonly type: infer TType
  readonly payload: infer TPayload
}
  ? TType extends string
    ? { readonly type: TType; readonly payload: TPayload }
    : never
  : never

/**
 * An event as core stages it and storage keeps it: what changed, and nothing it can be rebuilt
 * from. `materializationEvent` adds the context its commit and execution share with every other
 * event of that commit, and the partition key and topic its type and payload fix.
 */
export type OntologyMaterializationEventDraft = DraftOf<OntologyMaterializationEvent>

/** The commit fields every event of that commit carries. */
export interface OntologyMaterializationEventCommit {
  readonly projectId: string
  readonly id: string
  readonly committedAt: string
}

/** Who asked for a commit and what wrote it, read from its execution. */
export interface OntologyMaterializationEventAttribution {
  readonly correlationId: string
  readonly requestedBy?: AuthorizablePrincipal
  readonly executor: EventExecutor
}
