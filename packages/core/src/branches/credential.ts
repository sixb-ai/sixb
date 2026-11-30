import { createHash, randomBytes } from "node:crypto"
import { isAllowed } from "../authorization/decision"
import { emptyGrantSets } from "../authorization/grant-kinds"
import { resolveAuthorizationContext } from "../authorization/resolve"
import type { AuthorizationContext } from "../authorization/types"
import { isUnreceivedCopy, LAKE_SLICE_KEEP_MS } from "../datasets/lake-slices"
import type { SecurityDefinitionCatalog } from "../security/registry"
import type { LakeSliceCredentialMinter, LakeSliceRecord, Storage } from "../storage"

/**
 * A branch's credential in production. A branch's runtime holds this, never its developer's own
 * session: it reads what the branch's copy holds, all of production's data, only where the branch
 * needs it, the files of its objects and its lake slice. It lives as long as the slice, while the
 * person who took the copy may still copy production to a branch, and until the session or access
 * token the copy was taken with is signed out or revoked. Any other route refuses it.
 */
export const BRANCH_CREDENTIAL_PREFIX = "sixb_branch_"

export function newBranchCredential(): { readonly credential: string; readonly hash: string } {
  const credential = `${BRANCH_CREDENTIAL_PREFIX}${randomBytes(32).toString("base64url")}`
  return { credential, hash: branchCredentialHash(credential) }
}

export function branchCredentialHash(credential: string): string {
  return createHash("sha256").update(credential).digest("hex")
}

/**
 * The routes a branch credential reaches: its objects' files, its lake token, and its slice.
 */
const BRANCH_CREDENTIAL_ROUTES: readonly (readonly [string, RegExp])[] = [
  ["GET", /^\/api\/objects\/[^/]+\/[^/]+\/files\/content$/],
  ["HEAD", /^\/api\/objects\/[^/]+\/[^/]+\/files\/content$/],
  ["POST", /^\/api\/branches\/lake-token$/],
  ["DELETE", /^\/api\/branches\/slices\/[^/]+$/],
]

export function isBranchCredentialRoute(method: string, pathname: string): boolean {
  return BRANCH_CREDENTIAL_ROUTES.some(
    ([allowed, pattern]) => allowed === method.toUpperCase() && pattern.test(pathname)
  )
}

/** Releasing a slice reads nothing: its credential may, whatever its person may still read. */
export function isBranchSliceRelease(method: string, pathname: string): boolean {
  return method.toUpperCase() === "DELETE" && /^\/api\/branches\/slices\/[^/]+$/.test(pathname)
}

/** The slice a branch credential belongs to, live or not, whoever its person is now. */
export async function branchCredentialSlice(
  host: BranchCredentialHost,
  credential: string
): Promise<LakeSliceRecord | null> {
  if (!host.storage.lakeSlices || !credential.startsWith(BRANCH_CREDENTIAL_PREFIX)) return null
  return host.storage.lakeSlices.findByCredentialHash({
    projectId: host.id,
    credentialHash: branchCredentialHash(credential),
  })
}

export interface BranchCredentialHost {
  readonly id: string
  readonly storage: Pick<Storage, "lakeSlices" | "auth">
  readonly definitions: {
    readonly security: Pick<SecurityDefinitionCatalog, "listResolvedRoles" | "listMarkings">
    readonly ontology: { listObjectTypes(): readonly { readonly id: string }[] }
  }
}

export interface AuthorizedBranchCredential {
  readonly slice: LakeSliceRecord
  /**
   * The person who took the copy, reading what it holds: every object type, every marked
   * property, and nothing else. Its requests run as them on the credential's routes alone.
   */
  readonly reader: AuthorizationContext
}

/**
 * The slice a branch credential reads, and how, or null: a credential of no live slice, of a
 * session signed out or a token revoked since it was minted, or of a person no longer active or
 * no longer holding `can.manage(project.source)` reads nothing. That person is the copy's, checked
 * with their groups now and no more than the copy was taken with, and the one who minted the
 * credential, such as someone who attached the branch to their machine, checked with the groups
 * their session or token acts in. What it reads is not narrowed to their own reads: the copy holds
 * all of production's data.
 */
export async function authorizeBranchCredential(
  host: BranchCredentialHost,
  credential: string,
  now = new Date()
): Promise<AuthorizedBranchCredential | null> {
  const slices = host.storage.lakeSlices
  const auth = host.storage.auth
  if (!slices || !auth || !credential.startsWith(BRANCH_CREDENTIAL_PREFIX)) return null

  const slice = await slices.findByCredentialHash({
    projectId: host.id,
    credentialHash: branchCredentialHash(credential),
  })
  if (!slice) return null
  const liveUntil = (slice.lastTokenExpiresAt ?? slice.createdAt).getTime() + LAKE_SLICE_KEEP_MS
  if (liveUntil <= now.getTime() || isUnreceivedCopy(slice, now)) return null

  const minter = slice.credentialMintedBy
    ? await mintedBy(auth, host.id, slice.credentialMintedBy)
    : null
  if (minter === "withdrawn") return null

  if (!(await mayCopy(host, auth, slice.userId, slice.credentialGroupIds))) return null
  if (minter && !(await mayCopy(host, auth, minter.userId, minter.groupIds))) return null

  return { slice, reader: copyReader(host, slice.userId) }
}

/**
 * Whether a person may still copy production to a branch: active, and holding
 * `can.manage(project.source)` through their groups now, within `groupIds` when given.
 */
async function mayCopy(
  host: BranchCredentialHost,
  auth: NonNullable<Storage["auth"]>,
  userId: string,
  groupIds: readonly string[] | undefined
): Promise<boolean> {
  const user = await auth.users.getById({ projectId: host.id, id: userId })
  if (!user || user.status !== "active") return false

  const memberships = await auth.groupMemberships.listForUser({ projectId: host.id, userId })
  const within = groupIds && new Set(groupIds)
  const person = resolveAuthorizationContext({
    principal: { type: "user", id: userId },
    groupIds: memberships
      .map((membership) => membership.groupId)
      .filter((groupId) => !within || within.has(groupId)),
    roles: host.definitions.security.listResolvedRoles(),
  })
  return isAllowed(person, { kind: "source.manage" })
}

/**
 * The copy's person reading every object and every declared marking's property: production's
 * object files, now, as a branch's copy holds such objects. Its requests reach the credential's
 * routes alone.
 */
function copyReader(host: BranchCredentialHost, userId: string): AuthorizationContext {
  const grants = emptyGrantSets()
  for (const objectType of host.definitions.ontology.listObjectTypes()) {
    grants["view:object"].add(objectType.id)
  }

  return {
    principal: { type: "user", id: userId },
    groupIds: [],
    roleIds: [],
    grants,
    clearances: new Set(host.definitions.security.listMarkings().map((marking) => marking.id)),
  }
}

/**
 * The person a credential was minted by, and the groups their token acts in, or `withdrawn` once
 * the session was signed out or the token revoked: revoking a leaked token must stop what it
 * minted. Expiring or renewing does not: a branch outlives the CLI's session, which renews, and a
 * token's natural end.
 */
async function mintedBy(
  auth: NonNullable<Storage["auth"]>,
  projectId: string,
  minter: LakeSliceCredentialMinter
): Promise<
  { readonly userId: string; readonly groupIds: readonly string[] | undefined } | "withdrawn"
> {
  if (minter.type === "session") {
    const session = await auth.sessions.getById({ projectId, id: minter.id })
    if (!session || session.revokedAt != null) return "withdrawn"
    return { userId: session.userId, groupIds: undefined }
  }

  const token = await auth.accessTokens.getById({ projectId, id: minter.id })
  if (!token || token.revokedAt != null || token.subject.type !== "user") return "withdrawn"
  return { userId: token.subject.id, groupIds: token.groupIds }
}
