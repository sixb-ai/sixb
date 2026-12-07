import type { SixbHostView } from "../runtime/host"
import type { ReadyCount } from "../storage/run-claim"
import type { WorkerBudget } from "./budget"
import type { Worker } from "./worker"

/** A worker a kind builds: it claims its kind's work until it is stopped or drained. */
export type KindWorker = Worker & {
  /** Claims it holds at once. */
  readonly concurrency: number
  /**
   * Stops claiming and waits for what it holds to finish. Past `timeoutMs` it stops it, which
   * hands it back, and returns false.
   */
  drain(timeoutMs?: number): Promise<boolean>
}

/** What a kind's worker is built with, beyond the project. */
export interface WorkerKindContext {
  /** Where the API answers: agent sandboxes call it, and render sandboxes fetch files from it. */
  readonly apiPublicOrigin: string | undefined
  /** The variables a kind reads its settings from, such as `SIXB_SUBAGENT_CONCURRENCY`. */
  readonly env: Readonly<Record<string, string | undefined>>
  /** Production's values, which each branch runs with. Read again for every branch it starts. */
  readonly productionEnv: () => Promise<Readonly<Record<string, string>>>
  /**
   * Set for a worker started for one size: it claims only that size, and holds itself to its
   * memory. Without it, the worker claims every size, as `sixb dev` does.
   */
  readonly budget?: WorkerBudget
}

/**
 * One kind of work and how Sixb runs it, the same in every project: each `*-worker` package
 * defines its own. `sixb worker`, `sixb dev` and the orchestrator read the same list.
 */
export interface WorkerKind {
  /** Its name on the command line: `sixb worker <kind>`. */
  readonly kind: string
  /** Claims one worker holds at once. */
  readonly slots: number
  /** Whether this project has work of this kind, so a worker for it has anything to claim. */
  required(host: SixbHostView): boolean
  /**
   * Why this kind's worker cannot run in this project, or null when it can. Asked before anything
   * is built, so every reason is named at once. A malformed setting throws instead.
   */
  unmetRequirement?(host: SixbHostView, context: WorkerKindContext): string | null
  create(host: SixbHostView, context: WorkerKindContext): KindWorker
  /**
   * What waits for this kind's workers, by size: what its workers' claims would take now. The
   * orchestrator starts workers from it. A kind without it is never started on demand.
   */
  ready?(host: SixbHostView, input: { readonly waitedMs: number }): Promise<readonly ReadyCount[]>
  /**
   * Calls `wake` the moment work of this kind is queued, so the orchestrator starts its worker
   * without waiting for its next look. Resolves to the unsubscribe.
   */
  wakeOn?(host: SixbHostView, wake: () => void): Promise<() => void>
}
