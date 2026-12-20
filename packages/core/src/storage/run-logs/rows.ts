import { isLogRecord, type LogRecord, type StoredLogLine } from "../../logging/types"
import { CursorFormat } from "../cursor"

/** A line's place is one number, whatever the storage. */
export const LOG_CURSORS = new CursorFormat("l1")

/** How a SQL storage holds a line: as JSON text, beside what a read filters by. */
export interface LogLineRow {
  readonly level: string
  readonly runKind: string
  readonly runId: string
  readonly line: string
  readonly bytes: number
}

export function logLineRow(record: LogRecord): LogLineRow {
  const line = JSON.stringify(record)

  return {
    level: record.level,
    runKind: record.context.run.kind,
    runId: record.context.run.id,
    line,
    bytes: Buffer.byteLength(line),
  }
}

export function parseLogLine(line: string, position: number): StoredLogLine {
  const cursor = LOG_CURSORS.format(position)
  const record: unknown = JSON.parse(line)
  if (!isLogRecord(record)) throw new Error(`[Sixb] What is stored at '${cursor}' is no log line.`)

  return { ...record, cursor }
}
