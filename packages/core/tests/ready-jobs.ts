import type { JobStorage } from "../src/storage/jobs"
import type { JobKind, JobPayloads } from "../src/workers/job-kinds"

/** What the render worker claims. */
export const RENDER_KINDS = [
  "artifact.pdf",
  "artifact.previews",
  "artifact.media",
  "artifact.video.export",
  "artifact.video.segment",
  "artifact.video.stills",
] as const satisfies readonly JobKind[]

/** A job as a test reads it: what it is, and what it holds. */
export type ReadyJob<K extends JobKind = JobKind> = {
  [Kind in K]: { readonly kind: Kind; readonly key: string; readonly payload: JobPayloads[Kind] }
}[K]

/** Every job of these kinds ready now, oldest first, as a worker claims it, each done once claimed. */
export async function takeJobs<K extends JobKind = (typeof RENDER_KINDS)[number]>(
  jobs: Pick<JobStorage, "claimNext" | "complete">,
  projectId: string,
  kinds: readonly K[] = RENDER_KINDS as readonly JobKind[] as readonly K[]
): Promise<ReadyJob<K>[]> {
  const taken: ReadyJob<K>[] = []
  for (;;) {
    const job = await jobs.claimNext({ projectId, kinds })
    if (!job) return taken

    const { kind, key, payload, execution } = job
    await jobs.complete({ projectId, kind, key, executionToken: execution.token })
    // A kind's jobs are only ever put by `putJob`, with that kind's payload.
    taken.push({ kind, key, payload } as unknown as ReadyJob<K>)
  }
}
