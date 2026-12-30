import type { StoredLogLine } from "../../logging/types"
import { LogCounter } from "./count"
import { type LogBounds, logPage, logPageStart } from "./page"
import { LOG_CURSORS } from "./rows"
import { LogSearch } from "./search"
import type {
  AppendLogsInput,
  CountLogsInput,
  LogCount,
  LogCursor,
  LogFilter,
  LogPage,
  LogStorage,
  ReadLogsInput,
  TailLogsInput,
  TrimLogsInput,
} from "./types"

interface StoredLine {
  readonly position: number
  readonly line: StoredLogLine
  readonly bytes: number
  readonly loggedAt: number
}

/** One project's lines, whose places follow one another. */
interface ProjectLogs {
  lines: StoredLine[]
  end: number
}

export class InMemoryLogStorage implements LogStorage {
  private readonly projects = new Map<string, ProjectLogs>()

  async append(input: AppendLogsInput): Promise<void> {
    const logs = this.logs(input.projectId)
    const loggedAt = Date.now()

    for (const record of input.lines) {
      const position = ++logs.end
      logs.lines.push({
        position,
        line: { ...structuredClone(record), cursor: LOG_CURSORS.format(position) },
        bytes: Buffer.byteLength(JSON.stringify(record)),
        loggedAt,
      })
    }
  }

  async read(input: ReadLogsInput): Promise<LogPage> {
    const { lines, bounds } = this.kept(input.projectId)
    const after = logPageStart(input.after, bounds.trimmed, bounds)
    const wanted = matcher(input)

    const matches: StoredLogLine[] = []
    for (let index = after - bounds.trimmed; index < lines.length; index += 1) {
      if (matches.length > input.limit) break
      if (wanted(lines[index]!)) matches.push(structuredClone(lines[index]!.line))
    }
    return logPage("forward", matches, { limit: input.limit, bounds })
  }

  async tail(input: TailLogsInput): Promise<LogPage> {
    const { lines, bounds } = this.kept(input.projectId)
    const before = logPageStart(input.before, bounds.end + 1, bounds)
    const wanted = matcher(input)

    const matches: StoredLogLine[] = []
    for (let index = before - bounds.trimmed - 2; index >= 0; index -= 1) {
      if (matches.length > input.limit) break
      if (wanted(lines[index]!)) matches.push(structuredClone(lines[index]!.line))
    }
    return logPage("backward", matches, { limit: input.limit, bounds })
  }

  async end(input: { readonly projectId: string }): Promise<LogCursor> {
    return LOG_CURSORS.format(this.kept(input.projectId).bounds.end)
  }

  async count(input: CountLogsInput): Promise<readonly LogCount[]> {
    const counter = new LogCounter(input)
    for (const stored of this.kept(input.projectId).lines.filter(matcher(input))) {
      counter.add(stored.loggedAt, stored.line.level)
    }
    return counter.result()
  }

  async trim(input: TrimLogsInput): Promise<number> {
    const logs = this.logs(input.projectId)
    const oldest = Date.now() - input.maxAgeMs

    // From the newest: the first line past a limit goes, and every older one with it.
    let removed = logs.lines.length
    for (let newerBytes = 0; removed > 0; removed -= 1) {
      const { bytes, loggedAt } = logs.lines[removed - 1]!
      const newer = logs.lines.length - removed
      if (loggedAt < oldest || newer >= input.maxLines || newerBytes >= input.maxBytes) break
      newerBytes += bytes
    }

    logs.lines = logs.lines.slice(removed)
    return removed
  }

  private kept(projectId: string): {
    readonly lines: readonly StoredLine[]
    readonly bounds: LogBounds
  } {
    const { lines, end } = this.projects.get(projectId) ?? { lines: [], end: 0 }
    return { lines, bounds: { trimmed: end - lines.length, end } }
  }

  private logs(projectId: string): ProjectLogs {
    const held = this.projects.get(projectId)
    if (held) return held

    const logs: ProjectLogs = { lines: [], end: 0 }
    this.projects.set(projectId, logs)
    return logs
  }
}

function matcher(filter: LogFilter): (stored: StoredLine) => boolean {
  const search = filter.search ? new LogSearch(filter.search) : undefined

  return ({ line, loggedAt }) => {
    const { run } = line.context
    if (filter.run && (run.kind !== filter.run.kind || run.id !== filter.run.id)) return false
    if (filter.kinds && !filter.kinds.includes(run.kind)) return false
    if (filter.levels && !filter.levels.includes(line.level)) return false
    if (filter.from && loggedAt < filter.from.getTime()) return false
    if (filter.to && loggedAt >= filter.to.getTime()) return false
    return !search || search.finds(line)
  }
}
