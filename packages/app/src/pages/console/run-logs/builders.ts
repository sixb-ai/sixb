import { logs, type LogsBuilder, type RunScopedLogsBuilder } from "@sixb/client/logs"
import type { LogKind } from "./lines"

const builders: Record<LogKind, () => RunScopedLogsBuilder> = {
  sync: () => logs.syncs(),
  pipeline: () => logs.pipelines(),
  projection: () => logs.projections(),
  workflow: () => logs.workflows(),
  action: () => logs.actions(),
  agent: () => logs.agents(),
  webhook: () => logs.webhooks(),
}

/** What logs, in the order the page lists them. */
export const logKinds = [
  "sync",
  "pipeline",
  "projection",
  "workflow",
  "action",
  "agent",
  "webhook",
] as const satisfies readonly LogKind[]

export function isLogKind(value: string | null): value is LogKind {
  return logKinds.some((kind) => kind === value)
}

/** The longest search the server takes. */
export const LONGEST_SEARCH = 200

export function logsOf(kind: LogKind | undefined): LogsBuilder {
  return kind ? builders[kind]() : logs.all()
}

export function runLogs(kind: LogKind, runId: string): LogsBuilder {
  return builders[kind]().run(runId)
}
