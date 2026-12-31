import { isUserRef } from "../../ontology/user-ref"
import type {
  UpdateAuthUserProfileInput,
  UserAttributeChanges,
  UserAttributeValue,
  UserRecord,
} from "./types"

/** The fields of a user that profile updates and sign-ins write, all in one statement. */
export type UserProfileFields = Pick<
  UserRecord,
  "email" | "displayName" | "avatarUrl" | "attributes" | "joinedAt"
>

/** Omitted fields stay unchanged, and `null` clears one. */
export interface UserProfileChanges extends Pick<
  UpdateAuthUserProfileInput,
  "email" | "displayName" | "avatarUrl" | "attributes"
> {
  /** When the user signs in. Only the first one counts. */
  readonly signedInAt?: Date
}

/**
 * The fields `changes` leave on `user`, or `null` when they change nothing, so nothing is written.
 *
 * Every storage calls it with the user it holds locked, then writes all the fields: one left out of
 * `changes` keeps what the lock read.
 */
export function changedUserProfile(
  user: UserRecord,
  changes: UserProfileChanges
): UserProfileFields | null {
  const next: UserProfileFields = {
    email: changes.email ?? user.email,
    displayName: changedValue(user.displayName, changes.displayName),
    avatarUrl: changedValue(user.avatarUrl, changes.avatarUrl),
    attributes: applyUserAttributeChanges(user.attributes, changes.attributes),
    joinedAt: user.joinedAt ?? changes.signedInAt,
  }

  const unchanged =
    next.email === user.email &&
    next.displayName === user.displayName &&
    next.avatarUrl === user.avatarUrl &&
    next.joinedAt === user.joinedAt &&
    attributesEqual(next.attributes, user.attributes)

  return unchanged ? null : next
}

/** The attributes `changes` leave: a `null` clears one, and one left out keeps its value. */
export function applyUserAttributeChanges(
  current: UserRecord["attributes"],
  changes: UserAttributeChanges | undefined
): UserRecord["attributes"] {
  if (!changes) return current

  const next = new Map(Object.entries(current))
  for (const [id, value] of Object.entries(changes)) {
    if (value === null) next.delete(id)
    else next.set(id, value)
  }

  return Object.fromEntries(next)
}

export function userAttributeValuesEqual(
  left: UserAttributeValue | undefined,
  right: UserAttributeValue | undefined
): boolean {
  if (isUserRef(left) && isUserRef(right)) return left.id === right.id
  return left === right
}

function attributesEqual(left: UserRecord["attributes"], right: UserRecord["attributes"]): boolean {
  const ids = Object.keys(left)
  return (
    ids.length === Object.keys(right).length &&
    ids.every((id) => userAttributeValuesEqual(left[id], right[id]))
  )
}

function changedValue(
  current: string | undefined,
  change: string | null | undefined
): string | undefined {
  return change === undefined ? current : (change ?? undefined)
}
