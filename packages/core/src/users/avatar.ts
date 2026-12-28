import type { UserRecord } from "../storage"

/**
 * A member's picture is a URL their identity provider or they gave, or a picture they uploaded. An
 * uploaded one is stored as the path of the route that serves it, `/api/avatars/<user>/<file>`, so
 * it outlives a change of domain and a branch serves its own copy. Readers get it as a full URL.
 *
 * The file is named by the picture's SHA-256: a new picture has a new URL, so a browser can keep
 * the ones it loaded, and nobody can guess the URL without the picture.
 */

/** Path prefix of the public route that serves uploaded pictures. */
export const AVATAR_ROUTE_PREFIX = "/api/avatars/"

const AVATAR_FILE_EXTENSION = ".webp"

/** What a member who uploaded a picture stores as their `avatarUrl`. */
export function uploadedAvatarPath(userId: string, digestHex: string): string {
  return `${AVATAR_ROUTE_PREFIX}${encodeURIComponent(userId)}/${digestHex}${AVATAR_FILE_EXTENSION}`
}

/** The SHA-256 a served file name stands for, or `null` when it is no picture's. */
export function avatarFileDigestHex(fileName: string): string | null {
  return /^([0-9a-f]{64})\.webp$/.exec(fileName)?.[1] ?? null
}

/**
 * The URL that shows the member's picture. Without a public origin, as in a test host, an uploaded
 * one stays a path, which pages of the API's own origin still load.
 */
export function avatarUrlOf(
  user: Pick<UserRecord, "avatarUrl">,
  apiPublicOrigin: string | undefined
): string | undefined {
  const { avatarUrl } = user
  if (avatarUrl === undefined || apiPublicOrigin === undefined) return avatarUrl
  if (!avatarUrl.startsWith(AVATAR_ROUTE_PREFIX)) return avatarUrl

  return new URL(avatarUrl, apiPublicOrigin).href
}
