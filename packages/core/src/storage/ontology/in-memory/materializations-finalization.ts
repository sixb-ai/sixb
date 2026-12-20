import type { TelemetryCommitResult } from "../../../materialization/model"
import type {
  FinalizeMaterializationInput,
  MaterializationClassificationWorkRecord,
  MaterializationWorkEntityKind,
} from "../materializations"
import type { SessionState } from "./materializations"
import { invalidCorrelation } from "./materializations-work"

export function assertFinalizationCorrelations(
  session: SessionState,
  result: FinalizeMaterializationInput["result"]
): void {
  const { commit } = session.header
  if (
    result.commitId !== commit.id ||
    result.kind !== commit.intent.kind ||
    result.committedAt !== commit.committedAt ||
    result.created !== true ||
    !Number.isSafeInteger(result.eventCount) ||
    result.eventCount < 0 ||
    result.eventCount !== session.appliedEventCount
  ) {
    invalidCorrelation("Materialization result does not correlate with its commit intent.")
  }

  if (commit.intent.kind === "edit") {
    if (result.kind !== "edit" || result.outcomes.length !== commit.intent.operationCount) {
      invalidCorrelation("Edit result does not correlate with its operation count.")
    }
  }

  assertFinalizedWork(session)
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

function assertFinalizedWork(session: SessionState): void {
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
