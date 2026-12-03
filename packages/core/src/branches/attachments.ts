import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import type { HostedBranchAttachmentRecord, HostedBranchRecord } from "../storage/branches"

/**
 * A person's machine running a branch's code on the branch's data (`sixb dev --branch`). A branch
 * runs one runtime at a time: while a machine holds a lease on it, its sandbox's runtime stops,
 * and it starts again on the last push once the lease ends. README.md, "Attaching a machine".
 */

/**
 * How long a lease lasts unrenewed: a machine that sleeps or loses its network gives the branch
 * back to its sandbox within a minute.
 */
export const BRANCH_ATTACHMENT_LEASE_MS = 60_000

/** How often a machine renews its lease: two renewals may fail before it lapses. */
export const BRANCH_ATTACHMENT_RENEW_MS = 20_000

/** How long a machine waits before asking again while production copies the branch's data. */
export const BRANCH_ATTACH_RETRY_MS = 3_000

/** What every attachment secret starts with: a secret pasted somewhere says what it is. */
export const BRANCH_ATTACHMENT_SECRET_PREFIX = "sixb_attach_"

/**
 * A branch's lease while it lasts, or null: one past its expiry, or revoked by production, holds
 * nothing.
 */
export function liveAttachment(
  branch: Pick<HostedBranchRecord, "attachment">,
  now = Date.now()
): HostedBranchAttachmentRecord | null {
  const attachment = branch.attachment
  return attachment && !attachment.revokedAt && attachment.expiresAt.getTime() > now
    ? attachment
    : null
}

/**
 * A lease production revoked that has not expired, or null. Its machine learns at its next
 * renewal, and may run on the branch's data until then: the branch's data stays as it is, neither
 * dropped nor copied again, until the lease expires or the machine releases it.
 */
export function revokedAttachment(
  branch: Pick<HostedBranchRecord, "attachment">,
  now = Date.now()
): HostedBranchAttachmentRecord | null {
  const attachment = branch.attachment
  return attachment?.revokedAt && attachment.expiresAt.getTime() > now ? attachment : null
}

/** The lease as a refresh, a stop or a delete leaves it: revoked, kept until it expires. */
export function revoked(
  attachment: HostedBranchAttachmentRecord | null,
  now: Date
): HostedBranchAttachmentRecord | null {
  if (!attachment || attachment.revokedAt) return attachment
  return { ...attachment, revokedAt: now }
}

export function newAttachmentSecret(): { readonly secret: string; readonly hash: string } {
  const secret = `${BRANCH_ATTACHMENT_SECRET_PREFIX}${randomBytes(32).toString("base64url")}`
  return { secret, hash: attachmentSecretHash(secret) }
}

function attachmentSecretHash(secret: string): string {
  return createHash("sha256").update(secret).digest("hex")
}

/** Whether `secret` is the attachment's, compared in constant time. */
export function isAttachmentSecret(
  attachment: HostedBranchAttachmentRecord,
  secret: string
): boolean {
  const given = Buffer.from(attachmentSecretHash(secret), "hex")
  const stored = Buffer.from(attachment.secretHash, "hex")
  return given.length === stored.length && timingSafeEqual(given, stored)
}
