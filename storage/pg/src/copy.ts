import { once } from "node:events"
import { finished } from "node:stream/promises"
import type { SQLClient } from "./pg-client"

/** Rows a `COPY` sends at most, as text: one costs a round trip and a statement start. */
export const COPY_BATCH_BYTES = 8 * 1024 * 1024

/**
 * One `COPY … FROM STDIN`, settled by what the server answers.
 *
 * postgres.js finishes the stream once the server has accepted the copy, and destroys it with the
 * server's error when it refused a row. That error is listened for from the start: a stream error
 * nobody listens for is thrown out of the whole process.
 */
export async function copyIn(
  sql: SQLClient,
  statement: string,
  chunks: readonly (string | Uint8Array)[]
): Promise<void> {
  const stream = await sql.unsafe(statement).writable()
  const accepted = finished(stream)
  // Handled here; `await accepted` below still throws its error.
  accepted.catch(() => {})
  try {
    for (const chunk of chunks) {
      if (!stream.write(chunk)) await once(stream, "drain")
    }
    stream.end()
    await accepted
  } catch (error) {
    throw new Error(
      `[SixbPg] PostgreSQL refused a row (${statement.split(" (")[0]}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
}

/** A value in COPY's text format: backslash, tab, newline and carriage return escaped. */
export function copyText(value: string): string {
  if (!/[\\\t\n\r]/.test(value)) return value
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\t/g, "\\t")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
}
