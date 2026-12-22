import { stableJsonStringify } from "../../../json"
import { createEventId } from "../../../materialization/identity"
import type { TelemetryCommitResult } from "../../../materialization/model"
import type {
  FinalizeMaterializationInput,
  MaterializationClassificationWorkRecord,
  MaterializationWorkEntityKind,
} from "../materializations"
import type { SessionState } from "./materializations"
import { compareEventWork, invalidCorrelation } from "./materializations-work"
import { type InMemoryOntologyState, outboxKey } from "./shared-state"

export function assertFinalizationCorrelations(
  session: SessionState,
  result: FinalizeMaterializationInput["result"],
  state: InMemoryOntologyState
): void {
  const { commit } = session.header
  if (
    result.commitId !== commit.id ||
    result.kind !== commit.intent.kind ||
    result.committedAt !== commit.committedAt ||
    result.created !== true ||
    !Number.isSafeInteger(result.eventCount) ||
    result.eventCount < 0 ||
    result.eventCount !== session.outboxWrites.size
  ) {
    invalidCorrelation("Materialization result does not correlate with its commit intent.")
  }
  for (let ordinal = 0; ordinal < result.eventCount; ordinal += 1) {
    if (!session.outboxWrites.has(ordinal)) {
      invalidCorrelation("Outbox event ordinals must be contiguous from zero.")
    }
  }

  if (commit.intent.kind === "edit") {
    if (result.kind !== "edit" || result.outcomes.length !== commit.intent.operationCount) {
      invalidCorrelation("Edit result does not correlate with its operation count.")
    }
  }

  assertFinalizedWork(session, state)
  if (
    commit.intent.kind === "telemetry" &&
    (result.kind !== "telemetry" ||
      !telemetryCountsCorrelate(session, commit.intent.pointCount, result))
  ) {
    invalidCorrelation("Telemetry result counts do not correlate with finalized work.")
  }
}

function telemetryCountsCorrelate(
  session: SessionState,
  pointCount: number,
  actual: TelemetryCommitResult
): boolean {
  let pointsCreated = 0
  let pointsUpdated = 0
  let latestObjectsChanged = 0
  for (const work of session.applyWork) {
    if (work.item.kind === "point-upsert") {
      if (work.item.value.expected.lastCommitId === null) pointsCreated += 1
      else pointsUpdated += 1
    } else if (work.item.kind === "object-upsert") {
      latestObjectsChanged += 1
    }
  }
  const expected = {
    pointsCreated,
    pointsUpdated,
    pointsUnchanged: pointCount - pointsCreated - pointsUpdated,
    latestObjectsChanged,
  }
  return (
    expected.pointsUnchanged >= 0 &&
    (Object.keys(expected) as (keyof typeof expected)[]).every(
      (key) =>
        Number.isSafeInteger(actual[key]) && actual[key] >= 0 && actual[key] === expected[key]
    )
  )
}

function assertFinalizedWork(session: SessionState, state: InMemoryOntologyState): void {
  if (!session.applied) {
    invalidCorrelation("A materialization plan must apply before it finalizes.")
  }
  if (session.header.commit.intent.kind === "telemetry") {
    const pointKeys = classificationKeys(session, "point")
    if (pointKeys.length !== session.header.commit.intent.pointCount) {
      invalidCorrelation(
        "Telemetry point classification coverage does not match the commit intent."
      )
    }
  }

  // The session holds the work of its last apply: earlier ones wrote the events before it.
  const expectedEvents = [...session.eventWork].sort(compareEventWork)
  const first = session.appliedEventCount - expectedEvents.length
  if (session.outboxWrites.size !== session.appliedEventCount) {
    invalidCorrelation("Materialization event work was not fully written to the outbox.")
  }
  for (let ordinal = first; ordinal < session.appliedEventCount; ordinal += 1) {
    const expected = expectedEvents[ordinal - first]
    const actual = session.outboxWrites.get(ordinal)
    if (!expected || !actual) {
      invalidCorrelation("Materialization event work was not fully written to the outbox.")
    }
    if (
      actual.commitOrdinal !== ordinal ||
      actual.id !==
        createEventId(session.header.commit.projectId, session.header.commit.id, ordinal) ||
      stableJsonStringify(actual.event) !== stableJsonStringify(expected.draft)
    ) {
      invalidCorrelation("Materialization outbox event does not match its staged event work.")
    }
    const persisted = state.outbox.get(outboxKey(session.header.commit.projectId, actual.id))
    if (!persisted || stableJsonStringify(persisted.event) !== stableJsonStringify(actual.event)) {
      invalidCorrelation("Materialization outbox event was not persisted.")
    }
  }
}

function classificationKeys(
  session: SessionState,
  entityKind: MaterializationWorkEntityKind
): string[] {
  return [...session.work.values()]
    .filter(
      (record): record is MaterializationClassificationWorkRecord =>
        record.kind === "classification" && record.entityKind === entityKind
    )
    .map((record) => record.identityKey)
    .sort()
}
