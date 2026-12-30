/**
 * An escape in JSON text. `jsonb` refuses two kinds: a NUL, and half of a surrogate pair, which
 * `JSON.stringify` escapes only when its other half is missing. Any other is matched to be stepped
 * over, so an escaped backslash before `u0000` is not read as one.
 */
const ESCAPE = /\\(?:(u0000|ud[89a-f][0-9a-f]{2})|.)/g

/**
 * A value as JSON text `jsonb` accepts: `�` stands for each character it cannot hold, and the rest
 * is unchanged. For text nobody chose, as what a command printed, whose loss would take everything
 * written with it.
 */
export function jsonbText(value: unknown): string {
  return replaceUnstorable(JSON.stringify(value))
}

/** {@link jsonbText}, for a value already serialized. */
export function replaceUnstorable(json: string): string {
  return json.replace(ESCAPE, (escaped, unstorable) => (unstorable ? "\ufffd" : escaped))
}
