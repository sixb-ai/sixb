import type { SixbErrorCode, SixbFailure } from "../errors/types"
import type { JsonValue } from "../json"
import type {
  AiModelCallAccountingPayload,
  AiModelCallRecordPayload,
} from "../models/execution/types"
import type { ProviderScope } from "../provider-scope"
import type { AgentRunFailureCode } from "../storage/agents/types"
import type { JobPayloads } from "../workers/job-kinds"

export interface QueueJobEnvelope {
  readonly id: string
  readonly projectId: string
  readonly createdAt: string
  readonly availableAt: string
  /** Increments each time the job is claimed, including redelivery after retries or lease expiry. */
  readonly attempt: number
  readonly metadata?: Readonly<Record<string, JsonValue>>
}

export interface QueueJob<TType extends string = string, TPayload = unknown>
  extends QueueJobEnvelope {
  readonly type: TType
  readonly payload: TPayload
}

export type NewQueueJob<TQueueJob extends QueueJob> =
  TQueueJob extends QueueJob<infer TType, infer TPayload>
    ? {
        /** Stable provider-level id used to make enqueue idempotent when supplied. */
        readonly id?: string
        readonly type: TType
        readonly payload: TPayload
        readonly availableAt?: string
        readonly metadata?: Readonly<Record<string, JsonValue>>
        /**
         * With `id`, this job takes the place of the job of that id instead of being dropped as
         * its repeat, so one id keeps at most one job waiting, the latest asked for:
         *
         * - One waiting is replaced: its payload, metadata and `availableAt` become this job's.
         * - One settled, completed or failed, is delivered again as this job.
         * - One claimed keeps its delivery. Once it is settled, however it is, or its lease lapses,
         *   the id waits as this job.
         *
         * Either way the job starts again at attempt 0.
         */
        readonly replace?: boolean
      }
    : never

/** Portable terminal failure handed to a queue provider when a claimed job is abandoned. */
export type QueueJobFailure<TCode extends SixbErrorCode = SixbErrorCode> = SixbFailure<TCode>

/** Lane-specific aliases keep each primitive free to evolve its failure vocabulary independently. */
export type AgentQueueJobFailureCode = AgentRunFailureCode

export interface ClaimedQueueJob<TQueueJob extends QueueJob = QueueJob> {
  /** Opaque acknowledgement token for this specific claim attempt. */
  readonly leaseId: string
  readonly claimedAt: string
  /** After this time, another worker may claim the job again if it was not acknowledged. */
  readonly leaseExpiresAt: string
  readonly job: TQueueJob
}

export interface Queue<
  TQueueJob extends QueueJob,
  TFailureCode extends SixbErrorCode = SixbErrorCode,
> {
  /**
   * Adds durable work to the lane. Jobs become claimable at `availableAt`, or immediately.
   * Repeating a caller-supplied job id is idempotent while that job remains in the provider,
   * unless the repeat says `replace`.
   */
  enqueue(params: {
    projectId: string
    jobs: readonly NewQueueJob<TQueueJob>[]
  }): Promise<readonly TQueueJob[]>

  /**
   * Worker read path.
   *
   * Returns currently visible jobs and leases them to the caller so they can
   * be processed safely. Claimed jobs must later be completed, retried, or
   * failed with the returned lease id.
   *
   * `leaseMs` is the visibility timeout for this claim. If the lease expires
   * before the job is acknowledged, the job may be delivered again.
   *
   * Without `signal`, returns at once, possibly empty. With `signal`, waits for work instead:
   * it resolves once it claims at least one job, and empty only after `signal` aborts.
   */
  claim(params: {
    projectId: string
    workerId: string
    limit?: number
    leaseMs?: number
    signal?: AbortSignal
  }): Promise<readonly ClaimedQueueJob<TQueueJob>[]>

  /** Acknowledges successful processing and removes the claimed job from delivery. */
  complete(params: { projectId: string; jobId: string; leaseId: string }): Promise<void>

  /**
   * Releases the current lease and makes the job visible again now or at `availableAt`.
   *
   * The next successful claim will increment `attempt`.
   */
  retry(params: {
    projectId: string
    jobId: string
    leaseId: string
    availableAt?: string
  }): Promise<void>

  /**
   * Marks the claimed job as terminally failed so it will not be delivered again.
   *
   * The failure explains this terminal settlement; `retryable` may still be true when a worker's
   * policy exhausted its attempts. Queue providers may project the record into their native failed
   * job diagnostics. A queryable dead-letter history is deliberately a separate contract.
   */
  fail(params: {
    projectId: string
    jobId: string
    leaseId: string
    failure: QueueJobFailure<TFailureCode>
  }): Promise<void>

  /** Extends an active lease. Returns `null` if the lease was already lost, expired, or completed. */
  renewLease?(params: {
    projectId: string
    jobId: string
    leaseId: string
    leaseMs: number
  }): Promise<ClaimedQueueJob<TQueueJob> | null>
}

export interface AgentAiUsageRecordRequestedQueueJob
  extends QueueJob<
    "agent.ai-usage.record.requested",
    {
      readonly record: AiModelCallRecordPayload
      readonly accounting: AiModelCallAccountingPayload
    }
  > {}

export interface ArtifactPdfRequestedQueueJob
  extends QueueJob<"artifact.pdf.requested", JobPayloads["artifact.pdf"]> {}

export interface AgentModelCallCheckRequestedQueueJob
  extends QueueJob<"agent.model-call.check.requested", JobPayloads["agent.model-call.check"]> {}

/**
 * What the agent worker does beside its turns and workflow agent nodes, which it claims from their
 * tables: model-call work that outlives the call.
 */
export type AgentQueueJob =
  | AgentAiUsageRecordRequestedQueueJob
  | AgentModelCallCheckRequestedQueueJob

export type VectorIndexingQueueJob = QueueJob<"vector.index.requested", JobPayloads["vector.index"]>

export type TurnIndexingQueueJob = QueueJob<
  "agent.thread.index.requested",
  JobPayloads["agent.thread.index"]
>

export interface LakeRetentionRequestedQueueJob
  extends QueueJob<"lake.retention.requested", JobPayloads["lake.retention"]> {}

export interface DatasetIngestFlushRequestedQueueJob
  extends QueueJob<"dataset.ingest.flush.requested", JobPayloads["dataset.ingest.flush"]> {}

export type LakeQueueJob = LakeRetentionRequestedQueueJob | DatasetIngestFlushRequestedQueueJob

export interface ArtifactPreviewsRequestedQueueJob
  extends QueueJob<"artifact.previews.requested", JobPayloads["artifact.previews"]> {}

export interface ArtifactMediaRequestedQueueJob
  extends QueueJob<"artifact.media.requested", JobPayloads["artifact.media"]> {}

export interface ArtifactVideoExportRequestedQueueJob
  extends QueueJob<"artifact.video.export.requested", JobPayloads["artifact.video.export"]> {}

export interface ArtifactVideoSegmentRequestedQueueJob
  extends QueueJob<"artifact.video.segment.requested", JobPayloads["artifact.video.segment"]> {}

export interface ArtifactVideoStillsRequestedQueueJob
  extends QueueJob<"artifact.video.stills.requested", JobPayloads["artifact.video.stills"]> {}

/** What renders in a sandbox of the project: RenderWorker consumes it. */
export type RenderQueueJob =
  | ArtifactPdfRequestedQueueJob
  | ArtifactPreviewsRequestedQueueJob
  | ArtifactMediaRequestedQueueJob
  | ArtifactVideoExportRequestedQueueJob
  | ArtifactVideoSegmentRequestedQueueJob
  | ArtifactVideoStillsRequestedQueueJob

export interface Queues {
  readonly vectorIndexing: Queue<
    VectorIndexingQueueJob,
    "internal.unexpected" | "runtime.cancelled"
  >
  /**
   * Keeping each conversation's turn vectors current, so the Agent can search earlier
   * conversations. AgentWorker consumes this lane beside its own, so an embedding model's latency
   * or a back-fill never takes the slot a turn waits for.
   */
  readonly turnIndexing: Queue<TurnIndexingQueueJob, "internal.unexpected" | "runtime.cancelled">
  /**
   * Lake work the framework runs in a worker rather than in the process that asks for it: the
   * retention of replaced dataset versions and their files, and writing ingested changes.
   * LakeWorker consumes this lane, so lake work never waits behind a sync or takes its slot.
   */
  readonly lake: Queue<LakeQueueJob, "internal.unexpected" | "runtime.cancelled">
  /**
   * What the framework renders in a sandbox of the project: a designed document's PDF, the
   * pictures of a canvas's boards, what is derived of a video or a sound, and a video's stills and
   * MP4. RenderWorker
   * consumes this lane, so a render never waits behind an agent's run or takes its slot.
   */
  readonly renders: Queue<RenderQueueJob, "internal.unexpected" | "runtime.cancelled">
  readonly agents: Queue<AgentQueueJob, AgentQueueJobFailureCode>

  /**
   * Whether these queues can be shared across processes.
   *
   * A `"process"` provider gives every role its own private lane, so jobs are
   * enqueued where nobody claims them and the system looks alive while doing
   * nothing. Production roles refuse to start against one. See
   * {@link ProviderScope} for why it is required rather than inferred.
   */
  readonly scope: ProviderScope

  /**
   * Reports whether the backing service is reachable, without enqueueing or claiming.
   *
   * The only read-only member of this contract, and required for that reason: `sixb check`
   * used to paint its queues row green without a round trip, and an optional probe would
   * have left the same hole open for anyone who skipped it. Resolve when reachable, throw
   * otherwise — the message reaches an operator, so it has to name the condition.
   */
  health(): Promise<void>

  /** Release external resources. Optional: a provider that owns none omits it. */
  close?(): void | Promise<void>
}
