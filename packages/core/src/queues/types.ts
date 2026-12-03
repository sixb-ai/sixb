import type { VideoOutline } from "../artifacts/outline"
import type { VideoMediaFile, VideoSegment } from "../artifacts/video/export"
import type { FileRef } from "../blob-storage/types"
import type { SixbErrorCode, SixbFailure } from "../errors/types"
import type { JsonValue } from "../json"
import type {
  AiModelCallAccountingPayload,
  AiModelCallRecordPayload,
} from "../models/execution/types"
import type { ProjectionRunFailureCode } from "../projections/types"
import type { BranchEndpoint } from "../provider-endpoints"
import type { ProviderScope } from "../provider-scope"
import type { AgentRunFailureCode } from "../storage/agents/types"
import type { ArtifactFile, ArtifactReference } from "../storage/artifacts/types"
import type { PipelineRunFailureCode } from "../storage/pipeline-runs/types"
import type { SyncRunFailureCode } from "../storage/sync-runs/types"
import type { WorkflowRunFailureCode } from "../storage/workflow-runs/types"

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
export type SyncQueueJobFailureCode = SyncRunFailureCode
export type PipelineQueueJobFailureCode = PipelineRunFailureCode
export type ProjectionQueueJobFailureCode = ProjectionRunFailureCode
export type WorkflowQueueJobFailureCode = WorkflowRunFailureCode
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

export interface SyncRunRequestedQueueJob
  extends QueueJob<
    "sync.run.requested",
    {
      readonly runId: string
    }
  > {}

export interface PipelineRunRequestedQueueJob
  extends QueueJob<
    "pipeline.run.requested",
    {
      readonly runId: string
    }
  > {}

export interface ProjectionRunRequestedQueueJob
  extends QueueJob<
    "projection.run.requested",
    {
      readonly runId: string
    }
  > {}

export interface WorkflowRunRequestedQueueJob
  extends QueueJob<
    "workflow.run.requested",
    {
      readonly runId: string
    }
  > {}

/** Wake a durable wait edge; the worker resolves its type and current state from storage. */
export interface WorkflowRunResumeRequestedQueueJob
  extends QueueJob<
    "workflow.run.resume.requested",
    {
      readonly runId: string
      readonly nodeRunId: string
    }
  > {}

export type WorkflowQueueJob = WorkflowRunRequestedQueueJob | WorkflowRunResumeRequestedQueueJob

/**
 * An agent turn is requested for a thread. The payload points to the durable queued run created
 * with the user message; the worker transitions it to running and installs the delivery's execution
 * token when this job is claimed.
 */
export interface AgentRunRequestedQueueJob
  extends QueueJob<
    "agent.run.requested",
    {
      readonly runId: string
    }
  > {}

export interface AgentWorkflowNodeRequestedQueueJob
  extends QueueJob<
    "agent.workflow-node.requested",
    {
      readonly nodeRunId: string
    }
  > {}

export interface AgentAiUsageRecordRequestedQueueJob
  extends QueueJob<
    "agent.ai-usage.record.requested",
    {
      readonly record: AiModelCallRecordPayload
      readonly accounting: AiModelCallAccountingPayload
    }
  > {}

/**
 * Someone asked for a designed document's PDF: the render worker prints the version in a blank
 * sandbox of the project. One job per PDF, by its render key.
 */
export interface ArtifactPdfRequestedQueueJob
  extends QueueJob<
    "artifact.pdf.requested",
    {
      readonly artifactId: string
      readonly version: number
      /**
       * What the version printed when it was asked for: once its content changes, the job prints
       * nothing, and the next ask prints what it holds then.
       */
      readonly renderKey: string
      /**
       * The `document.html` it prints instead of the version's own: with the values its fields
       * read, as whoever asked reads them, written in.
       */
      readonly document?: FileRef
    }
  > {}

/**
 * A model call the provider keeps running after its request, such as a video generation: the
 * agent worker checks on it until it ends, so it settles even when no client asks again. One job
 * per call.
 */
export interface AgentModelCallCheckRequestedQueueJob
  extends QueueJob<
    "agent.model-call.check.requested",
    {
      readonly callId: string
    }
  > {}

export type AgentQueueJob =
  | AgentRunRequestedQueueJob
  | AgentWorkflowNodeRequestedQueueJob
  | AgentAiUsageRecordRequestedQueueJob
  | AgentModelCallCheckRequestedQueueJob

/** Internal lane hosted by ProjectionWorker. */
export type VectorIndexingQueueJob = QueueJob<
  "vector.index.requested",
  { readonly indexingId: string }
>

/**
 * Internal lane hosted by AgentWorker: a conversation's turns need their embeddings. One job per
 * thread, which indexes what changed since its index was last written.
 */
export type TurnIndexingQueueJob = QueueJob<
  "agent.thread.index.requested",
  { readonly threadId: string }
>

/** The `lake-retention` pass asks for one interval's retention; the payload says which. */
export interface LakeRetentionRequestedQueueJob
  extends QueueJob<
    "lake.retention.requested",
    {
      readonly intervalStart: string
    }
  > {}

/** Write a dataset's ingested changes to the lake. The job id names the flush request. */
export interface DatasetIngestFlushRequestedQueueJob
  extends QueueJob<
    "dataset.ingest.flush.requested",
    {
      readonly datasetId: string
    }
  > {}

export type LakeQueueJob = LakeRetentionRequestedQueueJob | DatasetIngestFlushRequestedQueueJob

/**
 * A canvas version's boards miss pictures: the render worker renders them in a blank sandbox of
 * the project, with the data the version's author can see. One job per artifact, which each write
 * that asks replaces: it names the latest revision asked for.
 */
export interface ArtifactPreviewsRequestedQueueJob
  extends QueueJob<
    "artifact.previews.requested",
    {
      readonly artifactId: string
      readonly version: number
      /**
       * When the version's content was last written as it was asked for, its `updatedAt` as ISO:
       * once its content is written again, the job renders nothing, and the write that asks for
       * it replaces it. Creating the version leaves its content, so its job still renders it.
       * Absent on jobs asked for before.
       */
      readonly updatedAt?: string
      /**
       * The version's query answers as its publisher read them when publishing, by name: a JSON
       * blob the boards read their queries from. Absent for a version without queries.
       */
      readonly queries?: FileRef
    }
  > {}

/**
 * A video or a sound was published that nothing has been derived from yet: the render worker
 * derives its proxy, poster, filmstrip, peaks, cuts and transcript in a blank sandbox of the
 * project. One job per digest, so a file published again asks nothing more.
 */
export interface ArtifactMediaRequestedQueueJob
  extends QueueJob<
    "artifact.media.requested",
    {
      /** The original, which the sandbox fetches by a download URL. */
      readonly file: FileRef
    }
  > {}

/**
 * Someone asked for a video version's MP4: the render worker assembles it once each of its
 * segments is rendered, asking for those still missing and looking again a few seconds later. One
 * job per export, by its key. It carries what the version held when asked, so it renders that
 * whatever the version holds since.
 */
export interface ArtifactVideoExportRequestedQueueJob
  extends QueueJob<
    "artifact.video.export.requested",
    {
      readonly artifactId: string
      readonly version: number
      /** What the export is made of, as `videoExportPlan` hashes it. */
      readonly key: string
      readonly outline: VideoOutline
      readonly files: readonly ArtifactFile[]
      readonly references: readonly ArtifactReference[]
      /** What its `artifact:` addresses resolved to, as whoever asked reads them. */
      readonly media: readonly VideoMediaFile[]
      /**
       * When it was asked for, as ISO, or retried since: past `VIDEO_EXPORT_JOB.waitMs`, it gives
       * up.
       */
      readonly askedAt: string
      /**
       * Asked again after a failure, in a job apart from the export's: it asks anew for each
       * segment still missing, then has the export look at once.
       */
      readonly retry?: boolean
      /** Its segments are asked for: it looks again whether they are rendered, asking nothing. */
      readonly waiting?: boolean
    }
  > {}

/**
 * An export needs one of its segments: the render worker renders a scene's frames alone, or mixes
 * the whole video's sound, in a blank sandbox of the project. One job per segment, by its key, so
 * exports that share one render it once.
 */
export interface ArtifactVideoSegmentRequestedQueueJob
  extends QueueJob<
    "artifact.video.segment.requested",
    {
      /** The export's artifact and version, which name it in logs and its download URLs. */
      readonly artifactId: string
      readonly version: number
      readonly key: string
      readonly segment: VideoSegment
      /** The video's frame, rate and length, which bound how long it may take. */
      readonly video: Pick<VideoOutline, "width" | "height" | "fps" | "durationMs">
      /**
       * The files it renders from, as the version held them when the export was asked for. A
       * scene's are those its frames are made of, its `index.html` keeping its scenes alone.
       */
      readonly files: readonly ArtifactFile[]
      readonly media: readonly VideoMediaFile[]
      /** A scene's frames in that project: from `from`, up to `to`. */
      readonly frames?: { readonly from: number; readonly to: number }
      /**
       * The export that asked for it, as it asked: once the segment is kept, or why it could not
       * be, that export looks again at once. Others that share the segment look on their own.
       */
      readonly waitingExport?: ArtifactVideoExportRequestedQueueJob["payload"]
    }
  > {}

/**
 * A video version's scenes miss their stills: the render worker snapshots each at its middle in a
 * blank sandbox of the project. One job per artifact, which each write that asks replaces.
 */
export interface ArtifactVideoStillsRequestedQueueJob
  extends QueueJob<
    "artifact.video.stills.requested",
    {
      readonly artifactId: string
      readonly version: number
      /** When the version's content was written as asked for: once written again, it renders nothing. */
      readonly updatedAt: string
      /** What its `artifact:` addresses resolved to, as its publisher reads them. */
      readonly media: readonly VideoMediaFile[]
    }
  > {}

/** What renders in a sandbox of the project: RenderWorker consumes it. */
export type RenderQueueJob =
  | ArtifactPdfRequestedQueueJob
  | ArtifactPreviewsRequestedQueueJob
  | ArtifactMediaRequestedQueueJob
  | ArtifactVideoExportRequestedQueueJob
  | ArtifactVideoSegmentRequestedQueueJob
  | ArtifactVideoStillsRequestedQueueJob

export interface Queues {
  /**
   * What this provider connects to, so a branch's sandbox may reach it: a branch runs with
   * production's keys, and its network lets through only the project's own services. A provider
   * that leaves it out is reached only where the deployment allows (`SIXB_BRANCH_ALLOW`).
   */
  readonly endpoints?: readonly BranchEndpoint[]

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
  readonly syncRuns: Queue<SyncRunRequestedQueueJob, SyncQueueJobFailureCode>
  readonly pipelines: Queue<PipelineRunRequestedQueueJob, PipelineQueueJobFailureCode>
  readonly projections: Queue<ProjectionRunRequestedQueueJob, ProjectionQueueJobFailureCode>
  readonly workflows: Queue<WorkflowQueueJob, WorkflowQueueJobFailureCode>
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
