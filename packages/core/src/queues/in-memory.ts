import { randomUUID } from "node:crypto"
import type { SixbErrorCode } from "../errors/types"
import { QueueError } from "./errors"
import { IndexedHeap } from "./indexed-heap"
import type {
  AgentQueueJob,
  AgentQueueJobFailureCode,
  ClaimedQueueJob,
  LakeQueueJob,
  NewQueueJob,
  PipelineQueueJobFailureCode,
  PipelineRunRequestedQueueJob,
  ProjectionQueueJobFailureCode,
  ProjectionRunRequestedQueueJob,
  Queue,
  QueueJob,
  QueueJobFailure,
  Queues,
  RenderQueueJob,
  SyncQueueJobFailureCode,
  SyncRunRequestedQueueJob,
  TurnIndexingQueueJob,
  VectorIndexingQueueJob,
  WorkflowQueueJob,
  WorkflowQueueJobFailureCode,
} from "./types"

type QueueRecordState = "queued" | "completed" | "failed"

interface QueueRecord<TQueueJob extends QueueJob = QueueJob> {
  readonly sequence: number
  readonly queueId: string
  job: TQueueJob
  availableAtMs: number
  readonly createdAtMs: number
  leaseExpiryMs: number | null
  // A leased job stays "queued" until a worker completes or fails it.
  state: QueueRecordState
  failure: QueueJobFailure | null
  leaseId: string | null
  claimedAt: string | null
  leaseExpiresAt: string | null
  /** The job asked for in its place while it was claimed: the id waits as it once settled. */
  replacement: TQueueJob | null
}

function assertNonEmpty(value: string, fieldName: string): void {
  if (value.trim().length === 0) {
    throw new QueueError(`[Sixb] Queue ${fieldName} must not be empty`)
  }
}

function parseTimestamp(value: string, fieldName: string): number {
  const timestamp = Date.parse(value)

  if (Number.isNaN(timestamp)) {
    throw new QueueError(`[Sixb] Queue ${fieldName} must be a valid timestamp`)
  }

  return timestamp
}

function assertPositiveNumber(value: number, fieldName: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new QueueError(`[Sixb] Queue ${fieldName} must be greater than 0`)
  }
}

function clearLease(record: QueueRecord): void {
  record.leaseId = null
  record.claimedAt = null
  record.leaseExpiresAt = null
  record.leaseExpiryMs = null
}

// Best-effort ordering is part of the contract; this keeps the in-memory provider deterministic.
function compareQueueRecords(left: QueueRecord, right: QueueRecord): number {
  const availableDifference = left.availableAtMs - right.availableAtMs
  if (availableDifference !== 0) return availableDifference
  const createdDifference = left.createdAtMs - right.createdAtMs
  if (createdDifference !== 0) return createdDifference

  return left.sequence - right.sequence
}

function createQueueJob<TQueueJob extends QueueJob>(
  projectId: string,
  newJob: NewQueueJob<TQueueJob>
): TQueueJob {
  const createdAt = new Date().toISOString()
  const availableAt = newJob.availableAt ?? createdAt
  parseTimestamp(availableAt, "availableAt")

  return {
    id: newJob.id ?? randomUUID(),
    projectId,
    createdAt,
    availableAt,
    attempt: 0,
    metadata: newJob.metadata ? structuredClone(newJob.metadata) : undefined,
    type: newJob.type,
    payload: structuredClone(newJob.payload),
  } as TQueueJob
}

/** Whether a worker holds the job now: it is queued under a lease that has not lapsed. */
function isLeased(record: QueueRecord, now: number): boolean {
  return record.state === "queued" && record.leaseExpiryMs !== null && record.leaseExpiryMs > now
}

function leaseExpiresAtMs(record: QueueRecord): number | null {
  return record.leaseExpiryMs
}

function eligibleAt(record: QueueRecord): number {
  return Math.max(record.availableAtMs, record.leaseExpiryMs ?? -Infinity)
}

// Largest delay `setTimeout` accepts; a waiting claim that wakes early just waits again.
const MAX_TIMER_DELAY_MS = 2_147_483_647

interface QueueLane {
  // Terminal records remain here for caller-id deduplication, never in the delivery indexes.
  readonly records: Map<string, QueueRecord>
  readonly ready: IndexedHeap<QueueRecord>
  readonly waiting: IndexedHeap<QueueRecord>
  /** Wakes claims waiting on this lane. */
  readonly waiters: Set<() => void>
}

function toClaimedQueueJob<TQueueJob extends QueueJob>(
  record: QueueRecord<TQueueJob>
): ClaimedQueueJob<TQueueJob> {
  if (!record.leaseId || !record.claimedAt || !record.leaseExpiresAt) {
    throw new QueueError(`[Sixb] Queue job '${record.job.id}' is not currently leased`)
  }

  return {
    leaseId: record.leaseId,
    claimedAt: record.claimedAt,
    leaseExpiresAt: record.leaseExpiresAt,
    job: structuredClone(record.job),
  }
}

class InMemoryQueueStore {
  private readonly projects = new Map<string, Map<string, QueueLane>>()
  private nextSequence = 1

  add<TQueueJob extends QueueJob>(projectId: string, queueId: string, job: TQueueJob): void {
    const lane = this.lane(projectId, queueId)
    const record: QueueRecord = {
      sequence: this.nextSequence++,
      queueId,
      job,
      availableAtMs: parseTimestamp(job.availableAt, "job.availableAt"),
      createdAtMs: parseTimestamp(job.createdAt, "job.createdAt"),
      leaseExpiryMs: null,
      state: "queued",
      failure: null,
      leaseId: null,
      claimedAt: null,
      leaseExpiresAt: null,
      replacement: null,
    }
    // A record this one replaces leaves the delivery indexes with it.
    const replaced = lane.records.get(job.id)
    if (replaced) {
      lane.ready.delete(replaced)
      lane.waiting.delete(replaced)
    }
    lane.records.set(job.id, record)
    this.schedule(projectId, record, Date.now())
  }

  find<TQueueJob extends QueueJob>(
    projectId: string,
    queueId: string,
    jobId: string
  ): QueueRecord<TQueueJob> | null {
    return (this.projects.get(projectId)?.get(queueId)?.records.get(jobId) ??
      null) as QueueRecord<TQueueJob> | null
  }

  schedule(projectId: string, record: QueueRecord, now: number): void {
    const lane = this.lane(projectId, record.queueId)
    if (record.state !== "queued") {
      lane.ready.delete(record)
      lane.waiting.delete(record)
    } else if (eligibleAt(record) <= now) {
      lane.waiting.delete(record)
      lane.ready.set(record)
    } else {
      lane.ready.delete(record)
      lane.waiting.set(record)
    }
    // Any change can make a job claimable or move the next due time; waiters look again.
    for (const wake of lane.waiters) wake()
  }

  /** Resolves when the lane changes, its next delayed job or lease comes due, or `signal` aborts. */
  waitForWork(projectId: string, queueId: string, signal: AbortSignal): Promise<void> {
    const lane = this.lane(projectId, queueId)
    const next = lane.waiting.peek()
    const dueInMs = next ? eligibleAt(next) - Date.now() : MAX_TIMER_DELAY_MS
    return new Promise((resolve) => {
      // Always armed: like a blocking read on a socket, a waiting claim keeps its process alive.
      const timer = setTimeout(wake, Math.min(dueInMs, MAX_TIMER_DELAY_MS))
      function wake(): void {
        clearTimeout(timer)
        lane.waiters.delete(wake)
        signal.removeEventListener("abort", wake)
        resolve()
      }
      lane.waiters.add(wake)
      signal.addEventListener("abort", wake, { once: true })
    })
  }

  takeReady<TQueueJob extends QueueJob>(
    projectId: string,
    queueId: string,
    now: number,
    limit: number
  ): QueueRecord<TQueueJob>[] {
    const lane = this.projects.get(projectId)?.get(queueId)
    if (!lane) return []
    // Wake delayed jobs and expired leases, then order all ready jobs by the original contract.
    // A lease expiry controls eligibility, not the priority of a redelivered job.
    while (lane.waiting.peek() && eligibleAt(lane.waiting.peek()!) <= now) {
      lane.ready.set(lane.waiting.pop()!)
    }
    const selected: QueueRecord[] = []
    while (selected.length < limit) {
      const record = lane.ready.peek()
      if (!record || record.availableAtMs > now) break
      lane.ready.pop()
      // A backwards wall-clock adjustment can make a previously expired lease live again.
      if (eligibleAt(record) > now) lane.waiting.set(record)
      else selected.push(record)
    }
    return selected as QueueRecord<TQueueJob>[]
  }

  private lane(projectId: string, queueId: string): QueueLane {
    let queues = this.projects.get(projectId)
    if (!queues) {
      queues = new Map()
      this.projects.set(projectId, queues)
    }
    let lane = queues.get(queueId)
    if (!lane) {
      lane = {
        records: new Map(),
        ready: new IndexedHeap(compareQueueRecords),
        waiting: new IndexedHeap(
          (left, right) => eligibleAt(left) - eligibleAt(right) || left.sequence - right.sequence
        ),
        waiters: new Set(),
      }
      queues.set(queueId, lane)
    }
    return lane
  }
}

class InMemoryQueue<TQueueJob extends QueueJob, TFailureCode extends SixbErrorCode>
  implements Queue<TQueueJob, TFailureCode>
{
  constructor(
    private readonly store: InMemoryQueueStore,
    private readonly queueId: string
  ) {
    assertNonEmpty(queueId, "queueId")
  }

  async enqueue(params: {
    projectId: string
    jobs: readonly NewQueueJob<TQueueJob>[]
  }): Promise<readonly TQueueJob[]> {
    assertNonEmpty(params.projectId, "projectId")

    if (params.jobs.length === 0) {
      return []
    }

    const createdJobs = params.jobs.map((job) => {
      if (job.id !== undefined) assertNonEmpty(job.id, "job.id")
      const existing = job.id
        ? this.store.find<TQueueJob>(params.projectId, this.queueId, job.id)
        : null
      if (existing && !job.replace) return existing.job
      if (existing?.state === "queued" && job.replace === "settled") return existing.job

      const created = createQueueJob(params.projectId, job)

      // A claimed job finishes its delivery first; the id then waits as this one.
      if (existing && isLeased(existing, Date.now())) {
        existing.replacement = created
        return created
      }

      this.store.add(params.projectId, this.queueId, created)
      return created
    })

    return createdJobs.map((job) => structuredClone(job))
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

    const limit = Math.trunc(params.limit ?? 1)
    if (!(limit > 0)) {
      return []
    }

    const leaseMs = params.leaseMs ?? 30_000
    assertPositiveNumber(leaseMs, "leaseMs")

    for (;;) {
      if (params.signal?.aborted) return []
      const now = Date.now()
      const claimedAt = new Date(now).toISOString()
      // Validate before removing candidates, and cache the same millisecond precision we return.
      const leaseExpiry = new Date(now + leaseMs)
      const leaseExpiresAt = leaseExpiry.toISOString()
      const claimable = this.store.takeReady<TQueueJob>(params.projectId, this.queueId, now, limit)
      if (claimable.length === 0 && params.signal) {
        await this.store.waitForWork(params.projectId, this.queueId, params.signal)
        continue
      }

      // A job replaced while its lease lapsed waits as its replacement instead.
      const replaced = claimable.filter((record) => record.replacement)
      for (const record of replaced) this.settleReplaced(params.projectId, record)
      if (replaced.length === claimable.length && replaced.length > 0) continue

      return claimable.flatMap((record) => {
        if (replaced.includes(record)) return []

        // Attempts count claims so redelivery after lease expiry or retry is visible to workers.
        record.job = {
          ...record.job,
          attempt: record.job.attempt + 1,
        }
        record.leaseId = randomUUID()
        record.claimedAt = claimedAt
        record.leaseExpiresAt = leaseExpiresAt
        record.leaseExpiryMs = leaseExpiry.getTime()
        this.store.schedule(params.projectId, record, now)

        return [toClaimedQueueJob(record)]
      })
    }
  }

  async complete(params: { projectId: string; jobId: string; leaseId: string }): Promise<void> {
    const record = this.requireActiveLease(params)
    if (this.settleReplaced(params.projectId, record)) return

    record.state = "completed"
    clearLease(record)
    this.store.schedule(params.projectId, record, Date.now())
  }

  async retry(params: {
    projectId: string
    jobId: string
    leaseId: string
    availableAt?: string
  }): Promise<void> {
    const record = this.requireActiveLease(params)
    if (this.settleReplaced(params.projectId, record)) return

    const availableAt = params.availableAt ?? new Date().toISOString()
    const availableAtMs = parseTimestamp(availableAt, "availableAt")

    record.availableAtMs = availableAtMs
    record.job = {
      ...record.job,
      availableAt,
    }
    clearLease(record)
    this.store.schedule(params.projectId, record, Date.now())
  }

  async fail(params: {
    projectId: string
    jobId: string
    leaseId: string
    failure: QueueJobFailure<TFailureCode>
  }): Promise<void> {
    const record = this.requireActiveLease(params)
    if (this.settleReplaced(params.projectId, record)) return

    record.state = "failed"
    record.failure = structuredClone(params.failure)
    clearLease(record)
    this.store.schedule(params.projectId, record, Date.now())
  }

  async renewLease(params: {
    projectId: string
    jobId: string
    leaseId: string
    leaseMs: number
  }): Promise<ClaimedQueueJob<TQueueJob> | null> {
    assertPositiveNumber(params.leaseMs, "leaseMs")

    const record = this.store.find<TQueueJob>(params.projectId, this.queueId, params.jobId)
    if (!record || record.state !== "queued") {
      return null
    }

    const now = Date.now()
    const expiresAt = leaseExpiresAtMs(record)
    if (record.leaseId !== params.leaseId || expiresAt === null) {
      return null
    }

    if (expiresAt <= now) {
      return null
    }

    const leaseExpiry = new Date(now + params.leaseMs)
    record.leaseExpiresAt = leaseExpiry.toISOString()
    record.leaseExpiryMs = leaseExpiry.getTime()
    this.store.schedule(params.projectId, record, now)
    return toClaimedQueueJob(record)
  }

  /** Puts the job asked for in a claimed one's place, if any: its delivery is over. */
  private settleReplaced(projectId: string, record: QueueRecord<TQueueJob>): boolean {
    if (!record.replacement) return false

    this.store.add(projectId, this.queueId, record.replacement)
    return true
  }

  private requireActiveLease(params: {
    projectId: string
    jobId: string
    leaseId: string
  }): QueueRecord<TQueueJob> {
    assertNonEmpty(params.projectId, "projectId")
    assertNonEmpty(params.jobId, "jobId")
    assertNonEmpty(params.leaseId, "leaseId")

    const record = this.store.find<TQueueJob>(params.projectId, this.queueId, params.jobId)

    if (!record) {
      throw new QueueError(`[Sixb] Unknown queue job '${params.jobId}'`)
    }

    if (record.state !== "queued") {
      throw new QueueError(`[Sixb] Queue job '${params.jobId}' is no longer active`)
    }

    if (record.leaseId !== params.leaseId || !record.leaseExpiresAt) {
      throw new QueueError(`[Sixb] Lease mismatch for queue job '${params.jobId}'`)
    }

    const expiresAt = leaseExpiresAtMs(record)
    if (expiresAt === null || expiresAt <= Date.now()) {
      throw new QueueError(`[Sixb] Lease for queue job '${params.jobId}' has expired`)
    }

    return record
  }
}

export class InMemoryQueues implements Queues {
  readonly scope = "process" as const
  private readonly store = new InMemoryQueueStore()

  readonly vectorIndexing = new InMemoryQueue<
    VectorIndexingQueueJob,
    "internal.unexpected" | "runtime.cancelled"
  >(this.store, "vector.indexing")
  readonly turnIndexing = new InMemoryQueue<
    TurnIndexingQueueJob,
    "internal.unexpected" | "runtime.cancelled"
  >(this.store, "turn.indexing")
  readonly lake = new InMemoryQueue<LakeQueueJob, "internal.unexpected" | "runtime.cancelled">(
    this.store,
    "lake"
  )
  readonly renders = new InMemoryQueue<RenderQueueJob, "internal.unexpected" | "runtime.cancelled">(
    this.store,
    "renders"
  )
  readonly syncRuns = new InMemoryQueue<SyncRunRequestedQueueJob, SyncQueueJobFailureCode>(
    this.store,
    "sync.runs"
  )
  readonly pipelines = new InMemoryQueue<PipelineRunRequestedQueueJob, PipelineQueueJobFailureCode>(
    this.store,
    "pipeline.runs"
  )
  readonly projections = new InMemoryQueue<
    ProjectionRunRequestedQueueJob,
    ProjectionQueueJobFailureCode
  >(this.store, "projection.runs")
  readonly workflows = new InMemoryQueue<WorkflowQueueJob, WorkflowQueueJobFailureCode>(
    this.store,
    "workflow.runs"
  )
  readonly agents = new InMemoryQueue<AgentQueueJob, AgentQueueJobFailureCode>(
    this.store,
    "agent.runs"
  )

  /** Nothing to reach: the store is a field of this object. */
  health(): Promise<void> {
    return Promise.resolve()
  }
}
