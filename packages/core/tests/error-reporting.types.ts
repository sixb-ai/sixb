import type { SixbErrorContext, SixbFailedRun, SixbRunFailureByKind, SixbRunKind } from "../src"

type Expect<T extends true> = T
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/**
 * `SIXB_RUN_KINDS` is the one list of things Sixb runs, so `SixbFailedRun` must have exactly one
 * variant per kind. Adding a kind without a failure shape — or the reverse — fails here rather than
 * silently leaving a primitive unable to report why it broke.
 */
type _everyRunKindCanFail = Expect<Equal<SixbFailedRun["runKind"], SixbRunKind>>
type _everyRunKindHasFailureContract = Expect<Equal<keyof SixbRunFailureByKind, SixbRunKind>>

/**
 * Every variant carries a `runId`, which is what makes the invariant above meaningful: a kind that
 * cannot name its run does not belong on the list. Rules are the case that proved it — evaluated live
 * per subject with no run record, so they are not a run kind and report through
 * `rule.evaluation.failed` instead.
 */
type _everyFailedRunIsIdentifiable = Expect<Equal<SixbFailedRun["run"]["runId"], string>>

/** The top-level run discriminant narrows both the correlation and its exact failure shape. */
type ActionRunFailureContext = Extract<
  SixbErrorContext,
  { readonly type: "run.failed"; readonly runKind: "action" }
>
type _actionFailureKeepsItsPhase = Expect<
  Equal<ActionRunFailureContext["failure"], SixbRunFailureByKind["action"]>
>

/** The error context is discriminated on `type`, and every member carries a dedup key. */
type _errorContextIsDiscriminated = Expect<
  Equal<
    SixbErrorContext["type"],
    | "action.phase.failed"
    | "run.failed"
    | "event.delivery.failed"
    | "rule.evaluation.failed"
    | "vector.indexing.failed"
    | "agent.turn_indexing.failed"
    | "maintenance.pass.failed"
    | "orchestrator.dispatch.failed"
    | "lake.retention.failed"
    | "branch.failed"
    | "dataset.ingest.flush.failed"
    | "dataset.ingest.rejected"
    | "artifact.live_write.failed"
  >
>
type _errorContextAlwaysDeduplicable = Expect<Equal<SixbErrorContext["notificationId"], string>>
