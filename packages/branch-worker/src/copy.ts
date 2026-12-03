import { resolveAuthorizationContext, type SixbHostView } from "@sixb/core"
import { isAllowed } from "@sixb/core/internal/authorization"
import { createBranchData, dropBranchData, takeBranchCopySlot } from "@sixb/core/internal/branches"
import type { HostedBranchRecord } from "@sixb/core/storage"

/**
 * A new copy of production for the branch: production's providers drop what the branch held, so
 * what it wrote goes, then branch all of production's data anew (`createBranchData`), a few copies
 * at a time. The branch's runtime opens its providers on it when it starts.
 *
 * The one call open and refresh make. Null when there is no place for the copy yet: its creator
 * copies elsewhere, or the project's places are taken. The branch waits, and its next tick asks
 * again. Otherwise when the copy was taken.
 */
export async function copyBranchData(
  host: SixbHostView,
  branch: HostedBranchRecord,
  /** Throws unless the worker still holds the branch: called before each step of the copy. */
  fence: () => Promise<void>
): Promise<{ readonly takenAt: Date } | null> {
  await assertCreatorMayCopy(host, branch.createdBy)
  const slot = takeBranchCopySlot(host.id, branch.createdBy)
  if ("refused" in slot) return null

  try {
    await fence()
    // Production's servers write when a copy is asked for, on their clocks: a worker's clock a
    // little behind theirs would date this copy before the ask it serves, and copy it again.
    const takenAt = new Date(Math.max(Date.now(), branch.copyRequestedAt.getTime()))

    await dropBranchData(host, branch.name)
    await createBranchData(host, branch.name, fence)

    console.info(
      `[SixbBranchWorker] Branch '${branch.name}': production's data copied for ${branch.createdBy}.`
    )
    return { takenAt }
  } finally {
    slot.release()
  }
}

/**
 * The branch's creator as production knows them now: an active member who may still manage the
 * project's code. A branch takes no new copy for someone who left, or who no longer holds the
 * grant it takes.
 */
async function assertCreatorMayCopy(host: SixbHostView, userId: string): Promise<void> {
  const auth = host.storage.auth
  if (!auth) {
    throw new Error(
      "[SixbBranchWorker] A branch's copy needs storage.auth: it checks that its creator may still copy production."
    )
  }

  const user = await auth.users.getById({ projectId: host.id, id: userId })
  if (!user || user.status !== "active") {
    throw new Error(
      `[SixbBranchWorker] '${userId}' is no longer an active member: their branch takes no new copy.`
    )
  }

  const memberships = await auth.groupMemberships.listForUser({ projectId: host.id, userId })
  const context = resolveAuthorizationContext({
    principal: { type: "user", id: userId },
    groupIds: memberships.map((membership) => membership.groupId),
    roles: host.definitions.security.listResolvedRoles(),
  })
  if (!isAllowed(context, { kind: "source.manage" })) {
    throw new Error(
      `[SixbBranchWorker] '${userId}' may no longer manage the project's code: their branch takes no new copy.`
    )
  }
}
