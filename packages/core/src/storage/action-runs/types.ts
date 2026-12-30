import type { ActionSubject } from "../../actions"
import type { SixbErrorCode, SixbFailure } from "../../errors/types"
import type { JsonValue } from "../../json"
import type { RunSpan } from "../run-listing"

/**
 * How a run ended. A run is recorded once, when it ends: while it executes, the request that runs
 * it is its only state.
 */
export type ActionRunStatus = "succeeded" | "failed"

/** The phases of a run, in the order it reaches them. */
export const ACTION_RUN_PHASES = ["validation", "writeback", "edits", "commit", "effects"] as const

export type ActionRunPhase = (typeof ACTION_RUN_PHASES)[number]

export type ActionRunParams = Readonly<Record<string, JsonValue>>

/** Error codes an action run or phase record can persist and expose. */
export const ACTION_RUN_FAILURE_CODES = [
  "internal.unexpected",
  "runtime.cancelled",
  "action.phase_failed",
  "action.read_conflict",
  "action.rejected",
  "action.timeout",
  "branch.refused",
  "object.unique_violation",
] as const satisfies readonly [SixbErrorCode, ...SixbErrorCode[]]

export type ActionRunFailureCode = (typeof ACTION_RUN_FAILURE_CODES)[number]

export interface ActionRunFailureDetails<TPhase extends ActionRunPhase = ActionRunPhase> {
  readonly actionId: string
  readonly runId: string
  readonly phase: TPhase
}

/** Portable failure record with Action's required correlation details. */
export interface ActionRunFailure<TPhase extends ActionRunPhase = ActionRunPhase> extends Omit<
  SixbFailure<ActionRunFailureCode>,
  "details"
> {
  readonly details: ActionRunFailureDetails<TPhase>
}

export type ActionRunWritebackRecord =
  | {
      readonly status: "succeeded"
      readonly completedAt: Date
      readonly result: JsonValue
      readonly error?: never
    }
  | {
      readonly status: "failed"
      readonly completedAt: Date
      readonly result?: never
      readonly error: ActionRunFailure<"writeback">
    }
  | {
      /**
       * The writeback did not call the external system: a branch simulates its reply, and the
       * edits use `result` as they would use the real one (see `branch-mode/README.md`).
       */
      readonly status: "simulated"
      readonly completedAt: Date
      readonly result: JsonValue
      /**
       * Where the simulated reply came from: the action, through its `.simulate()` or with no
       * reply for a writeback that returns nothing, or the run's request.
       */
      readonly source: "declared" | "request"
      readonly error?: never
    }

export type ActionRunEffectsRecord =
  | {
      readonly status: "succeeded"
      readonly completedAt: Date
      readonly error?: never
    }
  | {
      readonly status: "failed"
      readonly completedAt: Date
      readonly error: ActionRunFailure<"effects">
    }
  | {
      /** The effects did not run: a branch sends nothing (see `branch-mode/README.md`). */
      readonly status: "skipped"
      readonly completedAt: Date
      readonly error?: never
    }

/**
 * What a run's request decided for its writeback on a branch, in place of the Action's
 * `.simulate()`: the reply to use, or the failure to fail with. Production refuses both.
 */
export type ActionRunSimulation =
  | { readonly writeback: JsonValue; readonly fail?: never }
  | { readonly fail: string; readonly writeback?: never }

interface ActionRunRecordFields {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly actionId: string
  readonly subject: ActionSubject
  /** The last phase the run reached. */
  readonly phase: ActionRunPhase
  readonly startedAt: Date
  readonly finishedAt: Date
  readonly params: ActionRunParams
  readonly idempotencyKey: string
  /** What the request decided for the writeback, when it decided: part of the request, as params. */
  readonly simulate?: ActionRunSimulation
  readonly writeback?: ActionRunWritebackRecord
}

/** A run's terminal record, as it is written once when the run ends. */
export type RecordActionRunInput =
  | (ActionRunRecordFields & { readonly status: "succeeded"; readonly error?: never })
  | (ActionRunRecordFields & { readonly status: "failed"; readonly error: ActionRunFailure })

/**
 * A recorded run. Its effects run after its record is written, so their outcome is the one part
 * recorded later, on a succeeded run that committed edits.
 */
export type ActionRunRecord = RecordActionRunInput & {
  readonly effects?: ActionRunEffectsRecord
}

export type RecordActionEffectsInput =
  | {
      readonly id: string
      readonly projectId: string
      readonly status: "succeeded"
      readonly completedAt?: Date
    }
  | {
      readonly id: string
      readonly projectId: string
      readonly status: "failed"
      readonly completedAt?: Date
      readonly error: ActionRunFailure<"effects">
    }
  | {
      readonly id: string
      readonly projectId: string
      readonly status: "skipped"
      readonly completedAt?: Date
    }

export interface ListActionRunsInput {
  readonly projectId: string
  readonly actionId?: string
  readonly actionIds?: readonly string[]
  readonly subject?: ActionSubject
  readonly objectTypeId?: string
  readonly objectTypeIds?: readonly string[]
  readonly primaryId?: string
  readonly statuses?: readonly ActionRunStatus[]
  readonly startedAfter?: Date
  readonly startedBefore?: Date
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

/** The runs a listing with the same filters returns, the newest `limit` of them. */
export type ListActionRunSpansInput = Omit<ListActionRunsInput, "offset" | "order">

export interface ListActionRunsResult {
  readonly runs: readonly ActionRunRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface ActionRunStorage {
  /**
   * Insert a run's terminal record.
   *
   * A run is recorded once: a run id that already has a record is refused with an
   * `ActionRunError`, and so is an execution that already recorded another run. The execution must
   * be the trusted primitive execution created for this run.
   */
  record(input: RecordActionRunInput): Promise<ActionRunRecord>
  /**
   * Record the outcome of the effects of a succeeded run that committed edits, once. Recording an
   * equal outcome again returns the run unchanged.
   */
  recordEffects(input: RecordActionEffectsInput): Promise<ActionRunRecord>
  getById(params: { projectId: string; id: string }): Promise<ActionRunRecord | null>
  /**
   * The runs these executions recorded, in first-occurrence input order. An execution whose run
   * is in flight, or was interrupted, has none.
   */
  getByExecutionIds(params: {
    readonly projectId: string
    readonly executionIds: readonly string[]
  }): Promise<readonly ActionRunRecord[]>
  /** Runs ordered by `startedAt`, then id. */
  list(input: ListActionRunsInput): Promise<ListActionRunsResult>
  /** When each of the same runs ran and how it ended, the newest first: enough to draw them. */
  listSpans(input: ListActionRunSpansInput): Promise<readonly RunSpan[]>
}
