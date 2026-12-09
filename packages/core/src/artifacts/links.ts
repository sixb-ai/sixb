import { createHash } from "node:crypto"
import type { Principal } from "../auth"
import { branchRefusals } from "../branch-mode/refusals"
import type { AuthorizablePrincipal } from "../execution/types"
import type { SixbRuntimeContext } from "../runtime/types"
import { holdingShareGrant } from "../shares/grant-holds"
import { createShareGrantId, createShareLinkSecret } from "../shares/link"
import {
  type ShareGrantRecord,
  type ShareGrantStorage,
  ShareGrantStorageError,
  type Storage,
} from "../storage"
import type { ArtifactRecord } from "../storage/artifacts/types"
import { ARTIFACT_LINK_DEFINITION_ID } from "../storage/share-grants/record"
import { ArtifactRequestError } from "./errors"

const MAX_CREATE_ATTEMPTS = 5

/**
 * A link that lets anyone holding it read an artifact, at its latest version and as it changes,
 * until it is revoked. It holds while the artifact's owner, whose link it is, is an active member
 * of the project.
 */
export interface ArtifactLink {
  readonly id: string
  readonly artifactId: string
  /** The artifact's owner, whose link it is, whoever created it. */
  readonly owner: AuthorizablePrincipal
  /**
   * The link's secret: a link is its origin and this. Only whoever may change the artifact is
   * given it, so they can copy the link again.
   */
  readonly secret: string
  readonly createdAt: Date
  readonly revokedAt?: Date
  readonly revokedBy?: Principal
}

/**
 * Creates a link to the artifact, for its owner: a guest who opens it lands on the artifact's
 * page. Refused on a branch whose people sign in through production, as every link is.
 */
export async function createArtifactLink(input: {
  readonly runtime: SixbRuntimeContext
  readonly artifact: ArtifactRecord
  readonly signsInThroughProduction: boolean
}): Promise<ArtifactLink> {
  const { runtime, artifact } = input
  if (runtime.branch && input.signsInThroughProduction) {
    throw branchRefusals.shareLink(runtime.branch)
  }
  const { owner } = artifact
  if (owner.type === "system") {
    throw new ArtifactRequestError(
      "not_allowed",
      `[Sixb] Artifact '${artifact.id}' belongs to no member, so no link can open it.`
    )
  }

  const storage = requireLinkStorage(runtime)
  const createdAt = new Date()
  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
    const secret = createShareLinkSecret()
    try {
      const grant = await storage.create({
        id: createShareGrantId(),
        projectId: runtime.projectId,
        definitionId: ARTIFACT_LINK_DEFINITION_ID,
        target: { artifactId: artifact.id },
        issuedBy: { type: owner.type, id: owner.id },
        authoritySnapshot: {
          version: 1,
          access: { grants: [{ kind: "artifact.read", artifactId: artifact.id }] },
        },
        tokenHash: createHash("sha256").update(secret).digest("hex"),
        linkSecret: secret,
        destinationPath: `/artifacts/${encodeURIComponent(artifact.id)}`,
        createdAt,
      })
      return artifactLink(grant)
    } catch (error) {
      const retry =
        error instanceof ShareGrantStorageError &&
        error.code === "duplicate" &&
        attempt < MAX_CREATE_ATTEMPTS - 1
      if (!retry) throw error
    }
  }
  throw new Error("[Sixb] Could not create a link to the artifact.")
}

/** The artifact's links that hold now, newest first: none once its owner has left the project. */
export async function listArtifactLinks(
  runtime: SixbRuntimeContext,
  artifactId: string
): Promise<ArtifactLink[]> {
  const now = new Date()
  const grants = await listLinkGrants(runtime.storage.shareGrants, runtime.projectId, artifactId)
  const holding = await Promise.all(
    grants.map((grant) => holdingShareGrant(runtime.storage, grant, now))
  )
  return holding.flatMap((grant) => (grant ? [artifactLink(grant)] : []))
}

/** Whether anyone with a link may view the artifact: a link to it opens. */
export async function artifactHasLink(
  storage: Pick<Storage, "auth" | "shareGrants">,
  projectId: string,
  artifactId: string
): Promise<boolean> {
  const now = new Date()
  for (const grant of await listLinkGrants(storage.shareGrants, projectId, artifactId)) {
    if (await holdingShareGrant(storage, grant, now)) return true
  }
  return false
}

/**
 * Revokes every link to the artifact not revoked yet, its owner's departure aside: a deleted
 * artifact's links say so wherever they are listed, even if its owner comes back.
 */
export async function revokeArtifactLinks(
  runtime: SixbRuntimeContext,
  artifactId: string,
  revokedBy: Principal
): Promise<void> {
  const grants = await listLinkGrants(runtime.storage.shareGrants, runtime.projectId, artifactId)
  for (const grant of grants) await revokeArtifactLink(runtime, grant.id, revokedBy)
}

/** The artifact's links neither revoked nor expired, newest first. */
async function listLinkGrants(
  storage: ShareGrantStorage | undefined,
  projectId: string,
  artifactId: string
): Promise<ShareGrantRecord[]> {
  if (!storage) return []

  const grants: ShareGrantRecord[] = []
  for (let offset = 0; ; ) {
    const page = await storage.list({
      projectId,
      definitionId: ARTIFACT_LINK_DEFINITION_ID,
      target: { artifactId },
      now: new Date(),
      offset,
      limit: 200,
    })
    grants.push(...page.grants)
    if (!page.hasMore) return grants
    offset += page.grants.length
  }
}

/** The link to an artifact `linkId` names; `null` for anything else or nothing. */
export async function getArtifactLink(
  runtime: SixbRuntimeContext,
  linkId: string
): Promise<ArtifactLink | null> {
  if (typeof linkId !== "string" || !linkId.trim()) return null
  const grant = await runtime.storage.shareGrants?.getById({
    projectId: runtime.projectId,
    id: linkId,
  })
  return grant && grant.definitionId === ARTIFACT_LINK_DEFINITION_ID ? artifactLink(grant) : null
}

/** Revokes a link to an artifact, keeping its first revocation when it was revoked already. */
export async function revokeArtifactLink(
  runtime: SixbRuntimeContext,
  linkId: string,
  revokedBy: Principal
): Promise<ArtifactLink | null> {
  const grant = await requireLinkStorage(runtime).revoke({
    projectId: runtime.projectId,
    id: linkId,
    revokedAt: new Date(),
    revokedBy,
  })
  return grant ? artifactLink(grant) : null
}

function artifactLink(grant: ShareGrantRecord): ArtifactLink {
  if (!("artifactId" in grant.target) || grant.linkSecret === undefined) {
    throw new Error(`[Sixb] Share grant '${grant.id}' is not a link to an artifact.`)
  }
  return {
    id: grant.id,
    artifactId: grant.target.artifactId,
    owner: { ...grant.issuedBy },
    secret: grant.linkSecret,
    createdAt: new Date(grant.createdAt),
    ...(grant.revokedAt === undefined ? {} : { revokedAt: new Date(grant.revokedAt) }),
    ...(grant.revokedBy === undefined ? {} : { revokedBy: { ...grant.revokedBy } }),
  }
}

function requireLinkStorage(runtime: SixbRuntimeContext): ShareGrantStorage {
  const storage = runtime.storage.shareGrants
  if (!storage) {
    throw new ArtifactRequestError(
      "storage_unavailable",
      "[Sixb] Links to artifacts need storage that keeps shared links."
    )
  }
  return storage
}
