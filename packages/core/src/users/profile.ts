import type { UserRecord, UserStatus } from "../storage"
import { readUserAttributes, type UserAttributeCatalog, type UserAttributes } from "./attributes"
import { avatarUrlOf } from "./avatar"

/** A member as the directory shows them. Read from auth storage, never from what a writer stored. */
export interface UserProfile {
  readonly id: string
  readonly email: string
  readonly displayName?: string
  readonly avatarUrl?: string
  /** `pending` until they sign in for the first time. */
  readonly status: UserStatus
  /** What the project's user attributes say about them. One nobody filled in is absent. */
  readonly attributes: UserAttributes
}

/** Turns a stored user into the profile everyone reads. */
export type UserProfileOf = (record: UserRecord) => UserProfile

/**
 * Only the fields the directory shows: no project id, no timestamps, no attribute the project no
 * longer declares. An uploaded picture's URL starts with `apiPublicOrigin`.
 */
export function createUserProfileOf(host: {
  readonly attributes: UserAttributeCatalog
  readonly apiPublicOrigin: () => string | undefined
}): UserProfileOf {
  return (record) => {
    const avatarUrl = avatarUrlOf(record, host.apiPublicOrigin())

    return {
      id: record.id,
      email: record.email,
      ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
      ...(avatarUrl === undefined ? {} : { avatarUrl }),
      status: record.status,
      attributes: readUserAttributes(host.attributes, record.attributes),
    }
  }
}
