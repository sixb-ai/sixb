import type { ShareGrantRecord, Storage } from "../storage"
import { shareGrantExpired } from "../storage/share-grants/record"

/**
 * The grant while it holds: not revoked, not expired, and for a link to an artifact, while the
 * artifact's owner, whose link it is, is still an active member of the project. Opening a link and
 * listing the links someone may copy both ask this, so a link is never shown as on while it opens
 * nothing.
 */
export async function holdingShareGrant(
  storage: Pick<Storage, "auth">,
  grant: ShareGrantRecord | null | undefined,
  now: Date
): Promise<ShareGrantRecord | null> {
  if (!grant || grant.revokedAt !== undefined || shareGrantExpired(grant, now)) return null
  if (!("artifactId" in grant.target) || !storage.auth) return grant

  const at = { projectId: grant.projectId, id: grant.issuedBy.id }
  const owner =
    grant.issuedBy.type === "user"
      ? await storage.auth.users.getById(at)
      : await storage.auth.serviceAccounts.getById(at)
  return owner?.status === "active" ? grant : null
}
