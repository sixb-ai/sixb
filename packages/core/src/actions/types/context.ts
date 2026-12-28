import type { ArtifactsRuntime } from "../../artifacts/execution"
import type { BlobsRuntime } from "../../blob-storage/execution"
import type { ConnectorRuntime } from "../../connectors"
import type { RecordEditsContext } from "../../edits"
import type { RequestClient } from "../../execution/request-client"
import type { AuthorizablePrincipal } from "../../execution/types"
import type { Logger } from "../../logging"
import type {
  EffectiveLinkChange,
  EffectiveObjectChange,
  OntologyOperationOutcome,
} from "../../materializer"
import type { ModelsRuntime } from "../../models/generation-types"
import type { ObjectType, Property } from "../../ontology"
import type { ArtifactRef } from "../../ontology/artifact-ref"
import type { GroupRef } from "../../ontology/group-ref"
import type { InferPropertyUnit, InferPropertyValue } from "../../ontology/inference"
import type { ObjectTypeWithPropertyTokens, PropertyToken } from "../../ontology/tokens"
import type { UserRef } from "../../ontology/user-ref"
import type { ObjectReader } from "../../runtime/types"
import type { TrustedSharesRuntime } from "../../shares/execution"
import type { UsersRuntime } from "../../users"
import type { CurrentUser } from "../../users/current-user"
import type { ActionPrimitiveSchemaValues } from "./params"

export type ActionTargetObject<TObjectType extends ObjectType = ObjectType> = {
  readonly primaryId: string
  readonly objectTypeId: TObjectType["id"]
  readonly properties: ActionTargetPropertyBag<TObjectType>
  readonly createdAt: Date
  readonly updatedAt: Date
}

type ActionTargetPropertyBag<TObjectType extends ObjectType> = TObjectType extends {
  readonly p: infer TPropertyTokens
}
  ? string extends keyof TPropertyTokens
    ? Record<string, unknown>
    : {
        readonly [K in keyof TPropertyTokens]: InferActionSnapshotPropertyValue<TPropertyTokens[K]>
      }
  : Record<string, unknown>

type InferActionSnapshotPropertyValue<TPropertyToken> = TPropertyToken extends {
  readonly property: { readonly schema: infer TSchema }
}
  ? TPropertyToken extends { readonly property: { readonly nullable: true } }
    ? InferActionSnapshotSchemaValue<TSchema> | null
    : InferActionSnapshotSchemaValue<TSchema>
  : unknown

type InferActionSnapshotSchemaValue<TSchema> = TSchema extends keyof ActionPrimitiveSchemaValues
  ? ActionPrimitiveSchemaValues[TSchema]
  : TSchema extends "userRef"
    ? UserRef
    : TSchema extends { readonly type: "array"; readonly items: "userRef" }
      ? readonly UserRef[]
      : TSchema extends "groupRef"
        ? GroupRef
        : TSchema extends { readonly type: "array"; readonly items: "groupRef" }
          ? readonly GroupRef[]
          : TSchema extends "artifactRef"
            ? ArtifactRef
            : TSchema extends { readonly type: "array"; readonly items: "artifactRef" }
              ? readonly ArtifactRef[]
              : TSchema extends {
                    readonly type: "enum"
                    readonly values: readonly (infer TValue)[]
                  }
                ? TValue
                : unknown

export type ActionSubject = { readonly kind: "none" } | ActionObjectSubject

export type ActionObjectSubject<TObjectType extends ObjectType = ObjectType> = {
  readonly kind: "object"
  readonly objectTypeId: TObjectType["id"]
  readonly primaryId: string
}

export type ActionBinding<TObjectType extends ObjectType = ObjectType> =
  { readonly kind: "global" } | { readonly kind: "object"; readonly objectType: TObjectType }

export interface ActionRunPhaseInfo {
  readonly id: string
  readonly startedAt: Date
  /**
   * Identifies this run to external systems. Send it as the idempotency key of the external call a
   * writeback makes, so that call applies once even when it is retried.
   */
  readonly idempotencyKey: string
}

/** A telemetry-mode ontology property accepted by Action history reads. */
export type ActionTelemetryPropertyToken = PropertyToken<
  string,
  string,
  Property & { readonly mode: "telemetry" }
>

export type ActionTelemetryHistorySeriesInput<
  TProperty extends ActionTelemetryPropertyToken = ActionTelemetryPropertyToken,
> = {
  readonly objectId: string
  readonly property: TProperty
}

export interface ActionTelemetryHistoryBatchInput<
  TSeries extends readonly ActionTelemetryHistorySeriesInput[] =
    readonly ActionTelemetryHistorySeriesInput[],
> {
  /** Series are returned in this exact order, including duplicate entries. */
  readonly series: TSeries
  readonly from?: Date
  readonly to?: Date
  /** Optional cap applied independently to every requested series. */
  readonly limitPerSeries?: number
  /** Points are oldest first by default. */
  readonly order?: "asc" | "desc"
}

/**
 * One batch result per requested series, preserving tuple positions and property-specific types.
 */
export type ActionTelemetryHistoryBatchResult<
  TSeries extends readonly ActionTelemetryHistorySeriesInput[] =
    readonly ActionTelemetryHistorySeriesInput[],
> = {
  readonly [TIndex in keyof TSeries]: TSeries[TIndex] extends ActionTelemetryHistorySeriesInput<
    infer TProperty
  >
    ? {
        readonly objectId: TSeries[TIndex]["objectId"]
        readonly property: TProperty
        readonly points: readonly {
          readonly value: InferPropertyValue<TProperty["property"]>
          readonly at: Date
          readonly unit?: InferPropertyUnit<TProperty["property"]>
        }[]
      }
    : never
}

export type ActionTelemetryReadFacade = {
  /**
   * Read several telemetry series in one provider call.
   *
   * This is a snapshot read for the call. It is intentionally not added to the Action edit
   * dependency fence; use a fixed `to` cutoff to keep the report window stable across retries.
   */
  historyBatch<const TSeries extends readonly ActionTelemetryHistorySeriesInput[]>(
    input: ActionTelemetryHistoryBatchInput<TSeries>
  ): Promise<ActionTelemetryHistoryBatchResult<TSeries>>
}

/**
 * The `read` an Action handler receives. What it reads through `objects(Type)` is recorded, and
 * the commit fails if any of it changed first.
 */
export interface ActionReadFacade extends ObjectReader {
  readonly telemetry: ActionTelemetryReadFacade
}

export interface ActionTelemetryObjectSet<_TObjectType extends ObjectTypeWithPropertyTokens> {
  appendTelemetryBatch(
    items: readonly {
      id: string
      properties: Readonly<Record<string, unknown>>
      at?: Date
    }[]
  ): Promise<void>
}

/** Immutable blob operations available to action writeback and effects handlers. */
export type ActionBlobContext = Pick<
  BlobsRuntime,
  "put" | "open" | "stat" | "createDownloadUrl" | "revokeDownloadUrl"
>

export interface ActionRuntimeFacade {
  /**
   * Artifacts as whoever requested the run reaches them, with the same rights: a person's request
   * reads only what that person reads, and publishes as them. A run requested by trusted code,
   * such as a schedule or a workflow, reaches every artifact, and publishes as the system.
   */
  readonly artifacts: ArtifactsRuntime
  readonly blobs: ActionBlobContext
  readonly models: ModelsRuntime
  readonly connector: ConnectorRuntime
  readonly users: UsersRuntime
  /** Revoke a shared link the run is done with, such as one issued for a request it closes. */
  readonly shares: TrustedSharesRuntime
  objects<const TObjectType extends ObjectTypeWithPropertyTokens>(
    objectType: TObjectType
  ): ActionTelemetryObjectSet<TObjectType>
}

/**
 * The authoritative ontology commit the run's edits produced.
 *
 * The commit logged its domain events already, so effects consume this persisted result rather
 * than reconstructed event drafts.
 */
export interface ActionPhaseCommit {
  readonly commitId: string
  readonly created: boolean
  readonly outcomes: readonly OntologyOperationOutcome[]
  readonly changes: {
    readonly objects: readonly EffectiveObjectChange[]
    /**
     * The links the edits name, then those that came or went with an object they created, restored
     * or deleted, up to 5,000 of these.
     */
    readonly links: readonly EffectiveLinkChange[]
    /** How many more came or went with an object. Each one still has its event. */
    readonly omittedLinks?: number
  }
  readonly committedAt: Date
}

export interface BaseActionPhaseContext<TParams extends Record<string, unknown>> {
  readonly run: ActionRunPhaseInfo
  readonly params: TParams
  readonly subject: ActionSubject
  /**
   * The person the run happens for, as `requestedBy` names them: `user?.is(target.properties.owner)`
   * and `user?.inGroup(managers)` decide a rule, and the object itself is a `ref.user()` value you
   * can store. `null` when no person requested it, as for a service account, a schedule, an event or
   * a shared link.
   */
  readonly user: CurrentUser | null
  /**
   * On whose behalf the run happens: the user or service account that started the chain of
   * executions it belongs to, meaning the caller, or whoever started the workflow or agent run that
   * requested it. It does not mean they approved this exact request: an agent's request carries it
   * too. `undefined` when no principal did, as for a schedule, an event or a shared link. To
   * decide on a person, read `user`.
   */
  readonly requestedBy: AuthorizablePrincipal | undefined
  /**
   * The client of the HTTP request that requested the run, signed-in or through a shared link:
   * its IP address and user agent. `undefined` when no request did directly, as for a schedule, an
   * event, a workflow, the agent, or a run another run requests. Sixb never stores it: write it to
   * an object yourself when you need to keep it.
   */
  readonly client: RequestClient | undefined
  /**
   * Aborts when the caller cancels the run or it runs out of time: a run has 30 seconds until its
   * writeback succeeds or its edits commit, and its effects have 30 more after the commit. Forward
   * it to every call the handler awaits. Edits that follow a succeeded writeback always complete, so
   * their signal never aborts.
   */
  readonly signal: AbortSignal
  readonly logger: Logger
}

export interface GlobalActionValidationContext<
  TParams extends Record<string, unknown>,
> extends BaseActionPhaseContext<TParams> {}

export interface ActionValidationContext<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
> extends BaseActionPhaseContext<TParams> {
  readonly target: ActionTargetObject<TObjectType>
}

export interface GlobalActionWritebackContext<
  TParams extends Record<string, unknown>,
> extends BaseActionPhaseContext<TParams> {
  readonly sixb: ActionRuntimeFacade
  readonly read: ActionReadFacade
}

export interface ActionWritebackContext<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
> extends BaseActionPhaseContext<TParams> {
  readonly sixb: ActionRuntimeFacade
  readonly target: ActionTargetObject<TObjectType>
  readonly read: ActionReadFacade
}

/**
 * Made-up values for a simulated writeback, so that nothing it returns is mistaken for a real
 * system's.
 */
export interface ActionSimulationTools {
  /**
   * A made-up id, `sim_<prefix>_<suffix>`, standing in for one the external system would assign.
   * Each call in a run returns another, and the same run, replayed, gets the same ones in order.
   * `prefix` is lowercase letters and digits, such as `"inv"`.
   */
  id(prefix: string): string
}

export interface GlobalActionSimulateContext<
  TParams extends Record<string, unknown>,
> extends BaseActionPhaseContext<TParams> {
  readonly read: ActionReadFacade
  readonly simulated: ActionSimulationTools
}

export interface ActionSimulateContext<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
> extends BaseActionPhaseContext<TParams> {
  readonly target: ActionTargetObject<TObjectType>
  readonly read: ActionReadFacade
  readonly simulated: ActionSimulationTools
}

export interface GlobalActionEditsContext<
  TParams extends Record<string, unknown>,
  TWriteback,
> extends BaseActionPhaseContext<TParams> {
  readonly objects: RecordEditsContext["objects"]
  readonly read: ActionReadFacade
  readonly writeback: TWriteback
}

export interface ActionEditsContext<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
  TWriteback,
> extends Omit<BaseActionPhaseContext<TParams>, "subject"> {
  readonly subject: ActionObjectSubject<TObjectType>
  readonly objects: RecordEditsContext["objects"]
  readonly read: ActionReadFacade
  readonly writeback: TWriteback
}

export interface GlobalActionEffectsContext<
  TParams extends Record<string, unknown>,
  TWriteback,
> extends BaseActionPhaseContext<TParams> {
  readonly sixb: ActionRuntimeFacade
  readonly commit: ActionPhaseCommit
  readonly writeback: TWriteback
}

export interface ActionEffectsContext<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
  TWriteback,
> extends Omit<BaseActionPhaseContext<TParams>, "subject"> {
  readonly subject: ActionObjectSubject<TObjectType>
  readonly sixb: ActionRuntimeFacade
  readonly commit: ActionPhaseCommit
  readonly writeback: TWriteback
}
