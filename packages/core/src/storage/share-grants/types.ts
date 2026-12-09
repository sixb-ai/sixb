import type { Principal } from "../../auth"
import type { AuthorizablePrincipal } from "../../execution/types"
import type { ObjectRef } from "../../ontology"
import type { ShareAccessPlan } from "../../shares/access-plan"

/** First durable encoding of the exact authority captured when a Share is issued. */
export interface ShareAuthoritySnapshotV1 {
  readonly version: 1
  readonly access: ShareAccessPlan
}

/** Versioned so persisted grants can fail closed when a future encoding is introduced. */
export type ShareAuthoritySnapshot = ShareAuthoritySnapshotV1

/** The artifact a link opens, read at its latest version. */
export interface ShareArtifactTarget {
  readonly artifactId: string
}

/** What a link opens: an object a project's Share definition shows, or an artifact. */
export type ShareGrantTarget = ObjectRef | ShareArtifactTarget

/** Durable audit and authority record for one issued Share link. */
export interface ShareGrantRecord {
  readonly id: string
  readonly projectId: string
  /** A project's Share definition, or `sixb:artifact` for a link to an artifact. */
  readonly definitionId: string
  readonly target: ShareGrantTarget
  /**
   * Who issued it. Their rights never widen the Share; for a link to an artifact it is the
   * artifact's owner, and the link opens only while they are an active member of the project.
   */
  readonly issuedBy: AuthorizablePrincipal
  readonly authoritySnapshot: ShareAuthoritySnapshot
  /** SHA-256 of the canonical authority snapshot. */
  readonly authorityDigest: string
  /** SHA-256 of the link's secret, which finds the grant. */
  readonly tokenHash: string
  /**
   * The secret itself, kept only for a link to an artifact, so whoever may change the artifact can
   * copy its link again. It opens nothing a reader of this row could not already read: the
   * artifact. A link to an object keeps its hash alone.
   */
  readonly linkSecret?: string
  readonly destinationPath: string
  readonly createdAt: Date
  /** Absent for a link that lasts until it is revoked. */
  readonly expiresAt?: Date
  readonly revokedAt?: Date
  readonly revokedBy?: Principal
}

/** Create input omits fields derived by storage or written only by revocation. */
export type CreateShareGrantInput = Omit<
  ShareGrantRecord,
  "authorityDigest" | "revokedAt" | "revokedBy"
>

export interface GetShareGrantByIdInput {
  readonly projectId: string
  readonly id: string
}

export interface GetShareGrantByTokenHashInput {
  readonly projectId: string
  readonly tokenHash: string
}

export interface GetShareGrantsByIdsInput {
  readonly projectId: string
  readonly ids: readonly string[]
}

export interface ListShareGrantsInput {
  readonly projectId: string
  readonly definitionId?: string
  readonly target?: ShareGrantTarget
  readonly includeRevoked?: boolean
  readonly includeExpired?: boolean
  /** Explicit clock keeps expiry semantics deterministic across providers. */
  readonly now: Date
  readonly limit?: number
  readonly offset?: number
}

export interface NormalizedListShareGrantsInput {
  readonly projectId: string
  readonly definitionId?: string
  readonly target?: ShareGrantTarget
  readonly includeRevoked: boolean
  readonly includeExpired: boolean
  readonly now: Date
  readonly limit: number
  readonly offset: number
}

export interface ListShareGrantsResult {
  readonly grants: readonly ShareGrantRecord[]
  /** Matching rows before offset/limit are applied. */
  readonly total: number
  /** True when at least one matching row remains after this page. */
  readonly hasMore: boolean
}

export interface RevokeShareGrantInput {
  readonly projectId: string
  readonly id: string
  readonly revokedAt: Date
  readonly revokedBy: Principal
}

/**
 * Persistence only. Secret generation, verification, and current-definition intersection are
 * Core. Every returned record must be detached from provider state; deeply immutable records also
 * satisfy that isolation contract.
 */
export interface ShareGrantStorage {
  /**
   * Persist a normalized grant, deriving `authorityDigest`. The `(projectId, id)` and
   * `(projectId, tokenHash)` pairs must both be unique; either collision reports `duplicate`.
   */
  create(input: CreateShareGrantInput): Promise<ShareGrantRecord>

  /** Load one project-scoped grant, including expired or revoked grants, or return null. */
  getById(input: GetShareGrantByIdInput): Promise<ShareGrantRecord | null>

  /** Load the project's grant whose link secret hashes to `tokenHash`, or return null. */
  getByTokenHash(input: GetShareGrantByTokenHashInput): Promise<ShareGrantRecord | null>

  /** The grants found, revoked and expired ones included, in first-occurrence input order. */
  getByIds(input: GetShareGrantsByIdsInput): Promise<readonly ShareGrantRecord[]>

  /**
   * List in deterministic `createdAt DESC, id DESC` order. Expired and revoked rows are excluded
   * unless requested; `total` is computed after filtering and before pagination. A root call may
   * be weakly consistent with concurrent writes; callers that need one snapshot use
   * `Storage.transaction`.
   */
  list(input: ListShareGrantsInput): Promise<ListShareGrantsResult>

  /**
   * Atomically preserve the first revocation. Repeating a revocation returns that first record;
   * a missing grant returns null.
   */
  revoke(input: RevokeShareGrantInput): Promise<ShareGrantRecord | null>
}
