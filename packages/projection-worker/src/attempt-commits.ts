import type { ClaimedProjectionExecution, ProjectionWorkerContext } from "./types"

/**
 * Tells the run that this attempt committed part of its version, once: enough for the run to count
 * as getting on (`replacement-stall.ts`), even while the attempt reads again what an earlier one
 * had read, or removes what the version no longer has after it read everything.
 */
export class AttemptCommits {
  private recorded: Promise<unknown> | undefined

  constructor(
    private readonly runtime: ProjectionWorkerContext,
    private readonly execution: ClaimedProjectionExecution
  ) {}

  readonly record = (): void => {
    if (this.recorded) return

    const { run, execution } = this.execution
    this.recorded = this.runtime.projectionRunsStorage
      .update({
        projectId: this.runtime.projectId,
        id: run.id,
        executionToken: execution.executionToken,
        identity: run.identity,
        progress: {},
        committed: true,
      })
      // Missing it only makes the run look stuck sooner, and a lost run stops on its next commit.
      .catch(() => {})
  }

  /** Waits for the record, so nothing writes to the run once the attempt is over. */
  async settled(): Promise<void> {
    await this.recorded
  }
}
