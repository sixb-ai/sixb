import { randomUUID } from "node:crypto"
import { createSixbError, serializeSixbFailure, toSixbFailure } from "../errors/internal"
import type {
  ClaimedOntologyOutboxRow,
  OntologyOutboxFailure,
  OntologyOutboxStorage,
  Storage,
} from "../storage"
import { ONTOLOGY_OUTBOX_FAILURE_CODES } from "../storage/ontology/outbox"
import { withRuleValuesOnly } from "./legacy"
import type { RuleProperties } from "./rule-properties"
import type { StableEventPublisher } from "./service"

const DEFAULT_BATCH_SIZE = 1_000
const DEFAULT_LEASE_DURATION_MS = 30_000
const DEFAULT_INITIAL_RETRY_DELAY_MS = 1_000
const DEFAULT_MAX_RETRY_DELAY_MS = 5 * 60_000
const DEFAULT_RETRY_JITTER_RATIO = 0.2
// Isolating one poison row from a 1,000-row batch needs up to 21 broker calls: one failed call
// and, at each split depth, one healthy sibling plus the failing half. Keep bounded headroom for
// uneven splits while rescheduling unresolved groups once this pass reaches the cap.
const DEFAULT_MAX_ISOLATION_ATTEMPTS = 32
const DEFAULT_MAX_CLAIMS_PER_DRAIN = 10
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000

export interface OntologyOutboxDeliveryFailure {
  readonly occurredAt: string
  /** Exact failure persisted on every envelope represented by this report. */
  readonly failure: OntologyOutboxFailure
  readonly attempts: number
  readonly eventIds: readonly string[]
  /** Types of the undelivered envelopes. The one field both delivery paths can always report. */
  readonly eventTypes: readonly string[]
}

export interface OntologyOutboxDispatcherOptions {
  readonly projectId: string
  readonly storage: Storage
  /** Internal publisher port. It cannot author or mutate persisted ontology facts. */
  readonly events: StableEventPublisher
  /**
   * The properties rules read. A draft stored before events named their changes holds its whole
   * object, and is published with only these values. Without them it is published whole.
   */
  readonly ruleProperties?: RuleProperties
  readonly batchSize?: number
  readonly leaseDurationMs?: number
  readonly initialRetryDelayMs?: number
  readonly maxRetryDelayMs?: number
  /** Symmetric jitter ratio in the inclusive range 0..1. */
  readonly retryJitterRatio?: number
  /** Maximum broker calls used to isolate poison envelopes in one claimed batch. */
  readonly maxIsolationAttempts?: number
  /** Maximum claimed batches handled by one drain pass. */
  readonly maxClaimsPerDrain?: number
  /** Broker grace period. Shutdown still waits for outstanding storage operations afterward. */
  readonly shutdownTimeoutMs?: number
  readonly now?: () => Date
  readonly random?: () => number
  readonly createLeaseId?: () => string
  readonly onDeliveryFailure?: (error: unknown, failure: OntologyOutboxDeliveryFailure) => void
  readonly onError?: (error: unknown) => void
}

/**
 * One claimed batch whose unsettled rows remain recoverable during shutdown.
 *
 * Rows leave the set immediately before their lease is settled in storage. If storage settlement
 * itself fails, lease expiry remains the durable recovery path.
 */
class ClaimedBatch {
  private readonly unsettled = new Map<string, ClaimedOntologyOutboxRow>()
  private closed = false

  constructor(rows: readonly ClaimedOntologyOutboxRow[]) {
    for (const row of rows) this.unsettled.set(row.envelope.id, row)
  }

  take(rows: readonly ClaimedOntologyOutboxRow[]): readonly ClaimedOntologyOutboxRow[] {
    if (this.closed || rows.some((row) => !this.unsettled.has(row.envelope.id))) return []
    for (const row of rows) this.unsettled.delete(row.envelope.id)
    return rows
  }

  close(): readonly ClaimedOntologyOutboxRow[] {
    this.closed = true
    const rows = [...this.unsettled.values()]
    this.unsettled.clear()
    return rows
  }
}

/** Lease-based, at-least-once publisher for the authoritative ontology outbox. */
export class OntologyOutboxDispatcher {
  private readonly projectId: string
  private readonly storage: Storage
  private readonly events: StableEventPublisher
  private readonly ruleProperties: RuleProperties | undefined
  private readonly batchSize: number
  private readonly leaseDurationMs: number
  private readonly initialRetryDelayMs: number
  private readonly maxRetryDelayMs: number
  private readonly retryJitterRatio: number
  private readonly maxIsolationAttempts: number
  private readonly maxClaimsPerDrain: number
  private readonly shutdownTimeoutMs: number
  private readonly now: () => Date
  private readonly random: () => number
  private readonly createLeaseId: () => string
  private readonly onDeliveryFailure?: OntologyOutboxDispatcherOptions["onDeliveryFailure"]
  private readonly onError: (error: unknown) => void
  private draining: Promise<void> | null = null
  private pendingDrain: Promise<void> | null = null
  private stopping: Promise<void> | null = null
  private closing = false
  private stopRequested = false
  private relinquished = false
  private readonly forcedStop = new AbortController()

  constructor(options: OntologyOutboxDispatcherOptions) {
    assertNonblank(options.projectId, "projectId")
    this.projectId = options.projectId
    this.storage = options.storage
    this.events = options.events
    this.ruleProperties = options.ruleProperties
    this.batchSize = positiveInteger(options.batchSize ?? DEFAULT_BATCH_SIZE, "batchSize")
    this.leaseDurationMs = positiveInteger(
      options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS,
      "leaseDurationMs"
    )
    this.initialRetryDelayMs = positiveInteger(
      options.initialRetryDelayMs ?? DEFAULT_INITIAL_RETRY_DELAY_MS,
      "initialRetryDelayMs"
    )
    this.maxRetryDelayMs = positiveInteger(
      options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
      "maxRetryDelayMs"
    )
    if (this.maxRetryDelayMs < this.initialRetryDelayMs) {
      throw new Error(
        "[Sixb] Ontology outbox dispatcher maxRetryDelayMs must be at least initialRetryDelayMs."
      )
    }
    this.retryJitterRatio = options.retryJitterRatio ?? DEFAULT_RETRY_JITTER_RATIO
    if (
      !Number.isFinite(this.retryJitterRatio) ||
      this.retryJitterRatio < 0 ||
      this.retryJitterRatio > 1
    ) {
      throw new Error("[Sixb] Ontology outbox dispatcher retryJitterRatio must be between 0 and 1.")
    }
    this.maxIsolationAttempts = positiveInteger(
      options.maxIsolationAttempts ?? DEFAULT_MAX_ISOLATION_ATTEMPTS,
      "maxIsolationAttempts"
    )
    this.maxClaimsPerDrain = positiveInteger(
      options.maxClaimsPerDrain ?? DEFAULT_MAX_CLAIMS_PER_DRAIN,
      "maxClaimsPerDrain"
    )
    this.shutdownTimeoutMs = nonnegativeInteger(
      options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
      "shutdownTimeoutMs"
    )
    this.now = options.now ?? (() => new Date())
    this.random = options.random ?? Math.random
    this.createLeaseId = options.createLeaseId ?? randomUUID
    this.onDeliveryFailure = options.onDeliveryFailure
    this.onError =
      options.onError ?? ((error) => console.error("[Sixb] Outbox dispatcher error:", error))
  }

  /**
   * Publishes one bounded pass of currently due rows without starting an idle polling loop.
   *
   * Concurrent callers share one pass and at most one coalesced follow-up pass. This gives every
   * post-commit notification a chance to observe its own rows without serializing one pass per
   * mutation.
   */
  drain(): Promise<void> {
    if (this.closing || this.stopRequested || this.relinquished) return Promise.resolve()
    if (!this.draining) return this.startDrainPass()

    this.pendingDrain ??= settled(this.draining).then(() => {
      this.pendingDrain = null
      if (!this.stopRequested) return this.startDrainPass()
    })
    return this.pendingDrain
  }

  /** Starts a tracked, best-effort drain without extending mutation latency. */
  notify(): void {
    if (this.closing || this.stopRequested || this.relinquished) return
    void this.drain().catch((error) => this.reportError(error))
  }

  /**
   * Never publish from this process again, not even the final drain on `stop()`: another process
   * owns the broker's subscribers and publishes these rows. The claim is scoped by project only, so
   * a drain here would also publish that process's rows into a broker nobody here listens to.
   */
  relinquish(): void {
    this.relinquished = true
  }

  stop(): Promise<void> {
    this.stopping ??= this.stopOnce()
    return this.stopping
  }

  private async stopOnce(): Promise<void> {
    if (this.stopRequested) return

    // Include one final bounded pass so commits whose notifications were coalesced immediately
    // before shutdown are not left pending merely because the process is stopping.
    const gracefulDrain = this.drain().catch((error) => this.reportError(error))
    this.closing = true
    const finished = await settlesWithin(gracefulDrain, this.shutdownTimeoutMs)
    this.stopRequested = true
    if (!finished) this.forcedStop.abort()
    // Storage operations cannot be cancelled by this contract. A late claim must release its
    // lease, and an acknowledgement already started must finish before callers close storage.
    // publishClaim owns settlement, including forced stop; never race a second cleanup against it.
    await gracefulDrain
    if (this.draining) await settled(this.draining)
    if (this.pendingDrain) await settled(this.pendingDrain)
  }

  private startDrainPass(): Promise<void> {
    const pass = this.drainAvailable()
    this.draining = pass
    void settled(pass).then(() => {
      if (this.draining === pass) this.draining = null
    })
    return pass
  }

  private async drainAvailable(): Promise<void> {
    for (let claimCount = 0; claimCount < this.maxClaimsPerDrain; claimCount += 1) {
      if (this.stopRequested) return
      const rows = await this.claimBatch()
      if (rows.length === 0) return
      const publishedCount = await this.publishClaim(this.withRuleValuesOnly(rows))
      if (this.stopRequested || publishedCount === 0 || rows.length < this.batchSize) return
      // In-memory/SQLite can resolve without I/O. Yield between full batches so catch-up cannot
      // monopolize the event loop, while keeping small post-commit deliveries immediate.
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    // A healthy full slice means more due rows may remain. Reuse the existing coalescing path so
    // catch-up continues without recursion, an idle polling loop, or an unbounded individual pass.
    if (!this.closing && !this.stopRequested) this.notify()
  }

  private claimBatch(): Promise<readonly ClaimedOntologyOutboxRow[]> {
    const now = this.now().getTime()
    return this.withOutbox((outbox) =>
      outbox.claim({
        projectId: this.projectId,
        now: new Date(now).toISOString(),
        limit: this.batchSize,
        leaseId: this.createLeaseId(),
        leaseExpiresAt: new Date(now + this.leaseDurationMs).toISOString(),
      })
    )
  }

  /** Claimed rows as the log stores them: an old draft keeps only the values rules read. */
  private withRuleValuesOnly(
    rows: readonly ClaimedOntologyOutboxRow[]
  ): readonly ClaimedOntologyOutboxRow[] {
    const rules = this.ruleProperties
    if (rules === undefined) return rows
    return rows.map((row) => {
      const envelope = withRuleValuesOnly(row.envelope, rules)
      return envelope === row.envelope ? row : { ...row, envelope }
    })
  }

  private async publishClaim(rows: readonly ClaimedOntologyOutboxRow[]): Promise<number> {
    const claim = new ClaimedBatch(rows)
    const failures = new DeliveryFailureAccumulator()
    const pending: PublicationGroup[] = [{ rows }]
    let publishAttempts = 0
    let publishedCount = 0

    try {
      while (pending.length > 0 && !this.stopRequested) {
        const group = pending.shift()
        if (!group || group.rows.length === 0) continue
        if (publishAttempts >= this.maxIsolationAttempts && group.failure) {
          await this.rescheduleFailed(claim, group.rows, group.failure.error, failures)
          continue
        }
        publishAttempts += 1

        try {
          const publication = await publishUntilStopped(
            this.events.publishEnvelopes(group.rows.map((row) => row.envelope)),
            this.forcedStop.signal
          )
          if (publication === "stopped") break
        } catch (error) {
          if (group.rows.length > 1 && publishAttempts < this.maxIsolationAttempts) {
            const middle = Math.ceil(group.rows.length / 2)
            pending.unshift(
              { rows: group.rows.slice(middle), failure: { error } },
              { rows: group.rows.slice(0, middle), failure: { error } }
            )
            continue
          }
          await this.rescheduleFailed(claim, group.rows, error, failures)
          continue
        }

        await this.markPublished(claim, group.rows)
        publishedCount += group.rows.length
      }
    } finally {
      if (this.stopRequested) {
        await this.rescheduleClaimedForShutdown(claim.close())
      }
      for (const failure of failures.list()) {
        this.reportDeliveryFailure(failure.error, failure.context)
      }
    }
    return publishedCount
  }

  private async markPublished(
    claim: ClaimedBatch,
    rows: readonly ClaimedOntologyOutboxRow[]
  ): Promise<void> {
    const settling = claim.take(rows)
    if (settling.length === 0) return
    try {
      await this.withOutbox((outbox) =>
        outbox.markPublished({
          projectId: this.projectId,
          ids: eventIds(settling),
          leaseId: sharedLeaseId(settling),
          publishedAt: this.now().toISOString(),
        })
      )
    } catch (error) {
      this.reportError(error)
      throw error
    }
  }

  private async rescheduleFailed(
    claim: ClaimedBatch,
    rows: readonly ClaimedOntologyOutboxRow[],
    error: unknown,
    failures: DeliveryFailureAccumulator
  ): Promise<void> {
    const settling = claim.take(rows)
    if (settling.length === 0) return
    const failedAt = this.now()

    for (const [attempts, attemptRows] of rowsByAttempts(settling)) {
      const deliveryError = createEventDeliveryError(error, attempts)
      const failure = toSixbFailure(deliveryError, {
        allowedCodes: ONTOLOGY_OUTBOX_FAILURE_CODES,
        at: failedAt,
      })
      failures.add(deliveryError, failure, failedAt.toISOString(), attempts, attemptRows)
      try {
        await this.withOutbox((outbox) =>
          outbox.reschedule({
            projectId: this.projectId,
            ids: eventIds(attemptRows),
            leaseId: sharedLeaseId(attemptRows),
            availableAt: new Date(failedAt.getTime() + this.retryDelayMs(attempts)).toISOString(),
            failure,
          })
        )
      } catch (rescheduleError) {
        this.reportError(rescheduleError)
        throw rescheduleError
      }
    }
  }

  private retryDelayMs(attempts: number): number {
    const exponent = Math.max(0, Math.min(52, attempts - 1))
    const exponential = Math.min(this.maxRetryDelayMs, this.initialRetryDelayMs * 2 ** exponent)
    const random = this.random()
    const unitRandom = Number.isFinite(random) ? Math.max(0, Math.min(1, random)) : 0.5
    const jitterFactor = 1 - this.retryJitterRatio + 2 * this.retryJitterRatio * unitRandom
    return Math.min(this.maxRetryDelayMs, Math.max(0, Math.round(exponential * jitterFactor)))
  }

  private async rescheduleClaimedForShutdown(
    rows: readonly ClaimedOntologyOutboxRow[]
  ): Promise<void> {
    if (rows.length === 0) return
    try {
      await this.withOutbox((outbox) =>
        outbox.reschedule({
          projectId: this.projectId,
          ids: eventIds(rows),
          leaseId: sharedLeaseId(rows),
          availableAt: this.now().toISOString(),
        })
      )
    } catch (error) {
      this.reportError(error)
    }
  }

  private withOutbox<T>(run: (outbox: OntologyOutboxStorage) => Promise<T> | T): Promise<T> {
    // Every outbox method owns its atomic provider operation. A framework-wide transaction
    // adds no guarantee here and copies the entire InMemoryStorage state for every batch.
    return Promise.resolve(run(this.storage.ontology.outbox))
  }

  private reportDeliveryFailure(error: unknown, failure: OntologyOutboxDeliveryFailure): void {
    try {
      this.onDeliveryFailure?.(error, failure)
    } catch {
      // Failure observers cannot stop delivery or create an unhandled rejection.
    }
  }

  private reportError(error: unknown): void {
    try {
      this.onError(error)
    } catch {
      // Error observers cannot stop delivery or create an unhandled rejection.
    }
  }
}

interface PublicationGroup {
  readonly rows: readonly ClaimedOntologyOutboxRow[]
  readonly failure?: { readonly error: unknown }
}

interface AccumulatedDeliveryFailure {
  readonly error: unknown
  readonly context: OntologyOutboxDeliveryFailure
}

/** Coalesces bisection failures so one claimed row is reported once per delivery attempt. */
class DeliveryFailureAccumulator {
  private readonly groups = new Map<
    string,
    {
      error: unknown
      failure: OntologyOutboxFailure
      occurredAt: string
      attempts: number
      eventIds: Set<string>
      eventTypes: Set<string>
    }
  >()

  add(
    error: unknown,
    failure: OntologyOutboxFailure,
    occurredAt: string,
    attempts: number,
    rows: readonly ClaimedOntologyOutboxRow[]
  ): void {
    const key = serializeSixbFailure(failure, ONTOLOGY_OUTBOX_FAILURE_CODES)
    const group = this.groups.get(key) ?? {
      error,
      failure,
      occurredAt,
      attempts,
      eventIds: new Set<string>(),
      eventTypes: new Set<string>(),
    }
    for (const row of rows) {
      group.eventIds.add(row.envelope.id)
      group.eventTypes.add(row.envelope.type)
    }
    this.groups.set(key, group)
  }

  list(): readonly AccumulatedDeliveryFailure[] {
    return [...this.groups.values()].map((group) => ({
      error: group.error,
      context: {
        occurredAt: group.occurredAt,
        failure: group.failure,
        attempts: group.attempts,
        eventIds: [...group.eventIds].sort(),
        eventTypes: [...group.eventTypes].sort(),
      },
    }))
  }
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`[Sixb] Ontology outbox dispatcher ${name} must be a positive integer.`)
  }
  return value
}

function nonnegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`[Sixb] Ontology outbox dispatcher ${name} must be a nonnegative integer.`)
  }
  return value
}

function assertNonblank(value: string, name: string): void {
  if (value.trim().length === 0) {
    throw new Error(`[Sixb] Ontology outbox dispatcher ${name} must not be blank.`)
  }
}

function rowsByAttempts(
  rows: readonly ClaimedOntologyOutboxRow[]
): ReadonlyMap<number, readonly ClaimedOntologyOutboxRow[]> {
  const groups = new Map<number, ClaimedOntologyOutboxRow[]>()
  for (const row of rows) {
    const group = groups.get(row.attempts) ?? []
    group.push(row)
    groups.set(row.attempts, group)
  }
  return groups
}

function eventIds(rows: readonly ClaimedOntologyOutboxRow[]): string[] {
  return rows.map((row) => row.envelope.id)
}

function sharedLeaseId(rows: readonly ClaimedOntologyOutboxRow[]): string {
  const leaseId = rows[0]?.leaseId
  if (!leaseId || rows.some((row) => row.leaseId !== leaseId)) {
    throw new Error("[Sixb] Claimed ontology outbox batch does not share one lease.")
  }
  return leaseId
}

function createEventDeliveryError(cause: unknown, attempts: number) {
  return createSixbError(
    "event.delivery_failed",
    "[Sixb] Could not deliver persisted ontology events.",
    {
      cause,
      details: {
        attempts,
      },
    }
  )
}

async function publishUntilStopped(
  publication: Promise<unknown>,
  signal: AbortSignal
): Promise<"published" | "stopped"> {
  if (signal.aborted) return "stopped"

  return new Promise((resolve, reject) => {
    const stop = () => finish(() => resolve("stopped"))
    const finish = (settle: () => void) => {
      signal.removeEventListener("abort", stop)
      settle()
    }
    signal.addEventListener("abort", stop, { once: true })
    void publication.then(
      () => finish(() => resolve("published")),
      (error) => finish(() => reject(error))
    )
  })
}

/** Awaits a pass without adopting its failure, so one failed drain cannot reject the next. */
function settled(promise: Promise<void>): Promise<void> {
  return promise.then(
    () => undefined,
    () => undefined
  )
}

async function settlesWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  const result = await Promise.race([
    promise.then(
      () => true as const,
      () => true as const
    ),
    timedOut,
  ])
  if (timer !== undefined) clearTimeout(timer)
  return result
}
