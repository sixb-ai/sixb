import type { ArtifactsRuntime } from "../../artifacts/execution"
import type { BlobsRuntime } from "../../blob-storage/execution"
import type { SixbBranch } from "../../branch-mode"
import type { ConnectorRuntime } from "../../connectors/execution"
import type { RequestClient } from "../../execution/request-client"
import type { AuthorizablePrincipal } from "../../execution/types"
import type { LoggingService } from "../../logging/service"
import type { ModelsRuntime } from "../../models/generation-types"
import type { ObjectsRuntime } from "../../objects/execution"
import type { SixbDefinitions } from "../../runtime/definitions"
import type { OntologyMutationRuntime } from "../../runtime/ontology-mutations"
import type { TrustedSharesRuntime } from "../../shares/execution"
import type { ActionRunRecord, ActionRunStorage, ObjectRow, Storage } from "../../storage"
import type { UsersRuntime } from "../../users"
import type { CurrentUser } from "../../users/current-user"
import type { ActionsRuntime } from "../execution"
import type { ActionRunSignals } from "./signals"

/** Execution-bound primitives exposed to Action phase handlers. */
export interface ActionExecutionFacade {
  readonly models: ModelsRuntime
  readonly objects: ObjectsRuntime
  readonly actions: ActionsRuntime
  readonly connector: ConnectorRuntime
  readonly blobs: BlobsRuntime
  readonly users: UsersRuntime
  readonly shares: TrustedSharesRuntime
}

export interface ActionRunContext {
  readonly id: string
  /** The branch the run executes on, or `null`. */
  readonly branch: SixbBranch | null
  readonly errorReporterHost: object
  readonly logging?: LoggingService
  readonly storage: Storage
  readonly actionRunsStorage: ActionRunStorage
  readonly ontologyMutations: OntologyMutationRuntime
  readonly sixb: ActionExecutionFacade
  readonly actions: Pick<SixbDefinitions["actions"], "getById">
  /** The person who requested the run, resolved before it started. Kept in memory only. */
  readonly user: CurrentUser | null
  /** Who started the chain of executions the run belongs to, when a principal did. */
  readonly requestedBy: AuthorizablePrincipal | undefined
  /**
   * The artifacts of whoever requested the run, as they reach them: a person's, or those of the
   * trusted code, such as a workflow, that requested it. Kept in memory only.
   */
  readonly artifactsAsRequester: ArtifactsRuntime
  /** The client of the HTTP request that requested the run directly. Kept in memory only. */
  readonly client: RequestClient | undefined
  /** Reads the subject as its requester sees it: see {@link ReadSubjectAsRequester}. */
  readonly readSubjectAsRequester?: ReadSubjectAsRequester
}

/**
 * Reads the run's subject through its requester's reader. Present when the requester views the
 * subject's type only through a condition: the run then acts only on a state its requester sees.
 */
export type ReadSubjectAsRequester = (subject: {
  readonly objectTypeId: string
  readonly primaryId: string
}) => Promise<ObjectRow | null>

/**
 * A requested run that has not ended: the request it executes, under the durable execution created
 * for it. Nothing else about it is stored until its terminal record is written.
 */
export type PendingActionRun = Pick<
  ActionRunRecord,
  | "id"
  | "projectId"
  | "executionId"
  | "actionId"
  | "subject"
  | "params"
  | "simulate"
  | "idempotencyKey"
>

export interface RunActionInput {
  readonly runtime: ActionRunContext
  readonly run: PendingActionRun
  readonly signals: ActionRunSignals
}

/** How a request's run ended. */
export interface ActionRunOutcome {
  readonly record: ActionRunRecord
  /**
   * Whether this request wrote the record. When it did not, a concurrent request for the same run
   * id recorded the run first, and the record is that request's, whatever it asked for.
   */
  readonly recorded: boolean
  /**
   * Runs the run's effects and records their outcome. The request starts it once it returns the
   * record, and does not wait for it. An effects failure does not reject it: it is recorded on the
   * run.
   */
  readonly effects?: () => Promise<void>
}
