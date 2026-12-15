/**
 * Every id a job goes by, in one place. A queue provider keeps the id of a settled job and ignores a
 * new job under it, so what brings a run back can never reuse the run's own id: each of these names
 * the one thing it asks for, so that however many ask, it makes one job. A run's first job goes
 * under the run's id.
 */

/** A trigger joining a run that has not started. However many join, the run gets one job. */
export function joinJobId(runId: string): string {
  return `${runId}:join`
}

/**
 * One queuing of a run, named by when it was queued. A run queued again after its publication
 * failed may have had its own job, or its joins', settled already, and so may a run the `runs`
 * pass finds still queued: this id is new for every queuing, and the same however often it is
 * asked for while the run waits.
 */
export function queuedJobId(runId: string, queuedAt: Date): string {
  return `${runId}:queued:${queuedAt.getTime()}`
}

/** A finished run waking the one that waited for it. */
export function wakeJobId(runId: string, finishedRunId: string): string {
  return `${runId}:wake:${finishedRunId}`
}

/**
 * A waiting workflow run that is due. Every wake asks under this id with `replace`, so however many
 * wake the run, it keeps one job, and one already settled is delivered again.
 */
export function resumeJobId(runId: string): string {
  return `${runId}:resume`
}

/** The `runs` pass bringing back a running run. Stable per attempt: once is enough. */
export function recoverJobId(runId: string, attempt: number): string {
  return `${runId}:recover:${attempt}`
}

/** One flush request of a dataset, however many deliveries it covers. */
export function ingestFlushJobId(datasetId: string, request: number): string {
  return `ingest-flush:${datasetId}:${request}`
}

/** One interval's retention, so a restart or a second orchestrator requests nothing more. */
export function lakeRetentionJobId(intervalStart: string): string {
  return `lake-retention:${intervalStart}`
}
