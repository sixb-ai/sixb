/**
 * Raised when a cursor no longer says what comes after it: what followed was trimmed, or the cursor
 * was not given by this storage. Whoever held it missed something, and reads the current state
 * instead.
 */
export class StorageCursorExpiredError extends Error {
  override readonly name = "StorageCursorExpiredError"

  constructor(
    readonly cursor: string,
    /** The last entry the storage forgot, when the cursor is one of its own. */
    readonly lastTrimmed?: string
  ) {
    super(
      `[Sixb] Cursor '${cursor}' has expired: what came after it may be gone. Read the current state, then continue from the latest cursor.`
    )
  }
}

/**
 * The cursors of one log: its version, then the numbers that place an entry, most significant
 * first. The version names the log and its format, so a cursor kept from another never reads as a
 * place in it.
 */
export class CursorFormat {
  constructor(private readonly version: string) {}

  /** Numbers past what a double holds come as text, as from a database. */
  format(...place: readonly (number | bigint | string)[]): string {
    return [this.version, ...place].join(".")
  }

  /** The `count` numbers of a cursor; one this format did not write is expired. */
  parse(cursor: string, count: number): readonly number[] {
    const [version, ...parts] = cursor.split(".")
    const place = parts.map(Number)
    const valid =
      version === this.version &&
      parts.length === count &&
      parts.every((part, index) => /^\d+$/.test(part) && Number.isSafeInteger(place[index]))
    if (!valid) throw new StorageCursorExpiredError(cursor)

    return place
  }

  /** Throws when entries after `cursor` were trimmed, or when it lies past the log's end. */
  assertHeld(
    cursor: string,
    place: readonly number[],
    log: { readonly trimmed: readonly number[]; readonly end: readonly number[] }
  ): void {
    if (comparePlaces(place, log.trimmed) < 0 || comparePlaces(place, log.end) > 0) {
      throw new StorageCursorExpiredError(cursor, this.format(...log.trimmed))
    }
  }
}

/** Orders two places in a log, most significant number first. */
export function comparePlaces(left: readonly number[], right: readonly number[]): number {
  const differs = left.findIndex((value, index) => value !== right[index])
  return differs === -1 ? 0 : left[differs]! - right[differs]!
}
