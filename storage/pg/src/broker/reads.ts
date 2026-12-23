import type { JsonValue } from "@sixb/core"
import type { BrokerRecord } from "@sixb/core/broker"
import { CursorFormat } from "@sixb/core/internal/storage"
import type { SQL } from "../pg-client"

/** The stream's id, drawn when it was made, then the record's position in it. */
const CURSORS = new CursorFormat("b1")

/** What a stream nobody appended to yet has for an id. */
const NO_STREAM = 0

/** The bytes of the longest stream name: names are indexed, and notified. */
export const MAX_STREAM_NAME = 512

export interface StreamName {
  readonly projectId: string
  readonly streamId: string
}

/** A `broker_records` row. The client returns BIGINT as text. */
export interface BrokerRecordRow {
  readonly stream: string
  readonly position: string
  readonly name: string | null
  readonly key: string | null
  readonly payload: string
  readonly published_at: Date
}

/** Records of a stream, and where it was as they were read. */
export interface StreamPage {
  readonly records: readonly BrokerRecord[]
  /** After the last record looked at, in the direction read. */
  readonly cursor: string
  /** After the newest record, and after the newest one retention discarded. */
  readonly end: string
  readonly floor: string
  readonly hasMore: boolean
}

export type StreamRange =
  | { readonly after?: string | undefined; readonly limit: number }
  | { readonly before: string | undefined; readonly limit: number }

/** A `read_broker_records` row, whose record is null when the page has none. */
type PageRow = { readonly last: string; readonly floor: string; readonly stream: string } & {
  readonly [Column in keyof Omit<BrokerRecordRow, "stream">]: BrokerRecordRow[Column] | null
}

/**
 * One page of a stream: from its oldest record, after a cursor, or backward before one. A cursor
 * whose next records are gone throws `StorageCursorExpiredError`.
 */
export async function readStream(
  sql: SQL,
  { projectId, streamId }: StreamName,
  range: StreamRange
): Promise<StreamPage> {
  const backward = "before" in range
  const cursor = backward ? range.before : range.after
  const [ofStream = NO_STREAM, from = 0] = cursor === undefined ? [] : CURSORS.parse(cursor, 2)
  const start = backward && cursor === undefined ? Number.MAX_SAFE_INTEGER : from
  const rows = await sql<PageRow[]>`
    SELECT * FROM read_broker_records(
      ${projectId}, ${streamId}, ${start}, ${range.limit}, ${backward}
    )
  `
  const [held] = rows
  if (!held) {
    const place = cursor ?? CURSORS.format(NO_STREAM, 0)
    return { records: [], cursor: place, end: place, floor: place, hasMore: false }
  }

  const floor = Number(held.floor)
  const last = Number(held.last)
  const stream = Number(held.stream)
  const at = (position: number) => CURSORS.format(stream, position)
  if (cursor !== undefined && ofStream !== NO_STREAM) {
    // Backward, the record at the cursor must be there for those before it to be.
    const trimmed = [stream, backward ? floor + 1 : floor]
    CURSORS.assertHeld(cursor, [ofStream, from], { trimmed, end: [stream, last] })
  }

  const records = rows.flatMap((row) =>
    row.position === null ? [] : toRecord(streamId, row as BrokerRecordRow)
  )
  const furthest = rows.at(-1)?.position
  const through = furthest ? Number(furthest) : Math.max(from, floor)
  return {
    records,
    cursor: at(through),
    end: at(last),
    floor: at(floor),
    hasMore: backward ? records.length > 0 && through > floor + 1 : through < last,
  }
}

/** Where each stream ends, in one query. A stream that is not there is left out. */
export async function readEnds(
  sql: SQL,
  streams: readonly StreamName[]
): Promise<(StreamName & { readonly end: string })[]> {
  const rows = await sql<{ project_id: string; stream_id: string; id: string; last: string }[]>`
    SELECT project_id, stream_id, id, last FROM broker_streams
    JOIN unnest(
      ${streams.map(({ projectId }) => projectId)}::text[],
      ${streams.map(({ streamId }) => streamId)}::text[]
    ) AS followed (project_id, stream_id) USING (project_id, stream_id)
  `
  return rows.map((row) => ({
    projectId: row.project_id,
    streamId: row.stream_id,
    end: CURSORS.format(row.id, row.last),
  }))
}

export function toRecord(streamId: string, row: BrokerRecordRow): BrokerRecord {
  return {
    streamId,
    cursor: CURSORS.format(row.stream, row.position),
    ...(row.name === null ? {} : { name: row.name }),
    ...(row.key === null ? {} : { key: row.key }),
    payload: JSON.parse(row.payload) as JsonValue,
    publishedAt: row.published_at.toISOString(),
  }
}
