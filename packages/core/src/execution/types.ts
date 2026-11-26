import type { Principal } from "../auth/types"

/** User or service account that may initiate or authorize an execution. */
export type AuthorizablePrincipal = Extract<Principal, { readonly type: "user" | "serviceAccount" }>

/** Registered primitive kinds that may receive internal trusted authority. */
export type TrustedPrimitiveKind =
  | "action"
  | "pipeline"
  | "projection"
  | "rule"
  | "sync"
  | "webhook"
  | "workflow"

export interface TrustedPrimitiveRef {
  readonly kind: TrustedPrimitiveKind
  readonly id: string
  readonly runId: string
}

/** Durable provenance for authority delegated by one shared-access browser session. */
export interface SharedAccessDelegationRef {
  readonly kind: "share"
  readonly grantId: string
  readonly sessionId: string
}

export type KernelOperation =
  | { readonly type: "ontology.recover"; readonly recoveryId: string }
  | { readonly type: "ontology.indexVectors"; readonly indexingId: string }
  /** Transcribing a video or a sound for what Sixb derives from it, by the digest of its bytes. */
  | { readonly type: "artifacts.transcribeMedia"; readonly digest: string }
  /** Embedding a conversation's turns, so the Agent can search them later, by its thread. */
  | { readonly type: "agents.indexTurns"; readonly threadId: string }
  /** Loading a snapshot into a branch as one base commit, by the snapshot's id. */
  | { readonly type: "ontology.loadSnapshot"; readonly snapshotId: string }
  /** Reading all of production for a snapshot, whoever it is taken for, by the snapshot's id. */
  | { readonly type: "ontology.exportSnapshot"; readonly snapshotId: string }
  /** Applying the ontology migrations of one run, by the run's id. */
  | { readonly type: "ontology.migrate"; readonly runId: string }

/** Workload currently executing. This is provenance and never grants authority by itself. */
export type ExecutionExecutor =
  | { readonly type: "request"; readonly requestId: string }
  | {
      readonly type: "primitive"
      readonly kind: TrustedPrimitiveKind
      readonly id: string
      readonly runId: string
    }
  | { readonly type: "agent"; readonly actorId?: string; readonly runId: string }
  | { readonly type: "kernel"; readonly operation: KernelOperation }
  /** A script someone ran with `sixb run`. */
  | { readonly type: "script"; readonly runId: string }

/**
 * Occurrence that directly triggered an execution.
 *
 * An `execution` source is the single logical parent of a nested execution.
 */
export type ExecutionSource =
  | { readonly type: "ontologyCommit"; readonly commitId: string }
  | { readonly type: "http"; readonly requestId: string }
  | { readonly type: "webhook"; readonly deliveryId: string }
  | { readonly type: "schedule"; readonly eventId: string }
  | { readonly type: "event"; readonly eventId: string }
  | { readonly type: "datasetVersion"; readonly datasetId: string; readonly versionId: string }
  | { readonly type: "execution"; readonly executionId: string }
  /** The script file, relative to the project, that `sixb run` ran. */
  | { readonly type: "script"; readonly path: string }

/** Immutable provenance for one request, primitive run, agent run, kernel operation, or script. */
export interface ExecutionContext {
  readonly id: string
  readonly projectId: string
  readonly requestedBy?: AuthorizablePrincipal
  readonly executor: ExecutionExecutor
  readonly source: ExecutionSource
  readonly correlationId: string
}

/** Durable descriptor used to rebuild authority. A reference is never authoritative by itself. */
export type AuthorizationRef =
  | {
      readonly type: "principal"
      readonly principal: AuthorizablePrincipal
      readonly credential?:
        | { readonly type: "session"; readonly id: string }
        | { readonly type: "accessToken"; readonly id: string }
    }
  | { readonly type: "trustedPrimitive"; readonly primitive: TrustedPrimitiveRef }
  | { readonly type: "delegated"; readonly delegation: SharedAccessDelegationRef }
  | { readonly type: "kernel"; readonly operation: KernelOperation }
  /** Unrestricted: whoever runs a script already holds the project's storage credentials. */
  | { readonly type: "script"; readonly runId: string }
  | { readonly type: "disabled" }

class RuntimeAuthorizationCapability {
  readonly #runtimeAuthorization = true

  private constructor() {}

  static create(): RuntimeAuthorizationCapability {
    const capability = new RuntimeAuthorizationCapability()
    Object.freeze(capability)
    return capability
  }

  static is(value: unknown): value is RuntimeAuthorizationCapability {
    return typeof value === "object" && value !== null && #runtimeAuthorization in value
  }
}

/**
 * Opaque, process-local authority.
 *
 * The private class makes it nominal in TypeScript; Core registry membership makes it authoritative
 * at runtime. The capability itself is never persisted.
 */
export type RuntimeAuthorization = RuntimeAuthorizationCapability

/** Execution provenance paired with the process-local authority that permits its operations. */
export interface ExecutionScope {
  readonly execution: ExecutionContext
  readonly authorization: RuntimeAuthorization
}

/** Internal constructor; the package root exports only the opaque type. */
export function createRuntimeAuthorizationCapability(): RuntimeAuthorization {
  return RuntimeAuthorizationCapability.create()
}

/** Internal runtime guard; registry membership remains the source of authority. */
export function isRuntimeAuthorizationCapability(value: unknown): value is RuntimeAuthorization {
  return RuntimeAuthorizationCapability.is(value)
}
