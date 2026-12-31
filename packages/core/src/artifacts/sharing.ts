import { principalsEqual } from "../auth"
import type { AuthorizationContext } from "../authorization"
import { userReferenceProblem } from "../ontology/user-ref"
import type { SixbRuntimeContext } from "../runtime/types"
import type { SecurityDefinitionCatalog } from "../security"
import type {
  ArtifactAccessEntry,
  ArtifactAccessPrincipal,
  ArtifactAccessRole,
  ArtifactRecord,
} from "../storage/artifacts/types"
import type { ArtifactAccess, DirectAccess } from "./access"
import { ArtifactRequestError } from "./errors"
import { ARTIFACT_SHARING_LIMIT } from "./limits"

/**
 * Whom to share an artifact with: a user, by id or by their account's email, a group, or the
 * project.
 */
export type ArtifactSharePrincipal =
  ArtifactAccessPrincipal | { readonly type: "user"; readonly email: string }

/** One principal to share an artifact with, and as what. */
export interface ArtifactShareEntry {
  readonly principal: ArtifactSharePrincipal
  readonly role: ArtifactAccessRole
}

/** An entry checked: whom it names, by id. */
export interface CheckedShareEntry {
  readonly principal: ArtifactAccessPrincipal
  readonly role: ArtifactAccessRole
}

/**
 * How the caller reaches an artifact through whom its owner shared it with: the most any entry
 * that names them gives. A user is named by their id, by a group they belong to, or as one of
 * everyone in the project; any other principal only by a group.
 */
export function directAccessOf(
  entries: readonly ArtifactAccessEntry[],
  caller: Pick<AuthorizationContext, "principal" | "groupIds">
): DirectAccess {
  let access: DirectAccess = null
  for (const { principal, role } of entries) {
    const names =
      principal.type === "group"
        ? caller.groupIds.includes(principal.id)
        : caller.principal.type === "user" &&
          (principal.type === "project" || principal.id === caller.principal.id)
    if (!names) continue
    if (role === "editor") return "update"
    access = "read"
  }
  return access
}

/**
 * The entries to share an artifact with, checked: members of the project who are not suspended,
 * other than its owner; groups the project defines; each principal once, as a viewer or an editor.
 */
export async function checkShareEntries(input: {
  readonly runtime: SixbRuntimeContext
  readonly security: SecurityDefinitionCatalog | undefined
  readonly artifact: ArtifactRecord
  readonly entries: readonly ArtifactShareEntry[]
}): Promise<readonly CheckedShareEntry[]> {
  const { runtime, artifact, entries } = input
  if (!Array.isArray(entries) || entries.length === 0) {
    throw invalidShare("Name at least one user, group, or the project to share it with.")
  }
  if (entries.length > ARTIFACT_SHARING_LIMIT) {
    throw invalidShare(`Share an artifact with at most ${ARTIFACT_SHARING_LIMIT} entries at once.`)
  }

  const seen = new Set<string>()
  const checked: CheckedShareEntry[] = []
  for (const entry of entries) {
    if (entry?.role !== "viewer" && entry?.role !== "editor") {
      throw invalidShare("Each entry's role is 'viewer' or 'editor'.")
    }
    const principal = await resolvedPrincipal(runtime, entry.principal)

    const key = accessPrincipalKey(principal)
    if (seen.has(key)) throw invalidShare(`${describe(principal)} is named twice; name it once.`)
    seen.add(key)

    if (principal.type === "user") {
      if (principalsEqual(principal, artifact.owner)) {
        throw invalidShare("The artifact's owner already has it; share it with someone else.")
      }
    }
    if (principal.type === "group" && !input.security?.getGroupById(principal.id)) {
      throw invalidShare(`Unknown group '${principal.id}'.`)
    }
    checked.push({ principal, role: entry.role })
  }
  return checked
}

/** Whom an entry names, checked: a user or a group by id, or the project. */
export function shareablePrincipal(value: unknown): ArtifactAccessPrincipal {
  if (typeof value === "object" && value !== null && "type" in value) {
    if (value.type === "project") return { type: "project" }
    if (
      (value.type === "user" || value.type === "group") &&
      "id" in value &&
      typeof value.id === "string" &&
      value.id.length > 0
    ) {
      return { type: value.type, id: value.id }
    }
  }
  throw invalidShare("Name a principal as { type: 'user' | 'group', id } or { type: 'project' }.")
}

/** The entries, once each, with what the artifact already gives others: never past the limit. */
export function assertWithinSharingLimit(
  existing: readonly ArtifactAccessEntry[],
  added: readonly CheckedShareEntry[]
): void {
  const keys = new Set(existing.map((entry) => accessPrincipalKey(entry.principal)))
  for (const entry of added) keys.add(accessPrincipalKey(entry.principal))
  if (keys.size > ARTIFACT_SHARING_LIMIT) {
    throw invalidShare(
      `An artifact is shared with at most ${ARTIFACT_SHARING_LIMIT} users and groups.`
    )
  }
}

/**
 * Refuses anyone but the artifact's owner, who alone decides whom it is shared with: `not_shared`
 * for someone it is not shared with, `not_allowed` for anyone else.
 */
export function assertSharer(artifactId: string, access: ArtifactAccess): void {
  if (access === "owner") return
  if (access === "none") {
    throw new ArtifactRequestError(
      "not_shared",
      `[Sixb] Artifact '${artifactId}' is not shared with you.`
    )
  }
  throw new ArtifactRequestError(
    "not_allowed",
    `[Sixb] Only the owner of artifact '${artifactId}' can change whom it is shared with.`
  )
}

function accessPrincipalKey(principal: ArtifactAccessPrincipal): string {
  return principal.type === "project" ? "project" : `${principal.type}:${principal.id}`
}

function describe(principal: ArtifactAccessPrincipal): string {
  return principal.type === "project"
    ? "The project"
    : `${principal.type === "user" ? "User" : "Group"} '${principal.id}'`
}

/**
 * Whom an entry names, by id: a user, by id or by email, unless they are suspended. Someone who has
 * not signed in yet finds what was shared with them once they do.
 */
async function resolvedPrincipal(
  runtime: SixbRuntimeContext,
  value: unknown
): Promise<ArtifactAccessPrincipal> {
  const email =
    typeof value === "object" && value !== null && "type" in value && value.type === "user"
      ? "email" in value
        ? value.email
        : undefined
      : undefined
  if (email !== undefined && (typeof email !== "string" || email.trim().length === 0)) {
    throw invalidShare("A user named by email needs their email.")
  }

  const principal = email === undefined ? shareablePrincipal(value) : null
  if (principal && principal.type !== "user") return principal

  const auth = runtime.storage.auth
  const named = principal?.id ?? String(email)
  const account = !auth
    ? null
    : principal
      ? await auth.users.getById({ projectId: runtime.projectId, id: principal.id })
      : await auth.users.getByEmail({ projectId: runtime.projectId, email: named.trim() })
  const status = auth ? (account?.status ?? null) : "unverifiable"
  const problem = userReferenceProblem("Sharing", named, status)
  if (problem || !account) {
    throw new ArtifactRequestError("invalid_share", problem ?? `[Sixb] Unknown user '${named}'.`)
  }
  return { type: "user", id: account.id }
}

function invalidShare(message: string): ArtifactRequestError {
  return new ArtifactRequestError("invalid_share", `[Sixb] ${message}`)
}
