import { describe, expect, setSystemTime, test } from "bun:test"
import type { SixbFailure } from "../errors/types"
import type {
  ClaimNextRunInput,
  ClaimRunInput,
  HandBackRunInput,
  ListLostRunsInput,
  LostRunBounds,
  PipelineRunRecord,
  PipelineRunStorage,
  RenewRunInput,
  RunClaim,
  RunExecution,
  Storage,
  SyncRunRecord,
  SyncRunStorage,
  TakenRun,
  WorkflowAgentNodeRunRecord,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "../storage"
import {
  ORPHANED_RUN_AFTER_MS,
  planRunClaim,
  RUN_LEASE_MS,
  STALE_RUN_AFTER_MS,
} from "../storage/run-claim"
import { createTestAgentExecution } from "./agent-execution"
import { queueTestPipelineRun } from "./pipeline-execution"
import { queueTestSyncRun } from "./sync-execution"
import { createTestWorkflowExecution } from "./workflow-execution"

export type RunClaimStorageContractStorage = Pick<
  Storage,
  "auth" | "executions" | "syncRuns" | "pipelineRuns" | "workflowRuns" | "transaction"
>

export interface RunClaimStorageContractSuiteOptions<
  TStorage extends RunClaimStorageContractStorage,
> {
  /** Factory that returns one isolated store for each test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
  /** What an older version leaves behind: a run that holds no lease, as no API can write it. */
  readonly forgetExecution: (
    storage: TStorage,
    table: "sync_runs" | "pipeline_runs" | "workflow_runs",
    id: string
  ) => void | Promise<void>
}

const projectId = "run-claim-contract"
// In the future: whether a write with no token may pass reads the clock, and these leases are live.
const claimedAt = new Date("2100-06-01T12:00:00.000Z")
const later = new Date("2100-06-01T12:10:00.000Z")
const stillLater = new Date("2100-06-01T12:20:00.000Z")

// What each store's `listLost` query says, one case per branch of it. The dates are in the far
// future so that a run queued "now" counts as queued long before `queuedBefore`.
const lostBy = {
  queuedBefore: stillLater,
  lapsedBy: later,
  orphanedBefore: new Date(claimedAt.getTime() + 1),
  limit: 10,
}

const failure = {
  code: "internal.unexpected",
  message: "Failed.",
  retryable: false,
  at: "2026-06-01T12:00:00.000Z",
} as const satisfies SixbFailure<"internal.unexpected">

const lostWorker = {
  code: "runtime.cancelled",
  message: "Its worker was lost.",
  retryable: false,
  at: "2026-06-01T12:00:00.000Z",
} as const satisfies SixbFailure<"runtime.cancelled">

interface ClaimableRecord {
  readonly id: string
  readonly status: string
  readonly attempt: number
  readonly startedAt?: Date
  readonly execution?: RunExecution
  readonly availableAt?: Date
}

/** When and where a contract run is queued, by default now and in the suite's project. */
interface QueueOptions {
  readonly queuedAt?: Date
  readonly projectId?: string
}

/** The operations every recoverable run has, whichever store holds it. */
interface RunClaimContractPrimitive<TRun extends ClaimableRecord> {
  /** `sync` keeps a run of a Sync from waiting on another: only Syncs run one at a time. */
  queue(id: string, sync?: string, options?: QueueOptions): Promise<TRun>
  startOrReclaim(input: ClaimRunInput): Promise<RunClaim<TRun>>
  listLost(input: Omit<ListLostRunsInput, "projectId">): Promise<readonly TRun[]>
  cancelLost(id: string, lost: LostRunBounds): Promise<TRun | null>
  getById(params: { projectId: string; id: string }): Promise<TRun | null>
  succeed(id: string, executionToken?: string): Promise<TRun>
  cancel(id: string, executionToken?: string): Promise<TRun>
}

/** How a worker that claims its runs from their table takes, keeps and gives up the run it holds. */
interface TableClaims<TRun extends ClaimableRecord> {
  claimNext(input: ClaimNextRunInput): Promise<TakenRun<TRun> | null>
  renew(input: RenewRunInput): Promise<boolean>
  handBack(input: HandBackRunInput): Promise<boolean>
}

function syncPrimitive(
  storage: RunClaimStorageContractStorage
): RunClaimContractPrimitive<SyncRunRecord> & TableClaims<SyncRunRecord> {
  const runs = requireRuns(storage.syncRuns)

  return {
    queue: (id, sync = "orders", options = {}) =>
      queueTestSyncRun(storage, {
        id,
        projectId,
        syncId: sync,
        datasetId: "orders",
        mode: "merge",
        ...options,
      }),
    startOrReclaim: (input) => runs.startOrReclaim(input),
    claimNext: (input) => runs.claimNext(input),
    renew: (input) => runs.renew(input),
    handBack: (input) => runs.handBack(input),
    listLost: (input) => runs.listLost({ ...input, projectId }),
    cancelLost: (id, lost) => runs.cancelLost({ projectId, id, lost, error: lostWorker }),
    getById: (params) => runs.getById(params),
    succeed: (id, executionToken) =>
      runs.finish({ projectId, id, executionToken, status: "succeeded", rowsRead: 0 }),
    cancel: (id, executionToken) =>
      runs.finish({ projectId, id, executionToken, status: "cancelled" }),
  }
}

function pipelinePrimitive(
  storage: RunClaimStorageContractStorage
): RunClaimContractPrimitive<PipelineRunRecord> & TableClaims<PipelineRunRecord> {
  const runs = requireRuns(storage.pipelineRuns)

  return {
    queue: (id, _sync, options = {}) =>
      queueTestPipelineRun(storage, { id, projectId, pipelineId: "customers", ...options }),
    startOrReclaim: (input) => runs.startOrReclaim(input),
    claimNext: (input) => runs.claimNext(input),
    renew: (input) => runs.renew(input),
    handBack: (input) => runs.handBack(input),
    listLost: (input) => runs.listLost({ ...input, projectId }),
    cancelLost: (id, lost) => runs.cancelLost({ projectId, id, lost, error: lostWorker }),
    getById: (params) => runs.getById(params),
    succeed: (id, executionToken) =>
      runs.finish({ projectId, id, executionToken, status: "succeeded" }),
    cancel: (id, executionToken) =>
      runs.finish({ projectId, id, executionToken, status: "cancelled" }),
  }
}

function workflowPrimitive(
  storage: RunClaimStorageContractStorage
): RunClaimContractPrimitive<WorkflowRunRecord> & TableClaims<WorkflowRunRecord> {
  const runs = requireRuns(storage.workflowRuns)

  return {
    async queue(id, _sync, options = {}) {
      const project = options.projectId ?? projectId
      const executionId = await createTestWorkflowExecution(storage.executions, {
        projectId: project,
        workflowId: "review",
        runId: id,
      })
      return runs.queue({
        id,
        projectId: project,
        executionId,
        workflowId: "review",
        input: {},
        ...(options.queuedAt ? { queuedAt: options.queuedAt } : {}),
      })
    },
    async startOrReclaim(input) {
      // Asked without the worker's shape hashes, a store knows every workflow.
      const claim = await runs.startOrReclaim(input)
      if (claim.outcome === "unknown") throw new Error("[Test] No workflow should be unknown here.")

      return claim
    },
    claimNext: (input) => runs.claimNext({ ...input, definitionHashes: REVIEW_HASHES }),
    renew: (input) => runs.renew(input),
    handBack: (input) => runs.handBack(input),
    listLost: (input) => runs.listLost({ ...input, projectId }),
    cancelLost: (id, lost) => runs.cancelLost({ projectId, id, lost, error: lostWorker }),
    getById: (params) => runs.getById(params),
    succeed: (id, executionToken) =>
      runs.finish({ projectId, id, executionToken, status: "succeeded", output: {} }),
    cancel: (id, executionToken) =>
      runs.finish({ projectId, id, executionToken, status: "cancelled" }),
  }
}

/** A workflow agent node, read as a run: its node run's id is its own. */
type AgentNodeRun = WorkflowAgentNodeRunRecord & { readonly id: string }

/**
 * Workflow agent nodes, which a worker claims from their table as it does runs. Each is queued
 * under a workflow run of its own, waiting on it, as a workflow worker leaves it.
 */
function agentNodePrimitive(
  storage: RunClaimStorageContractStorage
): Pick<RunClaimContractPrimitive<AgentNodeRun>, "queue" | "getById" | "succeed" | "cancel"> &
  TableClaims<AgentNodeRun> {
  const runs = requireRuns(storage.workflowRuns)
  const asRun = (node: WorkflowAgentNodeRunRecord): AgentNodeRun => ({
    ...node,
    id: node.nodeRunId,
  })
  const asTaken = (
    taken: TakenRun<WorkflowAgentNodeRunRecord> | null
  ): TakenRun<AgentNodeRun> | null => taken && { outcome: taken.outcome, run: asRun(taken.run) }

  return {
    async queue(id, _sync, options = {}) {
      const project = options.projectId ?? projectId
      const workflowRunId = `${id}:workflow`
      const workflowExecutionId = await createTestWorkflowExecution(storage.executions, {
        projectId: project,
        workflowId: "review",
        runId: workflowRunId,
      })
      await runs.queue({
        id: workflowRunId,
        projectId: project,
        executionId: workflowExecutionId,
        workflowId: "review",
        input: {},
      })
      await runs.startOrReclaim({
        projectId: project,
        id: workflowRunId,
        execution: held(`${id}:workflow`),
      })
      await runs.nodes.start({
        id,
        projectId: project,
        workflowRunId,
        workflowId: "review",
        nodeIndex: 0,
        nodeType: "agent",
        nodeId: "triage",
        nodeKey: "triage",
        input: {},
        executionToken: `${id}:workflow`,
      })
      const executionId = await createTestAgentExecution(storage, {
        projectId: project,
        actorId: "triage-agent",
        runId: id,
        sourceExecutionId: workflowExecutionId,
      })
      return asRun(
        await runs.agentNodes.create({
          projectId: project,
          nodeRunId: id,
          executionId,
          actorId: "triage-agent",
          prompt: "Triage.",
          ...(options.queuedAt ? { createdAt: options.queuedAt } : {}),
        })
      )
    },
    claimNext: async (input) => asTaken(await runs.agentNodes.claimNext(input)),
    renew: ({ id, ...input }) => runs.agentNodes.renew({ ...input, nodeRunId: id }),
    handBack: ({ id, ...input }) => runs.agentNodes.handBack({ ...input, nodeRunId: id }),
    async getById({ id, ...params }) {
      const node = await runs.agentNodes.getByNodeRunId({ ...params, nodeRunId: id })
      return node && asRun(node)
    },
    succeed: async (id, executionToken = "") =>
      asRun(
        await runs.agentNodes.finish({
          projectId,
          nodeRunId: id,
          executionToken,
          status: "succeeded",
        })
      ),
    cancel: async (id) => asRun(await runs.agentNodes.cancel({ projectId, nodeRunId: id })),
  }
}

function requireRuns<TRuns>(runs: TRuns | undefined): TRuns {
  if (!runs) throw new Error("Run storage is not configured for this suite.")
  return runs
}

function held(token: string, leaseExpiresAt: Date = later): RunExecution {
  return { token, leaseExpiresAt }
}

/** The contract every recoverable run keeps, whichever primitive it belongs to. */
export function runRunClaimStorageContractSuite<TStorage extends RunClaimStorageContractStorage>(
  label: string,
  options: RunClaimStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (body: (storage: TStorage) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await body(storage)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(label, () => {
    describeClaims("Sync", withStorage, syncPrimitive, "sync_runs", options.forgetExecution)
    describeClaims(
      "Pipeline",
      withStorage,
      pipelinePrimitive,
      "pipeline_runs",
      options.forgetExecution
    )
    describeClaims(
      "Workflow",
      withStorage,
      workflowPrimitive,
      "workflow_runs",
      options.forgetExecution
    )
    describeLostRuns("Sync", withStorage, syncPrimitive)
    describeLostRuns("Pipeline", withStorage, pipelinePrimitive)
    describeLostRuns("Workflow", withStorage, workflowPrimitive)
    describeLostRunChildren(withStorage)
    describeTableClaims("Sync", withStorage, syncPrimitive)
    describeTableClaims("Pipeline", withStorage, pipelinePrimitive)
    describeTableClaims("Workflow", withStorage, workflowPrimitive)
    describeTableClaims("Workflow agent node", withStorage, agentNodePrimitive)
    describeWorkflowClaims(withStorage)

    test("Sync: a commit is prepared by the execution that holds the run, and survives it", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.syncRuns)
        const { queue } = syncPrimitive(storage)
        await queue("run")
        await runs.startOrReclaim({ projectId, id: "run", execution: held("first") })

        await runs.prepareCommit({
          projectId,
          id: "run",
          executionToken: "first",
          rowsRead: 3,
          checkpoint: { cursor: "c" },
          preparedAt: claimedAt,
        })

        await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
          rowsRead: 3,
          checkpoint: { cursor: "c" },
          commitPreparedAt: claimedAt,
        })
        await expect(
          runs.prepareCommit({ projectId, id: "run", executionToken: "stale", rowsRead: 0 })
        ).rejects.toThrow("no longer current")
      })
    })

    // Reproduce: judge the PostgreSQL store's token-less finish on this process's clock
    // (`mayFinishRun`); a run just handed back still looks held while the database's clock is ahead.
    test("Sync: a write with no token passes once a hand-back ends the lease, on any process clock", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.syncRuns)
        // This process's clock an hour behind the store's, as a database's clock may run ahead.
        setSystemTime(new Date(Date.now() - 60 * 60_000))

        try {
          await queueTestSyncRun(storage, {
            id: "run",
            projectId,
            syncId: "orders",
            datasetId: "orders",
            mode: "merge",
          })
          const taken = await runs.claimNext({ projectId })
          await runs.handBack({
            projectId,
            id: "run",
            executionToken: taken?.run.execution?.token as string,
            spentAttempt: true,
          })

          await expect(
            runs.finish({ projectId, id: "run", status: "succeeded", rowsRead: 0 })
          ).resolves.toMatchObject({ status: "succeeded" })
        } finally {
          setSystemTime()
        }
      })
    })

    test("Sync: one run of a Sync runs at a time", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.syncRuns)
        const { queue } = syncPrimitive(storage)
        await queue("first")
        await queue("second")

        await runs.startOrReclaim({ projectId, id: "first", execution: held("first"), claimedAt })

        const waiting = await runs.startOrReclaim({
          projectId,
          id: "second",
          execution: held("second"),
          claimedAt,
        })
        expect(waiting.outcome).toBe("waiting")
        expect(waiting.run.status).toBe("queued")

        // Handing a run back does not free the checkpoint: it is about to come back.
        await runs.handBack({
          projectId,
          id: "first",
          executionToken: "first",
          spentAttempt: false,
        })
        await expect(
          runs.startOrReclaim({ projectId, id: "second", execution: held("second"), claimedAt })
        ).resolves.toMatchObject({ outcome: "waiting", sibling: { id: "first" } })

        await runs.startOrReclaim({ projectId, id: "first", execution: held("again"), claimedAt })
        await runs.finish({
          projectId,
          id: "first",
          executionToken: "again",
          status: "succeeded",
          rowsRead: 0,
        })

        await expect(
          runs.startOrReclaim({ projectId, id: "second", execution: held("second"), claimedAt })
        ).resolves.toMatchObject({ outcome: "started" })
      })
    })

    // Reproduce: count only same-connection siblings; Grace's run then starts beside Ada's.
    test("Sync: runs of every connection of one Sync run one at a time", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.syncRuns)
        const queue = (id: string, connectionId?: string) =>
          queueTestSyncRun(storage, {
            id,
            projectId,
            syncId: "inbox",
            ...(connectionId === undefined ? {} : { connectionId }),
            datasetId: "inbox",
            mode: "merge",
          })
        await queue("ada-1", "conn_ada")
        await queue("grace-1", "conn_grace")
        await queue("whole-1")

        await expect(
          runs.startOrReclaim({ projectId, id: "ada-1", execution: held("ada-1"), claimedAt })
        ).resolves.toMatchObject({ outcome: "started", run: { connectionId: "conn_ada" } })
        await expect(
          runs.startOrReclaim({ projectId, id: "grace-1", execution: held("grace-1"), claimedAt })
        ).resolves.toMatchObject({ outcome: "waiting", sibling: { id: "ada-1" } })

        const ada = await runs.list({ projectId, syncId: "inbox", connectionId: "conn_ada" })
        expect(ada.runs.map((run) => run.id)).toEqual(["ada-1"])
        const whole = await runs.list({ projectId, syncId: "inbox", connectionId: null })
        expect(whole.runs.map((run) => run.id)).toEqual(["whole-1"])
        expect(whole.runs[0]?.connectionId).toBeUndefined()
      })
    })

    test("Sync: lists the latest run of each sync and connection", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.syncRuns)
        const queue = (id: string, syncId: string, minute: number, connectionId?: string) =>
          queueTestSyncRun(storage, {
            id,
            projectId,
            syncId,
            ...(connectionId === undefined ? {} : { connectionId }),
            datasetId: syncId,
            mode: "merge",
            queuedAt: new Date(`2100-06-01T12:0${minute}:00.000Z`),
          })
        await queue("inbox-ada-old", "inbox", 1, "conn_ada")
        await queue("inbox-ada-new", "inbox", 2, "conn_ada")
        await queue("inbox-grace", "inbox", 1, "conn_grace")
        await queue("calendar-ada", "calendar", 3, "conn_ada")
        await queue("inbox-whole", "inbox", 4)
        await queue("other-ada", "other", 5, "conn_ada")

        const ids = async (input: Parameters<typeof runs.listLatestByConnection>[0]) =>
          (await runs.listLatestByConnection(input)).runs.map((run) => run.id).sort()

        expect(await ids({ projectId, syncIds: ["inbox", "calendar"] })).toEqual([
          "calendar-ada",
          "inbox-ada-new",
          "inbox-grace",
        ])
        expect(
          await ids({ projectId, syncIds: ["inbox", "calendar"], connectionIds: ["conn_ada"] })
        ).toEqual(["calendar-ada", "inbox-ada-new"])
        expect(await ids({ projectId, syncIds: [] })).toEqual([])
      })
    })

    // Reproduce: ignore `visibleConnectionIds` in the store; Grace's runs come back to Ada.
    test("Sync: lists only the runs of visible connections, and every run that reads none", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.syncRuns)
        const queue = (id: string, minute: number, connectionId?: string) =>
          queueTestSyncRun(storage, {
            id,
            projectId,
            syncId: "inbox",
            ...(connectionId === undefined ? {} : { connectionId }),
            datasetId: "inbox",
            mode: "merge",
            queuedAt: new Date(`2100-06-01T12:0${minute}:00.000Z`),
          })
        await queue("whole", 1)
        await queue("project", 2, "conn_project")
        await queue("ada", 3, "conn_ada")
        await queue("grace", 4, "conn_grace")

        const listed = async (visibleConnectionIds: readonly string[]) => {
          const page = await runs.list({
            projectId,
            syncId: "inbox",
            visibleConnectionIds,
            limit: 2,
          })
          return { ids: page.runs.map((run) => run.id), total: page.total, hasMore: page.hasMore }
        }
        const latest = async (visibleConnectionIds?: readonly string[]) => {
          const { runs: found } = await runs.listLatestBySyncIds({
            projectId,
            syncIds: ["inbox"],
            ...(visibleConnectionIds === undefined ? {} : { visibleConnectionIds }),
          })
          return found.map((run) => run.id)
        }

        expect(await listed(["conn_project", "conn_ada"])).toEqual({
          ids: ["ada", "project"],
          total: 3,
          hasMore: true,
        })
        expect(await listed([])).toEqual({ ids: ["whole"], total: 1, hasMore: false })
        expect(await latest(["conn_project", "conn_ada"])).toEqual(["ada"])
        expect(await latest([])).toEqual(["whole"])
        expect(await latest()).toEqual(["grace"])
      })
    })

    // Reproduce: count any running sibling in `planRunClaim`; the second run then waits for a day.
    test("Sync: a run of an older version holds no later run back", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.syncRuns)
        const { queue } = syncPrimitive(storage)
        await queue("old")
        await queue("new")

        await runs.startOrReclaim({ projectId, id: "old", execution: held("old"), claimedAt })
        await options.forgetExecution(storage, "sync_runs", "old")

        await expect(
          runs.startOrReclaim({ projectId, id: "new", execution: held("new"), claimedAt })
        ).resolves.toMatchObject({ outcome: "started" })
      })
    })

    // Reproduce: drop `group` from the store's sync table; the second claim takes the other run.
    test("Sync: a claim takes no run of a Sync that has one running", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.syncRuns)
        const { queue } = syncPrimitive(storage)
        await queue("first")
        await queue("second")

        const claims = await Promise.all([
          runs.claimNext({ projectId }),
          runs.claimNext({ projectId }),
        ])
        const taken = claims.flatMap((claim) => (claim ? [claim.run] : []))
        expect(taken).toHaveLength(1)
        expect(await runs.claimNext({ projectId })).toBeNull()

        const [running] = taken as [SyncRunRecord]
        await runs.finish({
          projectId,
          id: running.id,
          executionToken: running.execution?.token,
          status: "succeeded",
          rowsRead: 0,
        })
        const next = await runs.claimNext({ projectId })
        expect(next?.outcome).toBe("started")
        expect(next?.run.id).toBe(running.id === "first" ? "second" : "first")
      })
    })

    // Reproduce: count leaseless runs in the candidates' sibling clause; "new" then waits a day.
    test("Sync: a claim is not held back by a run of an older version", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.syncRuns)
        const { queue } = syncPrimitive(storage)
        await queue("old")
        await queue("new")

        await runs.startOrReclaim({ projectId, id: "old", execution: held("old"), claimedAt })
        await options.forgetExecution(storage, "sync_runs", "old")

        await expect(runs.claimNext({ projectId })).resolves.toMatchObject({
          outcome: "started",
          run: { id: "new" },
        })
      })
    })

    test("Pipeline: only the execution that holds the run writes its steps", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.pipelineRuns)
        const { queue } = pipelinePrimitive(storage)
        await queue("run")
        await runs.startOrReclaim({ projectId, id: "run", execution: held("first") })

        const step = {
          projectId,
          id: "run:step:1:clean",
          pipelineRunId: "run",
          pipelineId: "customers",
          stepId: "clean",
          datasetId: "customers",
          mode: "append",
          inputs: [],
        } as const

        await expect(runs.startStep({ ...step, executionToken: "stale" })).rejects.toThrow(
          "no longer current"
        )

        await runs.startStep({ ...step, executionToken: "first" })

        await expect(
          runs.finishStep({
            projectId,
            id: step.id,
            executionToken: "stale",
            status: "failed",
          })
        ).rejects.toThrow("no longer current")
      })
    })

    test("Pipeline: a step left running starts over on new inputs, keeps its start, and a finished one does not", async () => {
      await withStorage(async (storage) => {
        const runs = requireRuns(storage.pipelineRuns)
        const { queue } = pipelinePrimitive(storage)
        await queue("run")
        await runs.startOrReclaim({
          projectId,
          id: "run",
          execution: held("first", claimedAt),
          claimedAt,
        })

        const step = {
          projectId,
          id: "run:step:1:clean",
          pipelineRunId: "run",
          pipelineId: "customers",
          stepId: "clean",
          datasetId: "customers",
          mode: "append",
        } as const
        const first = await runs.startStep({
          ...step,
          executionToken: "first",
          startedAt: claimedAt,
          inputs: [{ datasetId: "raw", versionId: "v1" }],
        })

        await runs.startOrReclaim({ projectId, id: "run", execution: held("second"), claimedAt })
        const restarted = await runs.startStep({
          ...step,
          executionToken: "second",
          inputs: [{ datasetId: "raw", versionId: "v2" }],
        })

        expect(restarted.inputs).toEqual([{ datasetId: "raw", versionId: "v2" }])
        expect(restarted.startedAt).toEqual(first.startedAt)
        const { steps } = await runs.listSteps({ projectId, pipelineRunId: "run" })
        expect(steps).toHaveLength(1)

        await runs.finishStep({
          projectId,
          id: step.id,
          executionToken: "second",
          status: "succeeded",
          output: { datasetId: "customers", versionId: "out" },
        })

        await expect(
          runs.startStep({ ...step, executionToken: "second", inputs: [] })
        ).rejects.toThrow("already exists")
      })
    })
  })
}

function describeClaims<
  TRun extends ClaimableRecord,
  TStorage extends RunClaimStorageContractStorage,
>(
  name: string,
  withStorage: (body: (storage: TStorage) => Promise<void>) => Promise<void>,
  primitiveOf: (storage: RunClaimStorageContractStorage) => RunClaimContractPrimitive<TRun>,
  table: "sync_runs" | "pipeline_runs" | "workflow_runs",
  forgetExecution: RunClaimStorageContractSuiteOptions<TStorage>["forgetExecution"]
): void {
  const withRun = (
    body: (primitive: RunClaimContractPrimitive<TRun>) => Promise<void>
  ): Promise<void> =>
    withStorage(async (storage) => {
      const primitive = primitiveOf(storage)
      await primitive.queue("run")
      await body(primitive)
    })

  test(`${name}: a queued run starts under the claiming execution`, async () => {
    await withRun(async (runs) => {
      const claim = await runs.startOrReclaim({
        projectId,
        id: "run",
        execution: held("first"),
        claimedAt,
      })

      expect(claim).toMatchObject({
        outcome: "started",
        run: { status: "running", attempt: 1, startedAt: claimedAt },
      })
      expect(claim.run.execution).toEqual(held("first"))
    })
  })

  test(`${name}: a delivery finds a live execution's run held, and takes nothing`, async () => {
    await withRun(async (runs) => {
      await runs.startOrReclaim({ projectId, id: "run", execution: held("first"), claimedAt })

      const duplicate = await runs.startOrReclaim({
        projectId,
        id: "run",
        execution: held("second"),
        claimedAt,
      })

      expect(duplicate).toMatchObject({ outcome: "held", ownedUntil: later })
      const stored = await runs.getById({ projectId, id: "run" })
      expect(stored?.execution?.token).toBe("first")
      expect(stored?.attempt).toBe(1)
    })
  })

  test(`${name}: of two deliveries at once, one takes the run`, async () => {
    await withRun(async (runs) => {
      const claims = await Promise.all(
        ["first", "second"].map((token) =>
          runs.startOrReclaim({ projectId, id: "run", execution: held(token), claimedAt })
        )
      )

      expect(claims.map((claim) => claim.outcome).sort()).toEqual(["held", "started"])
    })
  })

  test(`${name}: a lapsed lease resumes under a new token and keeps the first start`, async () => {
    await withRun(async (runs) => {
      await runs.startOrReclaim({ projectId, id: "run", execution: held("first"), claimedAt })

      const resumed = await runs.startOrReclaim({
        projectId,
        id: "run",
        execution: held("second", stillLater),
        claimedAt: later,
      })

      expect(resumed).toMatchObject({
        outcome: "resumed",
        run: { status: "running", attempt: 2, startedAt: claimedAt },
      })
      expect(resumed.run.execution?.token).toBe("second")
    })
  })

  test(`${name}: a finished run settles every later delivery`, async () => {
    await withRun(async (runs) => {
      await runs.startOrReclaim({ projectId, id: "run", execution: held("first"), claimedAt })
      await runs.succeed("run", "first")

      const late = await runs.startOrReclaim({
        projectId,
        id: "run",
        execution: held("second"),
        claimedAt: stillLater,
      })

      expect(late).toMatchObject({ outcome: "settled", run: { status: "succeeded" } })
    })
  })

  test(`${name}: nothing is lost while every run is held or has ended`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      await runs.queue("live", "live")
      await runs.queue("ended", "ended")
      await runs.startOrReclaim({
        projectId,
        id: "live",
        execution: held("a", stillLater),
        claimedAt,
      })
      await runs.startOrReclaim({ projectId, id: "ended", execution: held("b"), claimedAt })
      await runs.succeed("ended", "b")

      await expect(runs.listLost(lostBy)).resolves.toEqual([])
    })
  })

  test(`${name}: a queued run is lost past its grace, and not before`, async () => {
    await withRun(async (runs) => {
      const lost = await runs.listLost(lostBy)
      expect(lost.map((run) => run.id)).toEqual(["run"])

      const notYet = await runs.listLost({ ...lostBy, queuedBefore: new Date(0) })
      expect(notYet).toEqual([])
    })
  })

  test(`${name}: a run with no lease is lost only once its old worker cannot be alive`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      await runs.queue("old")
      await runs.startOrReclaim({ projectId, id: "old", execution: held("a"), claimedAt })
      await forgetExecution(storage, table, "old")

      await expect(
        runs.listLost({ ...lostBy, orphanedBefore: new Date(claimedAt.getTime() - 1) })
      ).resolves.toEqual([])

      const lost = await runs.listLost(lostBy)
      expect(lost.map((run) => run.id)).toEqual(["old"])
    })
  })

  // Sort by age alone to watch runs waiting for a sibling keep a lost run from ever being looked at.
  test(`${name}: running runs come first, however many queued ones are older`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      await runs.queue("waiting-1")
      await runs.queue("waiting-2")
      await runs.queue("lapsed")
      await runs.startOrReclaim({ projectId, id: "lapsed", execution: held("a", later), claimedAt })

      const lost = await runs.listLost({ ...lostBy, limit: 1 })
      expect(lost.map((run) => run.id)).toEqual(["lapsed"])
    })
  })

  test(`${name}: an old worker's run is left alone, then left to the recovery pass`, async () => {
    expect(
      planRunClaim(
        { id: "run", status: "running", attempt: 1, startedAt: claimedAt },
        { execution: held("new"), claimedAt: later }
      )
    ).toMatchObject({ take: false, claim: { outcome: "held" } })

    expect(
      planRunClaim(
        { id: "run", status: "running", attempt: 1, startedAt: claimedAt },
        {
          execution: held("new"),
          claimedAt: new Date(claimedAt.getTime() + ORPHANED_RUN_AFTER_MS),
        }
      )
    ).toMatchObject({ take: false, claim: { outcome: "settled" } })
  })

  // Accept the token-less case of `mayFinishRun` for any token to watch a stale run cancel its heir.
  test(`${name}: an execution that lost the run cannot cancel it either`, async () => {
    await withRun(async (runs) => {
      await runs.startOrReclaim({ projectId, id: "run", execution: held("first"), claimedAt })
      await runs.startOrReclaim({
        projectId,
        id: "run",
        execution: held("second", stillLater),
        claimedAt: later,
      })

      await expect(runs.cancel("run", "first")).rejects.toThrow("no longer current")

      await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
        status: "running",
      })
    })
  })

  test(`${name}: a cancel needs no token, and ends the run for whoever holds it`, async () => {
    await withRun(async (runs) => {
      await runs.startOrReclaim({ projectId, id: "run", execution: held("first"), claimedAt })

      await runs.cancel("run")

      await expect(runs.succeed("run", "first")).rejects.toThrow(/cannot (be )?finish/)
      await expect(
        runs.startOrReclaim({
          projectId,
          id: "run",
          execution: held("second"),
          claimedAt: stillLater,
        })
      ).resolves.toMatchObject({ outcome: "settled", run: { status: "cancelled" } })
    })
  })

  test(`${name}: a run that never started can be cancelled`, async () => {
    await withRun(async (runs) => {
      await runs.cancel("run")

      await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
        status: "cancelled",
      })
    })
  })

  test(`${name}: a run that never started fails without a token`, async () => {
    await withStorage(async (storage) => {
      const primitive = primitiveOf(storage)
      await primitive.queue("queued")

      await failQueuedRun(storage, name, "queued")

      await expect(primitive.getById({ projectId, id: "queued" })).resolves.toMatchObject({
        status: "failed",
      })
    })
  })
}

/** What the sweeper ends, no claim takes, and what a claim took, the sweeper leaves. */
function describeLostRuns<
  TRun extends ClaimableRecord,
  TStorage extends RunClaimStorageContractStorage,
>(
  name: string,
  withStorage: (body: (storage: TStorage) => Promise<void>) => Promise<void>,
  primitiveOf: (
    storage: RunClaimStorageContractStorage
  ) => RunClaimContractPrimitive<TRun> & TableClaims<TRun>
): void {
  // Reproduce: drop the `queued_at` bound from `readySql` (or from `selectClaimCandidates`, or a
  // workflow claim's queued branch); the week-old run is claimed first, ahead of the sweeper that
  // should end it.
  test(`${name}: a claim takes no run lost for longer than the sweeper waits`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      const weekOld = new Date(Date.now() - STALE_RUN_AFTER_MS - 60_000)
      await runs.queue("week-old", "week-old", { queuedAt: weekOld })
      await runs.queue("fresh", "fresh")

      await expect(runs.claimNext({ projectId })).resolves.toMatchObject({ run: { id: "fresh" } })
      expect(await runs.claimNext({ projectId })).toBeNull()
    })
  })

  // Reproduce: drop the lease bound from `readySql` (`execution_lease_expires_at > …`), or
  // `lapsedLongAgo` from `selectClaimCandidates`, or from a workflow claim's running branch; the
  // run whose worker went a week ago resumes.
  test(`${name}: a claim resumes no run whose lease lapsed longer ago than the sweeper waits`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      const now = Date.now()
      const lapsed = async (id: string, leaseExpiresAt: number) => {
        await runs.queue(id, id)
        await runs.startOrReclaim({
          projectId,
          id,
          execution: held(id, new Date(leaseExpiresAt)),
          claimedAt: new Date(leaseExpiresAt - RUN_LEASE_MS),
        })
      }
      await lapsed("week-old", now - STALE_RUN_AFTER_MS - 60_000)
      await lapsed("minute-old", now - 60_000)

      await expect(runs.claimNext({ projectId })).resolves.toMatchObject({
        outcome: "resumed",
        run: { id: "minute-old" },
      })
      expect(await runs.claimNext({ projectId })).toBeNull()

      const lost = {
        queuedBefore: new Date(now - STALE_RUN_AFTER_MS),
        lapsedBy: new Date(now - STALE_RUN_AFTER_MS),
        orphanedBefore: new Date(now - ORPHANED_RUN_AFTER_MS),
      }
      expect((await runs.listLost({ ...lost, limit: 10 })).map((run) => run.id)).toEqual([
        "week-old",
      ])
      await expect(runs.cancelLost("week-old", lost)).resolves.toMatchObject({
        status: "cancelled",
      })
    })
  })

  // Reproduce: return `cancel()` from `cancelLost` without asking `isLostRun`; the run a claim
  // took after the sweeper listed it ends cancelled under its worker.
  test(`${name}: the sweeper's cancel leaves a run a claim took since it was listed`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      // A queued run counts as lost; a run whose lease is live does not.
      const lost = { queuedBefore: stillLater, lapsedBy: new Date(0), orphanedBefore: new Date(0) }
      await runs.queue("run", "run")

      expect((await runs.listLost({ ...lost, limit: 10 })).map((run) => run.id)).toEqual(["run"])
      await expect(runs.claimNext({ projectId })).resolves.toMatchObject({ run: { id: "run" } })

      expect(await runs.cancelLost("run", lost)).toBeNull()
      await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
        status: "running",
      })

      await runs.queue("still-queued", "still-queued")
      await expect(runs.cancelLost("still-queued", lost)).resolves.toMatchObject({
        status: "cancelled",
      })
    })
  })
}

/**
 * The sweeper's cancel ends a run's running steps or nodes with it, in its transaction: a sweep
 * that fails part way leaves the run lost, and the next pass ends both.
 */
function describeLostRunChildren<TStorage extends RunClaimStorageContractStorage>(
  withStorage: (body: (storage: TStorage) => Promise<void>) => Promise<void>
): void {
  // A running run whose lease lapsed counts as lost; nothing else does.
  const lost = { queuedBefore: new Date(0), lapsedBy: stillLater, orphanedBefore: new Date(0) }

  // Reproduce: drop the `UPDATE pipeline_step_runs` (or the in-memory loop) from `cancelLost`;
  // the step stays running under a cancelled run.
  test("Pipeline: the sweeper's cancel ends the run's running steps with it", async () => {
    await withStorage(async (storage) => {
      const runs = requireRuns(storage.pipelineRuns)
      await pipelinePrimitive(storage).queue("run")
      await runs.startOrReclaim({ projectId, id: "run", execution: held("first") })
      const step = {
        projectId,
        pipelineRunId: "run",
        pipelineId: "customers",
        datasetId: "customers",
        mode: "append",
        inputs: [],
        executionToken: "first",
      } as const
      await runs.startStep({ ...step, id: "run:step:1:clean", stepId: "clean" })
      await runs.startStep({ ...step, id: "run:step:2:load", stepId: "load" })
      await runs.finishStep({
        projectId,
        id: "run:step:2:load",
        executionToken: "first",
        status: "failed",
        error: failure,
      })

      await expect(
        runs.cancelLost({ projectId, id: "run", lost, error: lostWorker })
      ).resolves.toMatchObject({ status: "cancelled" })

      const { steps } = await runs.listSteps({ projectId, pipelineRunId: "run" })
      expect(Object.fromEntries(steps.map((s) => [s.stepId, s.status]))).toEqual({
        clean: "cancelled",
        load: "failed",
      })
      expect(steps.find((s) => s.stepId === "clean")?.error).toMatchObject({
        code: "runtime.cancelled",
      })
    })
  })

  // Reproduce: drop the `UPDATE workflow_node_runs` (or `nodes.cancelActive`) from `cancelLost`;
  // the node stays running under a cancelled run.
  test("Workflow: the sweeper's cancel ends the run's running nodes with it", async () => {
    await withStorage(async (storage) => {
      const runs = requireRuns(storage.workflowRuns)
      await workflowPrimitive(storage).queue("run")
      await runs.startOrReclaim({ projectId, id: "run", execution: held("first") })
      await runs.nodes.start({
        id: "run:node:0",
        projectId,
        workflowRunId: "run",
        workflowId: "review",
        nodeIndex: 0,
        nodeType: "step",
        nodeId: "triage",
        nodeKey: "triage",
        input: {},
        executionToken: "first",
      })

      await expect(
        runs.cancelLost({ projectId, id: "run", lost, error: lostWorker })
      ).resolves.toMatchObject({ status: "cancelled" })

      await expect(runs.nodes.getById({ projectId, id: "run:node:0" })).resolves.toMatchObject({
        status: "cancelled",
        error: { code: "runtime.cancelled" },
      })
    })
  })
}

function failQueuedRun(
  storage: RunClaimStorageContractStorage,
  name: string,
  id: string
): Promise<unknown> {
  const finish = { projectId, id, status: "failed", error: failure } as const

  if (name === "Sync") return (storage.syncRuns as SyncRunStorage).finish(finish)
  if (name === "Pipeline") return (storage.pipelineRuns as PipelineRunStorage).finish(finish)
  return (storage.workflowRuns as WorkflowRunStorage).finish(finish)
}

/**
 * The claims of a worker that takes its runs from their table: the next ready run, under a lease
 * only its holder renews or hands back. Each run here is queued under a group of its own, so a
 * Sync's one-at-a-time rule never decides what these see.
 */
function describeTableClaims<
  TRun extends ClaimableRecord,
  TStorage extends RunClaimStorageContractStorage,
>(
  name: string,
  withStorage: (body: (storage: TStorage) => Promise<void>) => Promise<void>,
  primitiveOf: (
    storage: RunClaimStorageContractStorage
  ) => Pick<RunClaimContractPrimitive<TRun>, "queue" | "getById" | "succeed" | "cancel"> &
    TableClaims<TRun>
): void {
  // Reproduce: drop the `ORDER BY` from the claim, or the project filter; another run comes first.
  test(`${name}: a claim takes the oldest ready run of its project, under a lease`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      const at = (minute: number) => new Date(`2100-06-01T12:0${minute}:00.000Z`)
      await runs.queue("newer", "newer", { queuedAt: at(2) })
      await runs.queue("older", "older", { queuedAt: at(1) })
      await runs.queue("elsewhere", "elsewhere", { queuedAt: at(0), projectId: "another-project" })
      await runs.queue("cancelled", "cancelled", { queuedAt: at(0) })
      await runs.cancel("cancelled")

      const before = Date.now()
      const first = await runs.claimNext({ projectId })
      expect(first).toMatchObject({
        outcome: "started",
        run: { id: "older", status: "running", attempt: 1 },
      })
      expect(first?.run.execution?.token).toEqual(expect.any(String))
      expect(first?.run.execution?.leaseExpiresAt.getTime()).toBeGreaterThan(before)

      await expect(runs.claimNext({ projectId })).resolves.toMatchObject({
        run: { id: "newer" },
      })
      // Both runs are held, and nothing else of this project is ready.
      expect(await runs.claimNext({ projectId })).toBeNull()
    })
  })

  // Reproduce: lock every candidate at once in the claim; the claims that wait come back empty.
  test(`${name}: concurrent claims take different runs`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      await Promise.all(["a", "b", "c"].map((id) => runs.queue(id, id)))

      const claims = await Promise.all([1, 2, 3, 4].map(() => runs.claimNext({ projectId })))

      const ids = claims.flatMap((claim) => (claim ? [claim.run.id] : []))
      expect(ids.sort()).toEqual(["a", "b", "c"])
    })
  })

  test(`${name}: renewing keeps the run only for the execution that holds it`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      await runs.queue("run")

      const claim = await runs.claimNext({ projectId })
      const token = claim?.run.execution?.token as string
      const lease = claim?.run.execution?.leaseExpiresAt as Date

      await expect(runs.renew({ projectId, id: "run", executionToken: token })).resolves.toBe(true)
      const renewed = await runs.getById({ projectId, id: "run" })
      expect(renewed?.execution?.leaseExpiresAt.getTime()).toBeGreaterThanOrEqual(lease.getTime())
      await expect(runs.renew({ projectId, id: "run", executionToken: "stale" })).resolves.toBe(
        false
      )

      await runs.succeed("run", token)
      await expect(runs.renew({ projectId, id: "run", executionToken: token })).resolves.toBe(false)
    })
  })

  // Reproduce: drop the live-lease bound from `renew` (`execution_lease_expires_at >
  // clock_timestamp()`, or `renewedRun`'s check); a renewal sent before the hand-back that lands
  // after it holds the run again, idle, for a whole lease.
  test(`${name}: a renewal that lands after a hand-back holds nothing`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      await runs.queue("run")
      const first = await runs.claimNext({ projectId })
      const executionToken = first?.run.execution?.token as string

      await runs.handBack({ projectId, id: "run", executionToken, spentAttempt: true })

      await expect(runs.renew({ projectId, id: "run", executionToken })).resolves.toBe(false)
      await expect(runs.claimNext({ projectId })).resolves.toMatchObject({
        outcome: "resumed",
        run: { id: "run", attempt: 2 },
      })
    })
  })

  test(`${name}: a hand-back lets the next claim resume the run, once any delay ends`, async () => {
    await withStorage(async (storage) => {
      const runs = primitiveOf(storage)
      await runs.queue("run")
      const first = await runs.claimNext({ projectId })
      const firstToken = first?.run.execution?.token as string

      // A stopped worker's attempt is given back, and the run is ready again at once.
      await expect(
        runs.handBack({ projectId, id: "run", executionToken: firstToken, spentAttempt: false })
      ).resolves.toBe(true)
      const resumed = await runs.claimNext({ projectId })
      expect(resumed).toMatchObject({ outcome: "resumed", run: { id: "run", attempt: 1 } })
      expect(resumed?.run.startedAt).toEqual(first?.run.startedAt)
      expect(resumed?.run.execution?.token).not.toBe(firstToken)
      await expect(runs.renew({ projectId, id: "run", executionToken: firstToken })).resolves.toBe(
        false
      )

      // A failed attempt stays spent, and waits before the next claim may take it.
      await runs.handBack({
        projectId,
        id: "run",
        executionToken: resumed?.run.execution?.token as string,
        spentAttempt: true,
        retryAfterMs: 60_000,
      })
      expect(await runs.claimNext({ projectId })).toBeNull()

      const waiting = await runs.getById({ projectId, id: "run" })
      expect(waiting).toMatchObject({ status: "running", attempt: 1 })
      expect(waiting?.availableAt?.getTime()).toBeGreaterThan(Date.now())

      // A hand-back from a token that no longer holds the run changes nothing.
      await expect(
        runs.handBack({ projectId, id: "run", executionToken: firstToken, spentAttempt: false })
      ).resolves.toBe(false)
      await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({ attempt: 1 })
    })
  })
}

/** The workflows a claiming worker defines, by id: the contract's runs are all of `review`. */
const REVIEW_HASHES: ReadonlyMap<string, string> = new Map([["review", "review-shape"]])

/**
 * What a workflow claim takes beyond a queued or lapsed run: a waiting run once it is due, as it
 * waits, which only its resume, under the claim's token, moves on; and of the runs of a key, only
 * the next one, while its key has room.
 */
function describeWorkflowClaims<TStorage extends RunClaimStorageContractStorage>(
  withStorage: (body: (storage: TStorage) => Promise<void>) => Promise<void>
): void {
  const claimNext = (runs: WorkflowRunStorage, limits?: ReadonlyMap<string, number>) =>
    runs.claimNext({
      projectId,
      definitionHashes: REVIEW_HASHES,
      ...(limits ? { concurrencyLimits: limits } : {}),
    })

  /** A run the first claim started, parked on its first node as a workflow worker parks it. */
  const withWaitingRun = (
    wait: { readonly reason: "agent" | "sleep"; readonly wakeAt?: Date },
    body: (runs: WorkflowRunStorage, nodeRunId: string) => Promise<void>
  ): Promise<void> =>
    withStorage(async (storage) => {
      const runs = requireRuns(storage.workflowRuns)
      await workflowPrimitive(storage).queue("run")
      const started = await claimNext(runs)
      const executionToken = started?.run.execution?.token as string
      const nodeRunId = "run:node:0"

      await runs.nodes.start({
        id: nodeRunId,
        projectId,
        workflowRunId: "run",
        workflowId: "review",
        nodeIndex: 0,
        nodeType: wait.reason,
        nodeId: "wait",
        nodeKey: "wait",
        input: {},
        executionToken,
      })
      await runs.park({
        projectId,
        id: "run",
        nodeRunId,
        reason: wait.reason,
        executionToken,
        ...(wait.wakeAt ? { wakeAt: wait.wakeAt } : {}),
      })
      await body(runs, nodeRunId)
    })

  // Reproduce: leave due waiting runs out of `claimNext`; a woken run is never taken up.
  test("Workflow: a claim takes a due run as it waits, and only its resume moves it on", async () => {
    await withWaitingRun({ reason: "agent" }, async (runs, nodeRunId) => {
      expect(await claimNext(runs)).toBeNull()

      await runs.wake({ projectId, id: "run", nodeRunId })
      const woken = await claimNext(runs)
      expect(woken).toMatchObject({
        outcome: "resumed",
        run: { id: "run", status: "waiting", attempt: 1, wait: { nodeRunId } },
      })
      const execution = woken?.run.execution as RunExecution
      expect(await claimNext(runs)).toBeNull()
      await expect(
        runs.renew({ projectId, id: "run", executionToken: execution.token })
      ).resolves.toBe(true)

      // Reproduce: let `planWorkflowRunResume` resume a run another execution holds.
      const stale = { token: "stale", leaseExpiresAt: execution.leaseExpiresAt }
      await expect(
        runs.resume({ projectId, id: "run", nodeRunId, execution: stale })
      ).resolves.toMatchObject({ outcome: "held" })

      const resumed = await runs.resume({ projectId, id: "run", nodeRunId, execution })
      expect(resumed).toMatchObject({ outcome: "resumed", run: { status: "running", attempt: 1 } })
      expect(resumed.run.wait).toBeUndefined()
      expect(resumed.run.execution?.token).toBe(execution.token)
    })
  })

  // Reproduce: start a due run at attempt 1 on every claim; its failed resumes are never counted.
  test("Workflow: a due run handed back is claimed again, still waiting, its attempt counted", async () => {
    await withWaitingRun({ reason: "agent" }, async (runs, nodeRunId) => {
      await runs.wake({ projectId, id: "run", nodeRunId })
      const first = await claimNext(runs)

      await expect(
        runs.handBack({
          projectId,
          id: "run",
          executionToken: first?.run.execution?.token as string,
          spentAttempt: true,
        })
      ).resolves.toBe(true)

      const second = await claimNext(runs)
      expect(second).toMatchObject({ run: { status: "waiting", attempt: 2, wait: { nodeRunId } } })
      expect(second?.run.execution?.token).not.toBe(first?.run.execution?.token)
    })
  })

  // Reproduce: drop the wake time from the waiting branch of `claimNext`; a sleep ends at once.
  test("Workflow: a run due later is not taken before its time", async () => {
    const wakeAt = new Date(Date.now() + 60 * 60_000)
    await withWaitingRun({ reason: "sleep", wakeAt }, async (runs) => {
      expect(await claimNext(runs)).toBeNull()
      await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
        status: "waiting",
        wait: { reason: "sleep", wakeAt },
      })
    })
  })

  // Reproduce: drop the workflow filter from `claimNext`; an older worker takes a newer workflow's
  // run, and puts it back on every claim.
  test("Workflow: a claim takes no run of a workflow its worker doesn't define", async () => {
    await withStorage(async (storage) => {
      const runs = requireRuns(storage.workflowRuns)
      await workflowPrimitive(storage).queue("run")

      const other = await runs.claimNext({ projectId, definitionHashes: new Map([["other", "x"]]) })
      expect(other).toBeNull()
      await expect(claimNext(runs)).resolves.toMatchObject({ outcome: "started" })
    })
  })

  // Reproduce: drop the room check from the keyed heads of `claimNext`; the second run of a key
  // with a limit of 1 starts beside the first.
  test("Workflow: of a key's runs, a claim takes the next one only while its key has room", async () => {
    await withStorage(async (storage) => {
      const runs = requireRuns(storage.workflowRuns)
      const limits = new Map([["review", 1]])
      const base = Date.now() - 60_000
      for (const [id, at] of [
        ["first", base],
        ["second", base + 1_000],
      ] as const) {
        const executionId = await createTestWorkflowExecution(storage.executions, {
          projectId,
          workflowId: "review",
          runId: id,
        })
        await runs.queue({
          id,
          projectId,
          executionId,
          workflowId: "review",
          input: {},
          queuedAt: new Date(at),
          concurrencyKey: "thread-1",
        })
      }

      const first = await claimNext(runs, limits)
      expect(first).toMatchObject({ outcome: "started", run: { id: "first" } })
      expect(await claimNext(runs, limits)).toBeNull()

      await runs.finish({
        projectId,
        id: "first",
        status: "succeeded",
        output: {},
        executionToken: first?.run.execution?.token,
      })
      await expect(claimNext(runs, limits)).resolves.toMatchObject({ run: { id: "second" } })
    })
  })
  // Reproduce: drop the wake bound (`wake_at > …`) from the waiting branch of `claimNext`, or
  // from `workflowRunReadyAt`; a sleep due a week ago resumes instead of being ended.
  test("Workflow: a claim takes no run due longer ago than the sweeper waits", async () => {
    const now = Date.now()
    const wakeAt = new Date(now - STALE_RUN_AFTER_MS - 60_000)
    await withWaitingRun({ reason: "sleep", wakeAt }, async (runs) => {
      expect(await claimNext(runs)).toBeNull()

      const due = await runs.listDue({
        projectId,
        dueBy: new Date(now - STALE_RUN_AFTER_MS),
        limit: 10,
      })
      expect(due.map((run) => run.id)).toEqual(["run"])
    })
  })

  // Reproduce: count a keyed run from its request alone in `claimNext` (or `cancelLost`); the run
  // held a week behind its key is ended, or never claimed, once its key has room.
  test("Workflow: a run held behind its key for a week is not lost once its key has room", async () => {
    await withStorage(async (storage) => {
      const runs = requireRuns(storage.workflowRuns)
      const limits = new Map([["review", 1]])
      const now = Date.now()
      const weekOld = now - STALE_RUN_AFTER_MS - 60_000
      for (const [id, at] of [
        ["first", weekOld],
        ["second", weekOld + 1_000],
      ] as const) {
        const executionId = await createTestWorkflowExecution(storage.executions, {
          projectId,
          workflowId: "review",
          runId: id,
        })
        await runs.queue({
          id,
          projectId,
          executionId,
          workflowId: "review",
          input: {},
          queuedAt: new Date(at),
          concurrencyKey: "thread-1",
        })
      }
      const first = await runs.startOrReclaim({ projectId, id: "first", execution: held("first") })
      expect(first).toMatchObject({ outcome: "started" })

      const lost = {
        queuedBefore: new Date(now - STALE_RUN_AFTER_MS),
        lapsedBy: new Date(now - STALE_RUN_AFTER_MS),
        orphanedBefore: new Date(now - ORPHANED_RUN_AFTER_MS),
        concurrencyLimits: limits,
      }
      const cancelSecond = () =>
        runs.cancelLost({
          projectId,
          id: "second",
          lost,
          error: lostWorker,
          concurrencyLimits: limits,
        })
      expect(await runs.listLost({ ...lost, projectId, limit: 10 })).toEqual([])
      expect(await cancelSecond()).toBeNull()

      await runs.finish({
        projectId,
        id: "first",
        status: "succeeded",
        output: {},
        executionToken: "first",
      })
      expect(await runs.listLost({ ...lost, projectId, limit: 10 })).toEqual([])
      expect(await cancelSecond()).toBeNull()
      await expect(claimNext(runs, limits)).resolves.toMatchObject({ run: { id: "second" } })
    })
  })
}
