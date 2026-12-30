import type { SixbLogLine } from "@sixb/client/logs"

export type LogKind = SixbLogLine["context"]["run"]["kind"]

/** Lines one run wrote one after another with the same message, as one row. */
export interface LineGroup {
  /** The same whatever the newer end of the row gains. */
  readonly key: string
  /** In the order they are listed. */
  readonly lines: readonly [SixbLogLine, ...SixbLogLine[]]
  /** Its first line follows one of another run, so it says which run this is. */
  readonly newRun: boolean
}

/**
 * Lines as rows. A row that is the same as in `previous` is that very object, so a list draws only
 * the rows a new line changed.
 */
export function groupLines(
  lines: readonly SixbLogLine[],
  order: "newest first" | "oldest first",
  previous: readonly LineGroup[] = []
): readonly LineGroup[] {
  const groups: [SixbLogLine, ...SixbLogLine[]][] = []
  for (const line of lines) {
    const group = groups.at(-1)
    const before = group?.[0]
    if (
      group &&
      before &&
      isSameRun(before, line) &&
      before.message === line.message &&
      before.level === line.level
    ) {
      group.push(line)
    } else {
      groups.push([line])
    }
  }

  const known = new Map(previous.map((group) => [group.key, group]))
  return groups.map((group, index) => {
    const oldest = order === "newest first" ? group.at(-1) : group[0]
    const before = groups[index - 1]?.[0]
    const key = (oldest ?? group[0]).cursor
    const newRun = !before || !isSameRun(before, group[0])
    // A row's lines are one stretch of the logs: its two ends say which.
    const same = known.get(key)
    return same?.newRun === newRun &&
      same.lines.length === group.length &&
      same.lines[0].cursor === group[0].cursor
      ? same
      : { key, lines: group, newRun }
  })
}

function isSameRun(a: SixbLogLine, b: SixbLogLine): boolean {
  return a.context.run.kind === b.context.run.kind && a.context.run.id === b.context.run.id
}

const LONGEST_VALUE = 120

/**
 * What a row says beside its message: the values its lines share, and how the others differ, as
 * `ada +2` or `1–4`. Zero, false and nothing are left out: a panel has them.
 */
export function groupFields(
  lines: readonly SixbLogLine[]
): readonly { readonly name: string; readonly value: string }[] {
  const names = new Set(lines.flatMap((line) => Object.keys(lineFields(line))))

  return Array.from(names).flatMap((name) => {
    const values = lines.map((line) => lineFields(line)[name]).filter(saysSomething)
    const texts = Array.from(new Set(values.map((value) => valueText(value))))
    const [first] = texts
    if (first === undefined) return []
    if (texts.length === 1) return [{ name, value: first.slice(0, LONGEST_VALUE) }]

    const numbers = values.filter((value) => typeof value === "number")
    return numbers.length === values.length
      ? [{ name, value: `${Math.min(...numbers)}–${Math.max(...numbers)}` }]
      : [{ name, value: `${first.slice(0, LONGEST_VALUE)} +${texts.length - 1}` }]
  })
}

function saysSomething(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== ""
}

/** A field's value as text. `pretty` spreads an object over lines. */
export function valueText(value: unknown, pretty = false): string {
  if (typeof value === "string") return value
  return JSON.stringify(value, null, pretty ? 2 : undefined) ?? String(value)
}

/** The fields of a line but the error it recorded, which `lineError` reads. */
export function lineFields({ fields }: SixbLogLine): Readonly<Record<string, unknown>> {
  if (!fields || errorOf(fields) === undefined) return fields ?? {}
  const { error: _error, ...rest } = fields
  return rest
}

interface LineError {
  readonly name?: string
  /** The code of a failed run's error. */
  readonly code?: string
  /** What the error said, where the line says something else. */
  readonly message?: string
  readonly stack: readonly StackFrame[]
}

/** The error a line recorded: the one thrown, or one its writer passed as `error`. */
export function lineError({ message, fields }: SixbLogLine): LineError | undefined {
  const error = errorOf(fields)
  if (!error) return undefined
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined)
  const said = text(error.message)
  return {
    name: text(error.name),
    code: text(error.code),
    message: said === message ? undefined : said,
    stack: stackFrames(text(error.stack) ?? ""),
  }
}

/** Whether this is the line a run's failure is, which is the last one it writes. */
export function isRunFailure(line: SixbLogLine): boolean {
  return line.level === "error" && lineError(line)?.code !== undefined
}

function errorOf(fields: SixbLogLine["fields"]): Record<string, unknown> | undefined {
  const error = fields?.error
  return typeof error === "object" &&
    error !== null &&
    !Array.isArray(error) &&
    ("stack" in error || "name" in error)
    ? error
    : undefined
}

interface StackFrame {
  /** Absent for a call outside any function. */
  readonly call?: string
  /** Its last folders and line: `mercury/src/client.ts:64`. */
  readonly place: string
  readonly path: string
}

const FRAME = /^\s*at (?:(.+?) \()?(.+?):(\d+)(?::\d+)?\)?$/

function stackFrames(stack: string): readonly StackFrame[] {
  return stack.split("\n").flatMap((line) => {
    const [, call, path, number] = FRAME.exec(line) ?? []
    if (!path) return []
    return [
      {
        call: call?.replace(/^async /, ""),
        place: `${path.split("/").slice(-3).join("/")}:${number}`,
        path: `${path}:${number}`,
      },
    ]
  })
}

/** Where a line is, for an address: its run, and its place in the logs. */
export function lineId({ context: { run }, cursor }: SixbLogLine): string {
  return `${run.kind}:${run.id}:${cursor}`
}

interface LineAddress {
  readonly kind: string
  readonly runId: string
  readonly cursor: string
}

/** Reads `lineId` back. A run's id can hold colons. */
export function parseLineId(id: string | undefined): LineAddress | undefined {
  const [, kind, runId, cursor] = /^([^:]+):(.+):([^:]+)$/.exec(id ?? "") ?? []
  return kind && runId && cursor ? { kind, runId, cursor } : undefined
}
