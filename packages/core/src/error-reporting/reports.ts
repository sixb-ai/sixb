import { randomUUID } from "node:crypto"
import { captureSixbFailure } from "../errors/internal"
import type { SixbFailure } from "../errors/types"
import type { ActionRunFailure } from "../storage/action-runs"
import type { VectorIndexingFailureCode } from "../storage/ontology/vector-indexing"
import type { ErrorReporter } from "./reporter"
import type { SixbFailedRun } from "./types"

function resolveOccurredAt(occurredAt?: Date | string): string {
  if (occurredAt instanceof Date) return occurredAt.toISOString()
  return occurredAt ?? new Date().toISOString()
}

export type ReportRunFailureInput = SixbFailedRun & {
  readonly projectId: string
  readonly attempt?: number
}

export function reportRunFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportRunFailureInput
): void {
  const occurredAt = input.failure.at
  reporter.report(error, {
    ...input,
    type: "run.failed",
    notificationId: `project:${input.projectId}:run:${input.runKind}:${input.run.runId}:failed:${occurredAt}`,
    occurredAt,
  })
}

export interface ReportActionPhaseFailureInput {
  readonly projectId: string
  readonly actionId: string
  readonly runId: string
  readonly phase: "effects"
  readonly failure: ActionRunFailure<"effects">
}

export function reportActionPhaseFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportActionPhaseFailureInput
): void {
  reporter.report(error, {
    type: "action.phase.failed",
    notificationId: `project:${input.projectId}:action:${input.actionId}:run:${input.runId}:phase:${input.phase}:failed:${input.failure.at}`,
    projectId: input.projectId,
    occurredAt: input.failure.at,
    actionId: input.actionId,
    runId: input.runId,
    phase: input.phase,
    failure: input.failure,
  })
}

export interface ReportEventDeliveryFailureInput {
  readonly projectId: string
  /** Exact durable failure when this delivery was persisted by the ontology outbox. */
  readonly failure?: SixbFailure<"event.delivery_failed">
  /** Event types that never reached subscribers. Payloads must not be passed in. */
  readonly eventTypes: readonly string[]
  readonly occurredAt?: Date | string
  /** Delivery attempts so far. Defaults to 1, which is right for a rejected emit. */
  readonly attempts?: number
  /** Envelope ids, when the events were persisted before delivery failed. */
  readonly eventIds?: readonly string[]
  /**
   * Identity of this loss, used only when nothing was persisted. Defaults to a fresh id; pass one to
   * make a report reproducible in a test.
   */
  readonly occurrenceId?: string
}

/**
 * Report that domain events were lost.
 *
 * Both delivery paths land here: the outbox dispatcher, which has persisted envelope ids and retries,
 * and a rejected `events.emit()`, which has only the types. Reporting must work for both — an earlier
 * version returned early on an empty `eventIds`, which silently dropped exactly the case this exists
 * to surface.
 *
 * Each path keys on the strongest identity it has. The outbox persisted its envelopes, so the ids plus
 * the attempt number name the loss exactly and stay stable if one report is delivered twice. A rejected
 * emit persisted nothing and is always terminal at attempt 1, so the type list alone was its whole
 * correlation — and two schedules losing `schedule.triggered` in the same broker outage are dispatched
 * concurrently, land in the same millisecond, and were therefore one notification. A timestamp does not
 * fix that; an identity does.
 */
export function reportEventDeliveryFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportEventDeliveryFailureInput
): void {
  const occurredAt = input.failure?.at ?? resolveOccurredAt(input.occurredAt)
  const attempts = input.attempts ?? 1
  const eventIds = input.eventIds === undefined ? undefined : [...input.eventIds].sort()
  const eventTypes = [...input.eventTypes]
  const failure =
    input.failure ??
    captureSixbFailure(error, {
      allowedCodes: ["event.delivery_failed"],
      defaultCode: "event.delivery_failed",
      details: {
        attempts,
        eventTypes,
        ...(eventIds === undefined ? {} : { eventIds }),
      },
      at: new Date(occurredAt),
    })
  const firstEventId = eventIds?.[0]
  const occurrence = firstEventId
    ? `events:${firstEventId}:attempt:${attempts}`
    : `emit:${input.occurrenceId ?? randomUUID()}`
  reporter.report(error, {
    type: "event.delivery.failed",
    notificationId: `project:${input.projectId}:event-delivery:${occurrence}`,
    projectId: input.projectId,
    occurredAt,
    failure,
    attempts,
    eventTypes,
    ...(eventIds === undefined ? {} : { eventIds }),
  })
}

export interface ReportRuleEvaluationFailureInput {
  readonly projectId: string
  readonly source: "live" | "reconciliation"
  readonly eventIds?: readonly string[]
  readonly occurredAt?: Date | string
  /** Set when the failure could be attributed to one rule/subject candidate. */
  readonly ruleId?: string
  readonly subject?: { readonly objectTypeId: string; readonly primaryId: string }
}

export function reportRuleEvaluationFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportRuleEvaluationFailureInput
): void {
  const occurredAt = resolveOccurredAt(input.occurredAt)
  const eventIds = [...(input.eventIds ?? [])].sort()
  const failure = captureSixbFailure(error, {
    allowedCodes: ["internal.unexpected"],
    defaultCode: "internal.unexpected",
    details: {
      source: input.source,
      eventIds,
      ...(input.ruleId === undefined ? {} : { ruleId: input.ruleId }),
      ...(input.subject === undefined ? {} : { subject: input.subject }),
    },
    at: new Date(occurredAt),
  })
  // A candidate-level failure keys on the candidate, so two rules failing over the same batch stay
  // two notifications rather than collapsing into one.
  const occurrence =
    input.ruleId && input.subject
      ? `${input.ruleId}:${input.subject.objectTypeId}:${input.subject.primaryId}`
      : (eventIds[0] ?? "current-state")
  reporter.report(error, {
    type: "rule.evaluation.failed",
    notificationId: `project:${input.projectId}:rule-evaluation:${input.source}:${occurrence}:failed:${occurredAt}`,
    projectId: input.projectId,
    occurredAt,
    failure,
    source: input.source,
    eventIds,
    ...(input.ruleId === undefined ? {} : { ruleId: input.ruleId }),
    ...(input.subject === undefined ? {} : { subject: input.subject }),
  })
}

export interface ReportMaintenancePassFailureInput {
  readonly projectId: string
  readonly passId: string
  readonly consecutiveFailures: number
}

export function reportMaintenancePassFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportMaintenancePassFailureInput
): void {
  const occurredAt = resolveOccurredAt()
  reporter.report(error, {
    ...input,
    type: "maintenance.pass.failed",
    notificationId: `project:${input.projectId}:maintenance:${input.passId}:failed:${randomUUID()}`,
    occurredAt,
    failure: captureSixbFailure(error, {
      allowedCodes: ["internal.unexpected"],
      defaultCode: "internal.unexpected",
      details: { passId: input.passId, consecutiveFailures: input.consecutiveFailures },
      at: new Date(occurredAt),
    }),
  })
}

export interface ReportOrchestratorDispatchFailureInput {
  readonly projectId: string
  readonly eventId: string
  readonly eventType: string
  readonly target: string
  readonly attempts: number
  readonly dropped: boolean
}

export function reportOrchestratorDispatchFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportOrchestratorDispatchFailureInput
): void {
  const occurredAt = resolveOccurredAt()
  reporter.report(error, {
    ...input,
    type: "orchestrator.dispatch.failed",
    notificationId: `project:${input.projectId}:dispatch:${input.eventId}:${input.target}:${input.dropped ? "dropped" : "retrying"}`,
    occurredAt,
    failure: captureSixbFailure(error, {
      allowedCodes: ["internal.unexpected"],
      defaultCode: "internal.unexpected",
      details: {
        eventId: input.eventId,
        eventType: input.eventType,
        target: input.target,
        attempts: input.attempts,
        dropped: input.dropped,
      },
      at: new Date(occurredAt),
    }),
  })
}

export interface ReportArtifactLiveWriteFailureInput {
  readonly projectId: string
  readonly artifactId: string
  readonly revision: number
  readonly attempts: number
  readonly occurredAt?: Date | string
  /** Identity of this loss. Defaults to a fresh id; pass one to make a report reproducible. */
  readonly occurrenceId?: string
}

/** Report that changes made to a canvas live were never stored. */
export function reportArtifactLiveWriteFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportArtifactLiveWriteFailureInput
): void {
  const occurredAt = resolveOccurredAt(input.occurredAt)
  const failure = captureSixbFailure(error, {
    allowedCodes: ["storage.unavailable", "internal.unexpected"],
    defaultCode: "internal.unexpected",
    details: { artifactId: input.artifactId, revision: input.revision, attempts: input.attempts },
    at: new Date(occurredAt),
  })

  reporter.report(error, {
    type: "artifact.live_write.failed",
    notificationId: `project:${input.projectId}:artifact:${input.artifactId}:live-write:${input.occurrenceId ?? randomUUID()}`,
    projectId: input.projectId,
    occurredAt,
    failure,
    artifactId: input.artifactId,
    revision: input.revision,
    attempts: input.attempts,
  })
}

export interface ReportVectorIndexingFailureInput {
  readonly projectId: string
  readonly indexingId: string
  readonly failure: SixbFailure<VectorIndexingFailureCode>
  readonly objectTypeId: string
  readonly primaryId: string
  readonly profile: string
}

export function reportVectorIndexingFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportVectorIndexingFailureInput
): void {
  reporter.report(error, {
    ...input,
    type: "vector.indexing.failed",
    occurredAt: input.failure.at,
    notificationId: `vector-indexing:${input.projectId}:${input.indexingId}`,
  })
}

export interface ReportAgentTurnIndexingFailureInput {
  readonly projectId: string
  readonly threadId: string
  readonly revision: number
  /** The embedding configuration it failed for: the same state under another one is another. */
  readonly configuration: string
  readonly failure: SixbFailure<VectorIndexingFailureCode>
}

export function reportAgentTurnIndexingFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportAgentTurnIndexingFailureInput
): void {
  const { configuration, ...context } = input

  reporter.report(error, {
    ...context,
    type: "agent.turn_indexing.failed",
    occurredAt: input.failure.at,
    notificationId: `agent-turn-indexing:${input.projectId}:${input.threadId}:${input.revision}:${configuration}`,
  })
}

export interface ReportLakeRetentionFailureInput {
  readonly projectId: string
  readonly intervalStart: string
  readonly failure: SixbFailure<"internal.unexpected" | "runtime.cancelled">
}

export function reportLakeRetentionFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportLakeRetentionFailureInput
): void {
  reporter.report(error, {
    ...input,
    type: "lake.retention.failed",
    occurredAt: input.failure.at,
    notificationId: `lake-retention:${input.projectId}:${input.intervalStart}`,
  })
}

export interface ReportBranchFailureInput {
  readonly projectId: string
  readonly branch: string
  readonly failure: SixbFailure<"internal.unexpected">
}

export function reportBranchFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportBranchFailureInput
): void {
  reporter.report(error, {
    ...input,
    type: "branch.failed",
    occurredAt: input.failure.at,
    notificationId: `branch:${input.projectId}:${input.branch}:${input.failure.at}`,
  })
}

export interface ReportDatasetIngestFlushFailureInput {
  readonly projectId: string
  readonly datasetId: string
  readonly failure: SixbFailure<"internal.unexpected" | "runtime.cancelled">
  readonly failureStreak: number
  readonly pendingDeliveries: number
  readonly oldestReceivedAt: string | null
  /** What this report is about: the flush that keeps failing, or the delivery none flushed. */
  readonly subject: string
}

export function reportDatasetIngestFlushFailure(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportDatasetIngestFlushFailureInput
): void {
  const { subject, ...context } = input

  reporter.report(error, {
    ...context,
    type: "dataset.ingest.flush.failed",
    occurredAt: input.failure.at,
    notificationId: `dataset-ingest:${input.projectId}:${input.datasetId}:${subject}`,
  })
}

export interface ReportDatasetIngestRejectionInput {
  readonly projectId: string
  readonly datasetId: string
  readonly deliveryId: string
  readonly executionId: string
  readonly changes: number
  readonly changeIndex: number
  readonly key: Readonly<Record<string, string>>
  readonly sequence?: string
  readonly failure: SixbFailure<"dataset.change_refused">
}

export function reportDatasetIngestRejection(
  reporter: ErrorReporter,
  error: unknown,
  input: ReportDatasetIngestRejectionInput
): void {
  reporter.report(error, {
    ...input,
    type: "dataset.ingest.rejected",
    occurredAt: input.failure.at,
    notificationId: `dataset-ingest-rejected:${input.projectId}:${input.datasetId}:${input.deliveryId}`,
  })
}
