import type { VideoOutline } from "../artifacts/outline"
import type { ArtifactVersionRef } from "../artifacts/version-ref"
import type { VideoMediaFile, VideoSegment } from "../artifacts/video/export"
import type { FileRef } from "../blob-storage/types"
import type { JsonValue } from "../json"
import type { ArtifactFile, ArtifactReference } from "../storage/artifacts/types"
import type { ClaimedJob, JobRef, JobStorage } from "../storage/jobs"
import type { JobHandler } from "./job-worker"

/** The lake worker writes a dataset's ingested changes to the lake. Keyed by the flush request. */
export interface DatasetIngestFlushJob {
  readonly datasetId: string
  /** Failed flushes in a row the inbox could not count, such as when storage refused the lease. */
  readonly failures?: number
}

/** The `lake-retention` pass asks for one interval's retention. Keyed by the interval's start. */
export interface LakeRetentionJob {
  readonly intervalStart: string
}

/** The orchestrator embeds a batch of objects for search by meaning. Keyed by the batch. */
export interface VectorIndexJob {
  readonly indexingId: string
}

/**
 * The orchestrator keeps a conversation's turn vectors current: one job per thread, which indexes
 * what changed since its index was last written.
 */
export interface AgentThreadIndexJob {
  readonly threadId: string
}

/**
 * The orchestrator checks on a model call the provider keeps running after its request, such as a
 * video generation, until it ends, so it settles even when no client asks again. One job per call.
 */
export interface AgentModelCallCheckJob {
  readonly callId: string
  /** Looks in a row that could not ask the provider: past a ceiling, the check gives up. */
  readonly failures?: number
}

/**
 * Someone asked for a designed document's PDF: the render worker prints the version in a blank
 * sandbox of the project. One job per PDF, by its render key.
 */
export interface ArtifactPdfJob {
  readonly artifactId: string
  readonly version: ArtifactVersionRef
  /**
   * What the version printed when it was asked for: once its content changes, the job prints
   * nothing, and the next ask prints what it holds then.
   */
  readonly renderKey: string
  /**
   * The `document.html` it prints instead of the version's own: with the values its fields read,
   * as whoever asked reads them, written in.
   */
  readonly document?: FileRef
}

/**
 * A canvas version's boards miss pictures: the render worker renders them in a blank sandbox of
 * the project, with the data the version's author can see. One job per artifact, which each write
 * that asks replaces: it names the latest revision asked for.
 */
export interface ArtifactPreviewsJob {
  readonly artifactId: string
  readonly version: number
  /**
   * When the version's content was last written as it was asked for, its `updatedAt` as ISO: once
   * its content is written again, the job renders nothing, and the write that asks for it replaces
   * it. Creating the version leaves its content, so its job still renders it.
   */
  readonly updatedAt?: string
  /**
   * The version's query answers as its publisher read them when publishing, by name: a JSON blob
   * the boards read their queries from. Absent for a version without queries.
   */
  readonly queries?: FileRef
}

/**
 * A video or a sound was published that nothing has been derived from yet: the render worker
 * derives its proxy, poster, filmstrip, peaks, cuts and transcript in a blank sandbox of the
 * project. One job per digest, so a file published again asks nothing more.
 */
export interface ArtifactMediaJob {
  /** The original, which the sandbox fetches by a download URL. */
  readonly file: FileRef
}

/**
 * Someone asked for a video version's MP4: the render worker assembles it once each of its
 * segments is rendered, asking for those still missing and looking again a few seconds later. One
 * job per export, by its key. It carries what the version held when asked, so it renders that
 * whatever the version holds since.
 */
export interface ArtifactVideoExportJob {
  readonly artifactId: string
  readonly version: number
  /** What the export is made of, as `videoExportPlan` hashes it. */
  readonly key: string
  readonly outline: VideoOutline
  readonly files: readonly ArtifactFile[]
  readonly references: readonly ArtifactReference[]
  /** What its `artifact:` addresses resolved to, as whoever asked reads them. */
  readonly media: readonly VideoMediaFile[]
  /** When it was asked for, as ISO, or retried since: past `VIDEO_EXPORT_JOB.waitMs`, it gives up. */
  readonly askedAt: string
  /**
   * Asked again after a failure, in a job apart from the export's: it asks anew for each segment
   * still missing, then has the export look at once.
   */
  readonly retry?: boolean
  /** Its segments are asked for: it looks again whether they are rendered, asking nothing. */
  readonly waiting?: boolean
}

/**
 * An export needs one of its segments: the render worker renders a scene's frames alone, or mixes
 * the whole video's sound, in a blank sandbox of the project. One job per segment, by its key, so
 * exports that share one render it once.
 */
export interface ArtifactVideoSegmentJob {
  /** The export's artifact and version, which name it in logs and its download URLs. */
  readonly artifactId: string
  readonly version: number
  readonly key: string
  readonly segment: VideoSegment
  /** The video's frame, rate and length, which bound how long it may take. */
  readonly video: Pick<VideoOutline, "width" | "height" | "fps" | "durationMs">
  /**
   * The files it renders from, as the version held them when the export was asked for. A scene's
   * are those its frames are made of, its `index.html` keeping its scenes alone.
   */
  readonly files: readonly ArtifactFile[]
  readonly media: readonly VideoMediaFile[]
  /** A scene's frames in that project: from `from`, up to `to`. */
  readonly frames?: { readonly from: number; readonly to: number }
  /**
   * The export that asked for it, as it asked: once the segment is kept, or why it could not be,
   * that export looks again at once. Others that share the segment look on their own.
   */
  readonly waitingExport?: ArtifactVideoExportJob
}

/**
 * A video version's scenes miss their stills: the render worker snapshots each at its middle in a
 * blank sandbox of the project. One job per artifact, which each write that asks replaces.
 */
export interface ArtifactVideoStillsJob {
  readonly artifactId: string
  readonly version: number
  /** When the version's content was written as asked for: once written again, it renders nothing. */
  readonly updatedAt: string
  /** What its `artifact:` addresses resolved to, as its publisher reads them. */
  readonly media: readonly VideoMediaFile[]
}

/**
 * A branch's copy of production is wanted, or wanted gone: a branch worker makes it, or drops it, as
 * its row says by then. One job per copy, by its name.
 */
export interface BranchCopyJob {
  readonly copy: string
}

/** Every kind of job the framework puts in `storage.jobs`, and what its payload holds. */
export interface JobPayloads {
  "dataset.ingest.flush": DatasetIngestFlushJob
  "lake.retention": LakeRetentionJob
  "vector.index": VectorIndexJob
  "agent.thread.index": AgentThreadIndexJob
  "agent.model-call.check": AgentModelCallCheckJob
  "artifact.pdf": ArtifactPdfJob
  "artifact.previews": ArtifactPreviewsJob
  "artifact.media": ArtifactMediaJob
  "artifact.video.export": ArtifactVideoExportJob
  "artifact.video.segment": ArtifactVideoSegmentJob
  "artifact.video.stills": ArtifactVideoStillsJob
  "branch.copy": BranchCopyJob
}

export type JobKind = keyof JobPayloads

/** A claimed job of one kind, as its handler reads it. */
export interface Job<K extends JobKind = JobKind> extends JobRef {
  readonly kind: K
  readonly payload: JobPayloads[K]
  /** This claim's attempt, from 1. */
  readonly attempt: number
}

export interface PutJob<K extends JobKind> extends Omit<Job<K>, "attempt"> {
  /** How long before a claim may take it. Defaults to 0. */
  readonly delayMs?: number
  /** Asks again for a job the key holds already; see `JobStorage.put`. */
  readonly replace?: boolean | "failed"
}

export type JobPut = Pick<JobStorage, "put">

/** Asks for a job of a kind the framework knows, with that kind's payload. */
export function putJob<K extends JobKind>(jobs: JobPut, job: PutJob<K>): Promise<void> {
  // Every payload is plain JSON by construction: ids, numbers, ISO times and file references.
  return jobs.put({ ...job, payload: job.payload as unknown as JsonValue })
}

/** Asks for the job again with `replace`: once its claim lets go, it waits as this. */
export function putJobAgain<K extends JobKind>(
  jobs: JobPut,
  job: Job<K>,
  again: { readonly payload?: JobPayloads[K]; readonly delayMs?: number } = {}
): Promise<void> {
  const { projectId, kind, key } = job
  return putJob(jobs, {
    projectId,
    kind,
    key,
    payload: again.payload ?? job.payload,
    ...(again.delayMs === undefined ? {} : { delayMs: Math.max(0, again.delayMs) }),
    replace: true,
  })
}

/** Each kind's handler, reading its kind's payload. */
export type JobHandlers = {
  readonly [K in JobKind]?: JobHandler<Job<K>>
}

/** The handlers a `JobWorker` runs, from handlers that read their kind's payload. */
export function jobHandlers(handlers: JobHandlers): Record<string, JobHandler> {
  const entries = Object.entries(handlers) as [JobKind, JobHandler<Job>][]

  // A kind's jobs are only ever put by `putJob`, with that kind's payload.
  const typed = (job: ClaimedJob) => job as unknown as Job
  return Object.fromEntries(
    entries.map(([kind, handler]): [string, JobHandler] => [
      kind,
      {
        run: (job, signal) => handler.run(typed(job), signal),
        ...(handler.giveUp
          ? {
              giveUp: (job: ClaimedJob, reason: string, signal: AbortSignal) =>
                handler.giveUp?.(typed(job), reason, signal) ?? Promise.resolve(),
            }
          : {}),
      },
    ])
  )
}

/** How a job names itself where an id is asked for, such as the execution a download is for. */
export function jobName(job: JobRef): string {
  return `${job.kind}:${job.key}`
}
