import type { AuthorizablePrincipal } from "../execution/types"
import type { DurableExecutionSource } from "./executions/types"

/**
 * A request that joined a run that had not started yet, instead of queueing its own. Its run id
 * answers with that run from then on: a trigger replayed after a restart, or a request retried with
 * the same run id, gets the run it joined back instead of queueing another. It keeps who asked and
 * through what, as the request's own execution would have, so a replay can be checked against it.
 */
export interface RunJoinRecord {
  readonly projectId: string
  /** The run id the request asked for. No run has it. */
  readonly runId: string
  /** The run it joined. */
  readonly joinedRunId: string
  readonly requestedBy?: AuthorizablePrincipal
  readonly source: DurableExecutionSource
  readonly correlationId: string
  readonly joinedAt: Date
}

export type RecordRunJoinInput = Omit<RunJoinRecord, "joinedAt"> & {
  readonly joinedAt?: Date
}

/** The joins requests made, by the run id each asked for. */
export interface RunJoinStorage {
  /** Fails with the runs' own error (`SyncRunError`, …) when a join is already recorded there. */
  record(input: RecordRunJoinInput): Promise<RunJoinRecord>
  get(params: { readonly projectId: string; readonly runId: string }): Promise<RunJoinRecord | null>
}

/** What a run id names, in one read: its run, or the join a request recorded under it. */
export interface RequestedRun<TRun> {
  readonly run: TRun | null
  readonly join: RunJoinRecord | null
}

/** The joins of one kind of run, held in memory by the run id each request asked for. */
export class InMemoryRunJoins implements RunJoinStorage {
  private readonly joins = new Map<string, RunJoinRecord>()

  /** `label` names the runs in errors, capitalized: "Sync", "Pipeline". */
  constructor(
    private readonly label: string,
    private readonly RunError: new (message: string) => Error
  ) {}

  snapshot(): Map<string, RunJoinRecord> {
    return structuredClone(this.joins)
  }

  restore(snapshot: Map<string, RunJoinRecord>): void {
    this.joins.clear()
    for (const [key, record] of structuredClone(snapshot)) this.joins.set(key, record)
  }

  async record(input: RecordRunJoinInput): Promise<RunJoinRecord> {
    const key = joinKey(input.projectId, input.runId)
    if (this.joins.has(key)) {
      throw new this.RunError(
        `[Sixb] ${this.label} run '${input.runId}' already joined another run in project '${input.projectId}'.`
      )
    }

    const record: RunJoinRecord = {
      ...structuredClone(input),
      joinedAt: new Date(input.joinedAt ?? new Date()),
    }
    this.joins.set(key, record)

    return structuredClone(record)
  }

  async get(params: {
    readonly projectId: string
    readonly runId: string
  }): Promise<RunJoinRecord | null> {
    const record = this.joins.get(joinKey(params.projectId, params.runId))
    return record ? structuredClone(record) : null
  }
}

function joinKey(projectId: string, runId: string): string {
  return JSON.stringify([projectId, runId])
}
