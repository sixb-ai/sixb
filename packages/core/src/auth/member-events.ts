import type { EventDraft, PropertyChange, UserProfileUpdatedEvent } from "../events/types"
import type {
  CompleteSignInResult,
  InvitationRecord,
  UserAttributeValue,
  UserRecord,
} from "../storage/auth"
import { userAttributeValuesEqual } from "../storage/auth/user-profile"
import type { UserProfile, UserProfileOf } from "../users/profile"
import type { AuthenticatedUserRequestSession } from "./types"

type ProfileChanges = UserProfileUpdatedEvent["payload"]["changes"]

/**
 * What a completed sign-in tells the project: a new member, or the profile their identity provider
 * changed. A sign-in that changed nothing tells nothing.
 */
export function signInEvents(
  result: CompleteSignInResult,
  profileOf: UserProfileOf
): readonly EventDraft[] {
  const user = profileOf(result.user)

  if (!result.previousUser?.joinedAt) {
    return [
      {
        type: "user.joined",
        payload: {
          user,
          ...(result.invitation ? { invitationId: result.invitation.id } : {}),
        },
        idempotencyKey: `user.joined:${user.id}`,
      },
    ]
  }

  const changes = profileChanges(profileOf(result.previousUser), user)
  if (!hasChanges(changes)) return []

  return [{ type: "user.profile.updated", payload: { user, changes } }]
}

/**
 * Someone's profile changed: `caller` edited it, or server code did when there is none. Saving the
 * values it already had tells nothing.
 */
export function profileUpdatedEvents(
  previousUser: UserRecord,
  updatedUser: UserRecord,
  profileOf: UserProfileOf,
  caller?: AuthenticatedUserRequestSession
): readonly EventDraft[] {
  const user = profileOf(updatedUser)
  const changes = profileChanges(profileOf(previousUser), user)
  if (!hasChanges(changes)) return []

  return [
    {
      type: "user.profile.updated",
      payload: {
        user,
        changes,
        ...(caller === undefined ? {} : { requestedBy: requester(caller) }),
      },
    },
  ]
}

/**
 * A member was suspended or reactivated. Without a caller, no one asked: the identity provider's
 * directory or server code did it, and the event carries no `requestedBy`.
 */
export function statusChangedEvents(
  previousUser: UserRecord,
  user: UserRecord,
  profileOf: UserProfileOf,
  caller?: AuthenticatedUserRequestSession
): readonly EventDraft[] {
  if (previousUser.status === user.status) return []

  return [
    {
      type: user.status === "suspended" ? "user.suspended" : "user.reactivated",
      payload: {
        user: profileOf(user),
        ...(caller === undefined ? {} : { requestedBy: requester(caller) }),
      },
    },
  ]
}

export function invitedEvents(
  caller: AuthenticatedUserRequestSession,
  invitation: InvitationRecord
): readonly EventDraft[] {
  return [
    {
      type: "user.invited",
      payload: {
        invitationId: invitation.id,
        email: invitation.email,
        expiresAt: invitation.expiresAt.toISOString(),
        requestedBy: requester(caller),
      },
    },
  ]
}

function profileChanges(before: UserProfile, after: UserProfile): ProfileChanges {
  const email = fieldChange(before.email, after.email)
  const displayName = fieldChange(before.displayName, after.displayName)
  const avatarUrl = fieldChange(before.avatarUrl, after.avatarUrl)
  const attributes = attributeChanges(before.attributes, after.attributes)

  return {
    ...(email ? { email } : {}),
    ...(displayName ? { displayName } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(attributes ? { attributes } : {}),
  }
}

function attributeChanges(
  before: UserProfile["attributes"],
  after: UserProfile["attributes"]
): ProfileChanges["attributes"] {
  const ids = new Set([...Object.keys(before), ...Object.keys(after)])
  const changes = [...ids].flatMap((id) => {
    const change = fieldChange(before[id], after[id])
    return change ? [[id, change] as const] : []
  })

  return changes.length > 0 ? Object.fromEntries(changes) : undefined
}

function fieldChange<TValue extends UserAttributeValue>(
  before: TValue | undefined,
  after: TValue | undefined
): PropertyChange<TValue> | undefined {
  if (after === undefined) {
    return before === undefined ? undefined : { operation: "cleared", before, after: null }
  }

  if (before === undefined) return { operation: "created", after }
  if (userAttributeValuesEqual(before, after)) return undefined

  return { operation: "updated", before, after }
}

function hasChanges(changes: ProfileChanges): boolean {
  return Object.keys(changes).length > 0
}

// Only the principal: the session behind it is not part of the event.
function requester(caller: AuthenticatedUserRequestSession) {
  return { type: caller.principal.type, id: caller.principal.id }
}
