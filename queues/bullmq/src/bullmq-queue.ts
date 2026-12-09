import { randomUUID } from "node:crypto"
import type { Queue, SixbErrorCode } from "@sixb/core"
import {
  type ClaimedQueueJob,
  type NewQueueJob,
  QueueError,
  type QueueJob,
  type QueueJobFailure,
} from "@sixb/core/queues"
import {
  type Job as BullJob,
  Queue as BullQueue,
  Worker as BullWorker,
  type KeepJobs,
  UnrecoverableError,
} from "bullmq"
import {
  buildEnvelope,
  envelopeToJob,
  type QueueJobData,
  toBullMqJobId,
  toClaimed,
} from "./adapter"
import type { BullMqConnections } from "./connection"
import { wrapLeaseError } from "./errors"
import { assertNonEmpty, assertPositiveNumber, parseTimestamp } from "./validation"

export interface BullMqLaneShared {
  readonly connections: BullMqConnections
  readonly prefix: string
  readonly defaultLeaseMs: number
  readonly removeOnComplete: KeepJobs | number | boolean
  readonly removeOnFail: KeepJobs | number | boolean
  readonly stalledInterval: number
  readonly maxStalledCount: number
}

/**
 * Translates Sixb's `Queue<TJob>` contract onto BullMQ's manual-fetch primitives.
 *
 * Each `(projectId, laneId)` pair maps to a dedicated BullMQ queue named
 * `${projectId}:${laneId}` under the shared prefix. `Queue` handles are created lazily on the
 * first non-claim operation; `Worker` handles are created lazily on the first `claim()` and
 * reused for the lifetime of the provider.
 *
 * Design notes:
 * - `leaseId` is minted per `claim()` as a UUID and passed to BullMQ as its `token`.
 * - `attempt` is read back from BullMQ's `attemptsStarted`, which increments on every move to
 *   active (including redelivery after retry or stall). `attemptsMade` is a different counter
 *   that only increments on failure and is not used here.
 * - BullMQ's built-in retry machinery is deliberately bypassed (`attempts: 1`): the Sixb
 *   contract places retry policy on the caller, not the broker.
 */
export class BullMqQueue<
  TQueueJob extends QueueJob,
  TFailureCode extends SixbErrorCode = SixbErrorCode,
> implements Queue<TQueueJob, TFailureCode>
{
  private readonly queuesByProject = new Map<string, BullQueue<QueueJobData<TQueueJob>>>()
  private readonly workersByProject = new Map<string, BullWorker<QueueJobData<TQueueJob>>>()
  /** The fetch blocking each project's Worker, which waiting claims take turns with. */
  private readonly blockingFetches = new Map<string, Promise<unknown>>()
  private closed = false

  constructor(
    private readonly shared: BullMqLaneShared,
    private readonly laneId: string
  ) {
    assertNonEmpty(laneId, "laneId")
  }

  async enqueue(params: {
    projectId: string
    jobs: readonly NewQueueJob<TQueueJob>[]
  }): Promise<readonly TQueueJob[]> {
    assertNonEmpty(params.projectId, "projectId")
    if (params.jobs.length === 0) return []
    for (const job of params.jobs) {
      if (job.id !== undefined) assertNonEmpty(job.id, "job.id")
    }

    const envelopes = params.jobs.map((job) => ({
      ...buildEnvelope<TQueueJob>(params.projectId, job),
      replace: job.id === undefined ? false : (job.replace ?? false),
    }))
    const queue = this.getQueue(params.projectId)

    // BullMQ's `addBulk` signature uses `ExtractNameType<Data>` which only narrows when the
    // data type is a discriminated union of literal `name`s. Our generic `TQueueJob["type"]`
    // doesn't satisfy that inference, so we widen the array at the call site.
    type AddBulkArg = Parameters<typeof queue.addBulk>[0]
    const added = envelopes.filter((envelope) => !envelope.replace)
    if (added.length > 0) {
      await queue.addBulk(
        added.map((envelope) => this.addition(envelope.data)) as unknown as AddBulkArg
      )
    }

    for (const envelope of envelopes) {
      if (envelope.replace === "settled") await this.replaceSettledJob(queue, envelope.data)
      else if (envelope.replace) await this.replaceJob(queue, envelope.data)
    }

    return envelopes.map((envelope) => envelope.job)
  }

  async claim(params: {
    projectId: string
    workerId: string
    limit?: number
    leaseMs?: number
    signal?: AbortSignal
  }): Promise<readonly ClaimedQueueJob<TQueueJob>[]> {
    assertNonEmpty(params.projectId, "projectId")
    assertNonEmpty(params.workerId, "workerId")

    const limit = params.limit ?? 1
    if (limit <= 0 || params.signal?.aborted) return []

    const leaseMs = params.leaseMs ?? this.shared.defaultLeaseMs
    assertPositiveNumber(leaseMs, "leaseMs")

    const worker = this.getWorker(params.projectId)
    const claimed: ClaimedQueueJob<TQueueJob>[] = []
    const held: HeldJob<TQueueJob>[] = []

    for (let i = 0; i < limit && !params.signal?.aborted; i++) {
      const token = randomUUID()
      // Only an empty-handed waiting claim blocks; the rest of the batch takes what is ready.
      const bullJob = (
        params.signal && claimed.length === 0
          ? await this.waitForJob(params.projectId, worker, token, params.signal)
          : await worker.getNextJob(token, { block: false })
      ) as BullJob<QueueJobData<TQueueJob>> | undefined
      if (!bullJob) break

      // A blocking fetch does not watch the signal: what it brings once aborted goes back below.
      if (params.signal?.aborted) {
        held.push({ bullJob, token })
        break
      }

      // Replaced while a delivery whose lease lapsed held it: it waits as its replacement.
      if ((bullJob.data as ReplaceableData<TQueueJob>).replacement) {
        await bullJob.moveToDelayed(Date.now(), token).catch(noop)
        await this.settleReplaced(params.projectId, bullJob.data.id)
        continue
      }

      const claimedAtMs = Date.now()
      const extended = await extendLockOrZero(bullJob, token, leaseMs)
      if (!extended) {
        // The lock was lost between fetch and extend (rare — only under racing stall checks).
        // Skip this job and let the next claim attempt pick it up again after its lock expires.
        continue
      }

      held.push({ bullJob, token })
      claimed.push(toClaimed<TQueueJob>(bullJob, token, leaseMs, claimedAtMs))
    }

    // An aborted claim claims nothing: every job it holds is handed back as it was.
    if (params.signal?.aborted) {
      await Promise.all(held.map(({ bullJob, token }) => this.handBack(worker, bullJob, token)))
      return []
    }

    return claimed
  }

  async complete(params: { projectId: string; jobId: string; leaseId: string }): Promise<void> {
    assertNonEmpty(params.projectId, "projectId")
    assertNonEmpty(params.jobId, "jobId")
    assertNonEmpty(params.leaseId, "leaseId")

    const bullJob = await this.loadKnownJob(params.projectId, params.jobId)
    try {
      await bullJob.moveToCompleted(undefined, params.leaseId, false)
    } catch (error) {
      throw wrapLeaseError(error, params.jobId)
    }
    await this.settleReplaced(params.projectId, params.jobId)
  }

  async retry(params: {
    projectId: string
    jobId: string
    leaseId: string
    availableAt?: string
  }): Promise<void> {
    assertNonEmpty(params.projectId, "projectId")
    assertNonEmpty(params.jobId, "jobId")
    assertNonEmpty(params.leaseId, "leaseId")

    const availableAt = params.availableAt ?? new Date().toISOString()
    const availableAtMs = parseTimestamp(availableAt, "availableAt")

    const bullJob = await this.loadKnownJob(params.projectId, params.jobId)
    try {
      await bullJob.moveToDelayed(Math.max(availableAtMs, Date.now()), params.leaseId)
    } catch (error) {
      throw wrapLeaseError(error, params.jobId)
    }
    await this.settleReplaced(params.projectId, params.jobId)
  }

  async fail(params: {
    projectId: string
    jobId: string
    leaseId: string
    failure: QueueJobFailure<TFailureCode>
  }): Promise<void> {
    assertNonEmpty(params.projectId, "projectId")
    assertNonEmpty(params.jobId, "jobId")
    assertNonEmpty(params.leaseId, "leaseId")

    const bullJob = await this.loadKnownJob(params.projectId, params.jobId)
    // BullMQ exposes only `failedReason` and a stack trace on its native failed-job surface. Keep
    // the human-readable message there and put the stable Sixb identity in the error name. A full,
    // queryable structured dead-letter record belongs to a future queue read contract.
    const wrapped = new UnrecoverableError(params.failure.message)
    wrapped.name = params.failure.code

    try {
      await bullJob.moveToFailed(wrapped, params.leaseId, false)
    } catch (error) {
      throw wrapLeaseError(error, params.jobId)
    }
    await this.settleReplaced(params.projectId, params.jobId)
  }

  async renewLease(params: {
    projectId: string
    jobId: string
    leaseId: string
    leaseMs: number
  }): Promise<ClaimedQueueJob<TQueueJob> | null> {
    assertNonEmpty(params.projectId, "projectId")
    assertNonEmpty(params.jobId, "jobId")
    assertNonEmpty(params.leaseId, "leaseId")
    assertPositiveNumber(params.leaseMs, "leaseMs")

    const queue = this.getQueue(params.projectId)
    const bullJob = (await queue.getJob(toBullMqJobId(params.jobId))) as
      | BullJob<QueueJobData<TQueueJob>>
      | undefined
    if (!bullJob) return null

    const extended = await extendLockOrZero(bullJob, params.leaseId, params.leaseMs)
    if (!extended) return null

    const claimedAtMs = Date.now()
    return {
      leaseId: params.leaseId,
      claimedAt: new Date(claimedAtMs).toISOString(),
      leaseExpiresAt: new Date(claimedAtMs + params.leaseMs).toISOString(),
      job: envelopeToJob<TQueueJob>(bullJob.data, bullJob.attemptsStarted ?? 0),
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true

    const closers: Promise<unknown>[] = []
    for (const worker of this.workersByProject.values()) {
      stopStalledCheckTimer(worker)
      closers.push(worker.close().catch(() => undefined))
    }
    for (const queue of this.queuesByProject.values()) {
      closers.push(queue.close().catch(() => undefined))
    }
    this.workersByProject.clear()
    this.queuesByProject.clear()
    await Promise.all(closers)
  }

  /**
   * Blocks on the lane's wake-up key (BZPOPMIN) until a job arrives or `signal` aborts. Each fetch
   * returns empty after BullMQ's `drainDelay` (5s), which bounds how long an abort waits; a job
   * that ends a fetch begun before the abort still comes back, and `claim` hands it back. BullMQ
   * blocks one fetch per Worker and answers a concurrent one at once, so waiting claims take turns
   * rather than spin.
   */
  private async waitForJob(
    projectId: string,
    worker: BullWorker<QueueJobData<TQueueJob>>,
    token: string,
    signal: AbortSignal
  ): Promise<BullJob | undefined> {
    while (!signal.aborted && !this.closed) {
      const turn = this.blockingFetches.get(projectId)
      if (turn) {
        await turn.catch(noop)
        continue
      }
      const fetch = worker.getNextJob(token, { block: true })
      this.blockingFetches.set(projectId, fetch)
      try {
        const job = await fetch
        if (job) return job
      } finally {
        if (this.blockingFetches.get(projectId) === fetch) this.blockingFetches.delete(projectId)
      }
    }
    return undefined
  }

  /**
   * Hands back a job a claim fetched but does not deliver. It returns to the head of the waiting
   * list with its lock released, and the attempt its fetch counted is taken back first, while the
   * claim still holds it, so the next claim reads the job's own count.
   */
  private async handBack(
    worker: BullWorker<QueueJobData<TQueueJob>>,
    bullJob: BullJob<QueueJobData<TQueueJob>>,
    token: string
  ): Promise<void> {
    const jobKey = worker.toKey(toBullMqJobId(bullJob.data.id))
    await this.shared.connections.queueConnection.hincrby(jobKey, "ats", -1)

    await bullJob.moveToWait(token)
  }

  /** What BullMQ adds for a job: its data, under the job's own id, due at its `availableAt`. */
  private addition(data: QueueJobData<TQueueJob>) {
    return {
      name: data.type,
      data,
      opts: {
        jobId: toBullMqJobId(data.id),
        delay: Math.max(0, parseTimestamp(data.availableAt, "availableAt") - Date.now()),
        attempts: 1,
        removeOnComplete: this.shared.removeOnComplete,
        removeOnFail: this.shared.removeOnFail,
      },
    }
  }

  /**
   * Puts a job in the place of the one of its id. One not claimed is removed and added again; one
   * claimed carries it as its `replacement`, which settling it puts in its place. A job that is
   * claimed or settles between these reads is read again.
   */
  private async replaceJob(
    queue: BullQueue<QueueJobData<TQueueJob>>,
    data: QueueJobData<TQueueJob>
  ): Promise<void> {
    const { name, data: added, opts } = this.addition(data)
    const add = () => (queue.add as AddOne<TQueueJob>)(name, added, opts)

    for (let attempt = 1; attempt <= REPLACE_ATTEMPTS; attempt++) {
      const existing = (await queue.getJob(opts.jobId)) as
        | BullJob<ReplaceableData<TQueueJob>>
        | undefined
      if (!existing) {
        await add()
        return
      }

      if ((await existing.getState()) === "active") {
        await existing.updateData({ ...existing.data, replacement: data })
        // Settled before it could see the replacement: put it in its place here.
        if ((await existing.getState()) === "active") return
        continue
      }

      // A job a worker holds cannot be removed: it was claimed meanwhile.
      const removed = await existing.remove().then(
        () => true,
        () => false
      )
      if (removed) {
        await add()
        return
      }
    }
    throw new QueueError(`[Sixb] Could not replace queue job '${data.id}'; enqueue it again.`)
  }

  /**
   * A job of this id that settled is asked for again; one waiting or held is left as it is. Whether
   * it settled and its removal are one script, so nothing another caller puts under the id meanwhile
   * is ever removed; the `add` after it dedupes on a job another caller added first.
   */
  private async replaceSettledJob(
    queue: BullQueue<QueueJobData<TQueueJob>>,
    data: QueueJobData<TQueueJob>
  ): Promise<void> {
    const { name, data: added, opts } = this.addition(data)

    const outcome = await this.shared.connections.queueConnection.eval(
      REMOVE_IF_SETTLED,
      3,
      queue.toKey(opts.jobId),
      queue.keys.completed,
      queue.keys.failed,
      opts.jobId
    )
    if (outcome === KEPT) return

    await (queue.add as AddOne<TQueueJob>)(name, added, opts)
  }

  /** Once a replaced job's delivery is settled, its replacement takes its place. */
  private async settleReplaced(projectId: string, jobId: string): Promise<void> {
    const queue = this.getQueue(projectId)
    const job = (await queue.getJob(toBullMqJobId(jobId))) as
      | BullJob<ReplaceableData<TQueueJob>>
      | undefined
    const replacement = job?.data.replacement
    if (!job || !replacement) return

    const { name, data, opts } = this.addition(replacement)
    await job.remove()
    await (queue.add as AddOne<TQueueJob>)(name, data, opts)
  }

  private async loadKnownJob(
    projectId: string,
    jobId: string
  ): Promise<BullJob<QueueJobData<TQueueJob>>> {
    const queue = this.getQueue(projectId)
    const bullJob = (await queue.getJob(toBullMqJobId(jobId))) as
      | BullJob<QueueJobData<TQueueJob>>
      | undefined
    if (!bullJob) {
      throw new QueueError(`[Sixb] Unknown queue job '${jobId}'`)
    }
    return bullJob
  }

  private getQueue(projectId: string): BullQueue<QueueJobData<TQueueJob>> {
    if (this.closed) {
      throw new QueueError("[Sixb] BullMqQueues has been closed")
    }

    const existing = this.queuesByProject.get(projectId)
    if (existing) return existing

    // BullMQ forbids `:` in queue names, so per-tenant scoping goes in the prefix instead.
    // Redis keys end up as `${prefix}:${projectId}:{${laneId}}:...`, which matches the
    // `sixb:<projectId>:<lane>:...` layout documented for the provider.
    const prefix = `${this.shared.prefix}:${projectId}`
    const queue = new BullQueue<QueueJobData<TQueueJob>>(this.laneId, {
      connection: this.shared.connections.queueConnection,
      prefix,
    })
    queue.on("error", noop)
    this.queuesByProject.set(projectId, queue)
    return queue
  }

  private getWorker(projectId: string): BullWorker<QueueJobData<TQueueJob>> {
    if (this.closed) {
      throw new QueueError("[Sixb] BullMqQueues has been closed")
    }

    const existing = this.workersByProject.get(projectId)
    if (existing) return existing

    const prefix = `${this.shared.prefix}:${projectId}`
    const worker = new BullWorker<QueueJobData<TQueueJob>>(this.laneId, null, {
      connection: this.shared.connections.workerConnection,
      prefix,
      autorun: false,
      lockDuration: this.shared.defaultLeaseMs,
      stalledInterval: this.shared.stalledInterval,
      maxStalledCount: this.shared.maxStalledCount,
    })
    // BullMQ workers emit `error` when the stalled-check timer or a fetch hits a connection
    // problem (e.g., mid-shutdown). Unhandled, they bubble up as test failures; we swallow
    // them because the underlying command promise is already settled by BullMQ's own
    // `checkConnectionError` path.
    worker.on("error", noop)
    void worker.startStalledCheckTimer()

    this.workersByProject.set(projectId, worker)
    return worker
  }
}

function noop(): void {}

/** How many times a replace reads a job again that was claimed or settled while it read it. */
const REPLACE_ATTEMPTS = 5

/** A job a claim moved to active under its token. */
interface HeldJob<TQueueJob extends QueueJob> {
  readonly bullJob: BullJob<QueueJobData<TQueueJob>>
  readonly token: string
}

/**
 * Removes the job of an id when it has settled, in one step: `1` removed, `0` kept because it waits
 * or is held, `-1` none there. A settled job sits in the completed or failed set, and holds no lock.
 */
const REMOVE_IF_SETTLED = `
local jobKey, completed, failed = KEYS[1], KEYS[2], KEYS[3]
local jobId = ARGV[1]

if redis.call("EXISTS", jobKey) == 0 then return -1 end

local settled = redis.call("ZREM", completed, jobId) + redis.call("ZREM", failed, jobId)
if settled == 0 then return 0 end

redis.call("DEL", jobKey, jobKey .. ":logs")
return 1
`
const KEPT = 0

/** A job's data, with the job asked for in its place while a worker held it. */
type ReplaceableData<TQueueJob extends QueueJob> = QueueJobData<TQueueJob> & {
  readonly replacement?: QueueJobData<TQueueJob>
}

/** `Queue.add`, widened as `addBulk` is: a generic job type does not narrow BullMQ's names. */
type AddOne<TQueueJob extends QueueJob> = (
  name: string,
  data: QueueJobData<TQueueJob>,
  opts: object
) => Promise<unknown>

function stopStalledCheckTimer(worker: BullWorker): void {
  ;(worker as unknown as { stalledCheckStopper?: (() => void) | undefined }).stalledCheckStopper?.()
}

/**
 * BullMQ's `extendLock` does not throw on token mismatch — the underlying Lua script returns
 * `0` when the lock's current value is not the caller's token (or the key no longer exists).
 * Calling code needs that signal to return `null` from `renewLease` and to skip the claim in
 * the rare racing-stall-check window. This helper folds the error path and the silent-zero
 * path into a single boolean: `true` iff the lock was actually extended.
 */
async function extendLockOrZero(
  bullJob: BullJob,
  token: string,
  leaseMs: number
): Promise<boolean> {
  try {
    const result = await bullJob.extendLock(token, leaseMs)
    return Number(result) > 0
  } catch {
    return false
  }
}
