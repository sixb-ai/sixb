import type { JobStorage } from "../../storage/jobs"
import { everyMs, type MaintenancePass } from "../loop"

// Finished jobs are kept a day: an hour more or less before they go changes nothing.
const PURGE_EVERY_MS = 60 * 60_000
const PURGE_BUDGET_MS = 5 * 60_000

/** Deletes the project's jobs that finished a day ago, once an hour. */
export function jobsPass(input: {
  readonly projectId: string
  readonly jobs: Pick<JobStorage, "purge">
}): MaintenancePass {
  return everyMs({
    id: "jobs",
    intervalMs: PURGE_EVERY_MS,
    budgetMs: PURGE_BUDGET_MS,
    run: async () => {
      await input.jobs.purge({ projectId: input.projectId })
    },
  })
}
