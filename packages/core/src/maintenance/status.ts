import type { MaintenanceHeartbeatRecord, MaintenanceLoopOwner } from "../storage"
import type { OntologyOperationalStatus } from "./types"

const STALE_AFTER_BEATS = 2
const DEGRADED_FAILURE_THRESHOLD = 2

export interface OperationalStatusInput {
  /** What each maintenance loop last wrote. Empty when none ever did. */
  readonly heartbeats: readonly MaintenanceHeartbeatRecord[]
  readonly now: Date
}

/**
 * What an operator should think of the project's upkeep, from durable state alone: this process
 * may run no pass at all. A loop that never beat is `unknown`, because nothing says it runs. An
 * orchestrator's heartbeat decides whenever one exists: an embedded server that beats says nothing
 * about it.
 */
export function operationalStatus(input: OperationalStatusInput): OntologyOperationalStatus {
  const { heartbeats } = input
  const heartbeat = heartbeatOf(heartbeats, "orchestrator") ?? heartbeatOf(heartbeats, "embedded")
  const stale = heartbeat !== undefined && isStale(heartbeat, input.now)

  return {
    status: statusOf(heartbeat, stale),
    maintenance: {
      owner: heartbeat?.owner ?? null,
      beatAt: heartbeat?.beatAt.toISOString() ?? null,
      stale,
      passes: (heartbeat?.passes ?? []).map((pass) => ({
        ...pass,
        lastSucceededAt: pass.lastSucceededAt?.toISOString() ?? null,
      })),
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
  stale: boolean
): OntologyOperationalStatus["status"] {
  if (stale || isFailing(heartbeat)) return "degraded"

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
