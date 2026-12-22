import type { EventReaderLag, MaintenanceHeartbeatRecord, MaintenanceLoopOwner } from "../storage"
import type { OntologyOperationalStatus } from "./types"

const STALE_AFTER_BEATS = 2
const DEGRADED_FAILURE_THRESHOLD = 2

/** A burst takes a moment to read. An event this old means nothing reads, or a target refuses it. */
const LATE_AFTER_MS = 5 * 60_000

export interface OperationalStatusInput {
  /** What each maintenance loop last wrote. Empty when none ever did. */
  readonly heartbeats: readonly MaintenanceHeartbeatRecord[]
  /** What the orchestrator has left of the event log. Null when it has no lane in it. */
  readonly lag: EventReaderLag | null
  readonly now: Date
}

/**
 * What an operator should think of the project's upkeep, from durable state alone: this process
 * may run no pass at all. A loop that never beat is `unknown`, because nothing says it runs. An
 * orchestrator's heartbeat decides whenever one exists: an embedded server that beats says nothing
 * about it.
 */
export function operationalStatus(input: OperationalStatusInput): OntologyOperationalStatus {
  const { heartbeats, lag, now } = input
  const heartbeat = heartbeatOf(heartbeats, "orchestrator") ?? heartbeatOf(heartbeats, "embedded")
  const stale = heartbeat !== undefined && isStale(heartbeat, now)
  const waited = lag?.since ? now.getTime() - lag.since.getTime() : 0
  const late = waited > LATE_AFTER_MS || lag?.missed === true

  return {
    status: statusOf(heartbeat, stale || late),
    maintenance: {
      owner: heartbeat?.owner ?? null,
      beatAt: heartbeat?.beatAt.toISOString() ?? null,
      stale,
      passes: (heartbeat?.passes ?? []).map((pass) => ({
        ...pass,
        lastSucceededAt: pass.lastSucceededAt?.toISOString() ?? null,
      })),
    },
    events: lag && {
      target: lag.lane,
      behind: lag.events,
      since: lag.since?.toISOString() ?? null,
      missed: lag.missed,
      late,
    },
  }
}

function heartbeatOf(
  heartbeats: readonly MaintenanceHeartbeatRecord[],
  owner: MaintenanceLoopOwner
): MaintenanceHeartbeatRecord | undefined {
  return heartbeats.find((heartbeat) => heartbeat.owner === owner)
}

function statusOf(
  heartbeat: MaintenanceHeartbeatRecord | undefined,
  behind: boolean
): OntologyOperationalStatus["status"] {
  if (behind || isFailing(heartbeat)) return "degraded"

  return heartbeat === undefined ? "unknown" : "ok"
}

export function isStale(heartbeat: MaintenanceHeartbeatRecord, now: Date): boolean {
  return now.getTime() - heartbeat.beatAt.getTime() > heartbeat.everyMs * STALE_AFTER_BEATS
}

function isFailing(heartbeat: MaintenanceHeartbeatRecord | undefined): boolean {
  return (heartbeat?.passes ?? []).some(
    (pass) => pass.consecutiveFailures >= DEGRADED_FAILURE_THRESHOLD
  )
}
