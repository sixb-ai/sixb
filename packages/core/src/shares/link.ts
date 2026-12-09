import { randomInt } from "node:crypto"

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

/**
 * A link's secret: 22 base62 characters, 131 bits. It is the whole link after its origin: it finds
 * its grant, by its SHA-256, and proves its holder may use it. Base62 never holds `_`, so a secret
 * is never mistaken for a grant id in a path.
 */
export const SHARE_LINK_SECRET_PATTERN = /^[0-9A-Za-z]{22}$/

export function createShareLinkSecret(): string {
  return randomBase62(22)
}

/** Short, since it shows in the address bar of an open link. Unique per project; issue retries. */
export function createShareGrantId(): string {
  return `shr_${randomBase62(8)}`
}

function randomBase62(length: number): string {
  let value = ""
  for (let index = 0; index < length; index += 1) value += BASE62[randomInt(BASE62.length)]
  return value
}
