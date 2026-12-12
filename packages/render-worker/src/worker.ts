import type { Storage } from "@sixb/core"
import {
  BOARD_PREVIEW_JOB,
  DOCUMENT_PDF_JOB,
  MEDIA_JOB,
  VIDEO_EXPORT_JOB,
  VIDEO_SEGMENT_JOB,
  VIDEO_STILLS_JOB,
} from "@sixb/core/internal/artifacts/publish"
import {
  type Job,
  type JobHandler,
  type JobHandlers,
  JobWorker,
  jobHandlers,
  RetryLater,
  type WorkerBudget,
} from "@sixb/core/internal/workers"
import { renderBoardPreviews } from "./board-previews"
import { failDocumentPdf, printDocumentPdf } from "./document-pdf"
import type { RenderHost } from "./host"
import { deriveArtifactMedia, failArtifactMedia, mediaAttempts } from "./media"
import type { RenderDownloadHost } from "./sandbox"
import { assembleVideoExport, failVideoExport } from "./video-export"
import { failVideoSegment, renderVideoSegment, segmentName } from "./video-segment"
import { failVideoStills, renderVideoStills } from "./video-stills"

/** Two at a time: each render is a sandbox and a browser. */
const DEFAULT_CONCURRENCY = 2

/** The jobs a render worker runs: what its kind counts to start one. */
export const RENDER_JOBS = [
  "artifact.pdf",
  "artifact.previews",
  "artifact.media",
  "artifact.video.export",
  "artifact.video.segment",
  "artifact.video.stills",
] as const

export interface RenderWorkerHost extends RenderHost, RenderDownloadHost {
  readonly storage: RenderHost["storage"] & RenderDownloadHost["storage"] & Pick<Storage, "jobs">
  readonly blobStorage: RenderHost["blobStorage"] & RenderDownloadHost["blobStorage"]
}

export interface RenderWorkerOptions {
  /** Maximum renders this worker runs at once. Defaults to 2. */
  readonly concurrency?: number
  /** Holds the worker to its size and memory, as one started for a size is. */
  readonly budget?: WorkerBudget
}

/** How a render that failed goes on: tried again after its backoff, or given up on. */
interface RenderPolicy {
  readonly attempts: number
  readonly backoffMs: number
}

/**
 * Runs the `artifact.*` jobs: what the framework renders in a blank sandbox of the project, a
 * designed document's PDF, the pictures of a canvas's boards, what is derived of a video or a
 * sound, and a video's stills and MP4, so a render never waits behind an agent's run or takes its
 * slot. A render that fails is tried again after its own backoff, a few times; then it keeps why,
 * and its job ends.
 */
export class RenderWorker extends JobWorker {
  constructor(host: RenderWorkerHost, options: RenderWorkerOptions = {}) {
    super({
      projectId: host.id,
      jobs: host.storage.jobs,
      kinds: jobHandlers({
        "artifact.pdf": renderKind((job) => ({
          run: (signal) => printDocumentPdf({ host, job, signal }),
          policy: DOCUMENT_PDF_JOB,
          // A PDF is derived too: after a few attempts, whoever asked hears there is none.
          failed: `print ${name(job)} to PDF`,
          giveUp: () => failDocumentPdf({ host, job }),
          unkept: `keep why ${name(job)} did not print`,
        })),

        "artifact.previews": renderKind((job) => ({
          run: (signal) => renderBoardPreviews({ host, job, signal }),
          policy: BOARD_PREVIEW_JOB,
          // Pictures are derived: after a few attempts, the boards keep their outlines.
          failed: `picture the boards of ${name(job)}`,
        })),

        "artifact.media": renderKind((job) => {
          const { file } = job.payload
          return {
            run: (signal) => deriveArtifactMedia({ host, job, signal }),
            policy: MEDIA_JOB,
            // What is derived of a media is too: after a few attempts, what is still pending
            // failed, and the file plays as it is. Counted in what is kept, across the jobs a lost
            // one is asked for again by.
            attempts: () => mediaAttempts({ host, job }).catch(() => job.attempt),
            failed: `derive '${file.fileName ?? file.digest}'`,
            giveUp: () => failArtifactMedia({ host, job }),
            unkept: `keep why '${file.digest}' was not derived`,
          }
        }),

        // A video's segment, or its export: after a few attempts, whoever waits for its MP4 hears
        // which part could not be made, until they ask again.
        "artifact.video.export": renderKind((job) => ({
          run: (signal) => assembleVideoExport({ host, job, signal }),
          policy: VIDEO_EXPORT_JOB,
          failed: `assemble the MP4 of ${name(job)}`,
          giveUp: () => failVideoExport({ host, job }),
          unkept: `keep why ${name(job)} was not assembled`,
        })),

        "artifact.video.segment": renderKind((job) => ({
          run: (signal) => renderVideoSegment({ host, job, signal }),
          policy: VIDEO_SEGMENT_JOB,
          failed: `render ${segmentName(job)}`,
          giveUp: () => failVideoSegment({ host, job }),
          unkept: `keep why ${segmentName(job)} did not render`,
        })),

        // Stills are derived: after a few attempts, the scenes show without them.
        "artifact.video.stills": renderKind((job) => ({
          run: (signal) => renderVideoStills({ host, job, signal }),
          policy: VIDEO_STILLS_JOB,
          failed: `snapshot the scenes of ${name(job)}`,
          giveUp: () => failVideoStills({ host, job }),
          unkept: `keep why ${name(job)} was not snapshotted`,
        })),
      } satisfies Required<Pick<JobHandlers, RenderKind>>),
      slots: options.concurrency ?? DEFAULT_CONCURRENCY,
      budget: options.budget,
    })
  }
}

type RenderKind = (typeof RENDER_JOBS)[number]

interface Render {
  readonly run: (signal: AbortSignal) => Promise<void>
  readonly policy: RenderPolicy
  /** What could not be done, for the log: "Could not <failed>." */
  readonly failed: string
  readonly attempts?: () => Promise<number>
  /** Keeps why the render was given up, where whoever waits for it reads it. */
  readonly giveUp?: () => Promise<void>
  readonly unkept?: string
}

/**
 * A render kind's handler. One that keeps why it was given up keeps it too when its job runs out
 * of attempts at a claim, its workers lost before any could finish it.
 */
function renderKind<K extends RenderKind>(describe: (job: Job<K>) => Render): JobHandler<Job<K>> {
  const handler: JobHandler<Job<K>> = {
    run: (job, signal) => render(job, signal, describe(job)),
    giveUp: async (job) => {
      await describe(job).giveUp?.()
    },
  }
  return handler
}

/**
 * Runs a render. One that fails is tried again after its backoff, as `RetryLater`: the store
 * spends the attempt, and a newer ask, waiting as the job's replacement, still takes its place.
 * Past its attempts, it keeps why, and the job ends. A stop hands the job back.
 */
async function render(job: Job, signal: AbortSignal, input: Render): Promise<void> {
  try {
    await input.run(signal)
  } catch (error) {
    if (signal.aborted) throw error

    console.error(`[SixbRenderWorker] Could not ${input.failed}.`, error)
    const attempts = input.attempts ? await input.attempts() : job.attempt
    if (attempts < input.policy.attempts) {
      throw new RetryLater(input.policy.backoffMs, { cause: error })
    }

    await input.giveUp?.().catch((failure: unknown) => {
      console.error(`[SixbRenderWorker] Could not ${input.unkept}.`, failure)
    })
  }
}

/** How logs name the version a render is for. */
function name(
  job: Job<"artifact.pdf" | "artifact.previews" | "artifact.video.export" | "artifact.video.stills">
): string {
  return `'${job.payload.artifactId}' version ${job.payload.version}`
}
