/**
 * The person an action runs for, and the one signed in to an app: the same object, so one rule
 * decides what an action refuses and what its button shows.
 *
 * It is `@sixb/core/current-user` rather than `internal/*` because `@sixb/app` builds the signed-in
 * person with it, in the browser, and the app installs core by a compatible range, which
 * `internal/*` refuses. It is not part of the documented API: a project gets the object from an
 * action's handler or from `useCurrentUser()`.
 */

import type { GroupRef } from "../ontology/group-ref"
import type { UserRef } from "../ontology/user-ref"
import type { GroupReference } from "../security/types"

/** What a property holds, a list or not, and possibly nothing. */
type OneOrMany<T> = T | readonly T[] | null | undefined

/**
 * A person, with what a rule asks about them.
 *
 * It is a `ref.user()` value: store it in a property, or pass it as a parameter. Only `type` and
 * `id` are kept there, as in any copy of it or in its JSON.
 */
export interface CurrentUser {
  readonly type: "user"
  readonly id: string
  readonly email: string
  readonly displayName?: string
  readonly avatarUrl?: string
  readonly groupIds: readonly string[]
  /** Whether they are this user, or one of these. `false` for an empty property. */
  is(user: OneOrMany<UserRef>): boolean
  /**
   * Whether they belong to this group, or to one of these: its definition, its id, or the value of
   * a `ref.group()` property. `false` for an empty property.
   */
  inGroup(group: OneOrMany<GroupReference | GroupRef>): boolean
}

type Profile = Omit<CurrentUser, "type" | "is" | "inGroup">

export function createCurrentUser(profile: Profile): CurrentUser {
  const { id, email, displayName, avatarUrl, groupIds } = profile

  const details: Omit<CurrentUser, "type" | "id"> = {
    email,
    displayName,
    avatarUrl,
    groupIds,
    is: (user) => listOf(user).some((one) => one.id === id),
    inGroup: (group) =>
      listOf(group).some((one) => groupIds.includes(typeof one === "string" ? one : one.id)),
  }

  // Not enumerable, so that wherever a user reference goes, it is exactly `{ type, id }`.
  const user = { type: "user" as const, id }
  for (const [name, value] of Object.entries(details)) {
    Object.defineProperty(user, name, { value })
  }

  return Object.freeze(user) as CurrentUser
}

function listOf<T>(value: OneOrMany<T>): readonly T[] {
  if (value === null || value === undefined) return []

  return Array.isArray(value) ? value : [value as T]
}
