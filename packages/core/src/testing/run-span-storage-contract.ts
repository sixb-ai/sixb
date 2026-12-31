import { describe, expect, test } from "bun:test"
import type { RunSpan, Storage } from "../storage"
import type { RunSpanStatus } from "../storage/run-listing"
import { recordTestActionRun } from "./action-execution"
import { queueTestPipelineRun, startTestPipelineRun } from "./pipeline-execution"
import { queueTestProjectionRun } from "./projection-execution"
import { queueTestSyncRun, startTestSyncRun } from "./sync-execution"
import { startTestWebhookRun } from "./webhook-execution"
import { createTestWorkflowExecution } from "./workflow-execution"

export interface RunSpanStorageContractSuiteOptions<TStorage extends Storage> {
  /** Returns isolated storage for every test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "run-span-contract"
// Far ahead: these runs count as the newest, and no claim takes one before it is due.
const at = (minute: number) => new Date(Date.UTC(2100, 0, 1, 9, minute))

interface ListedRun {
  readonly id: string
  readonly status: RunSpanStatus
  readonly queuedAt?: Date
  readonly startedAt?: Date
  readonly finishedAt?: Date
}

/** What a listed run's span must be: the two reads describe the same runs. */
function spanOf(run: ListedRun, definitionId: string): RunSpan {
  const startedAt = run.startedAt ?? run.queuedAt
  if (!startedAt) throw new Error("A listed run has a start or a queue time.")
  return {
    id: run.id,
    definitionId,
    status: run.status,
    startedAt,
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
  }
}

/** Every run store's `listSpans`: the runs its `list` returns, by when they ran and how they ended. */
export function runRunSpanStorageContractSuite<TStorage extends Storage>(
  label: string,
  options: RunSpanStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (run: (storage: TStorage) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await run(storage)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(`${label} run spans`, () => {
    test("Sync: names each run's account, and hides what the listing hides", () =>
      withStorage(async (storage) => {
        const runs = required(storage.syncRuns)
        const input = (id: string, syncId: string, connectionId?: string) => ({
          id,
          projectId,
          syncId,
          ...(connectionId === undefined ? {} : { connectionId }),
          datasetId: syncId,
          mode: "merge" as const,
        })
        await startTestSyncRun(storage, input("ended", "orders"))
        await runs.finish({ id: "ended", projectId, status: "succeeded", rowsRead: 3 })
        await queueTestSyncRun(storage, { ...input("ada", "inbox", "conn_ada"), queuedAt: at(1) })
        await queueTestSyncRun(storage, {
          ...input("grace", "inbox", "conn_grace"),
          queuedAt: at(2),
        })

        const ended = await runs.getById({ projectId, id: "ended" })
        const orders = spanOf(ended!, "orders")
        const ada = {
          id: "ada",
          definitionId: "inbox",
          connectionId: "conn_ada",
          status: "queued",
          startedAt: at(1),
        } as const
        const grace = {
          ...ada,
          id: "grace",
          connectionId: "conn_grace",
          startedAt: at(2),
        } as const

        expect(await runs.listSpans({ projectId })).toEqual([grace, ada, orders])
        expect(await runs.listSpans({ projectId, limit: 1 })).toEqual([grace])
        expect(await runs.listSpans({ projectId, startedAfter: at(0) })).toEqual([grace, ada])
        expect(await runs.listSpans({ projectId, statuses: ["succeeded"] })).toEqual([orders])
        // Reproduce: drop `visibleConnectionIds` from the filters the two reads share.
        expect(await runs.listSpans({ projectId, visibleConnectionIds: ["conn_ada"] })).toEqual([
          ada,
          orders,
        ])
        expect(await runs.listSpans({ projectId, syncIds: [] })).toEqual([])
        expect(await runs.listSpans({ projectId: "another-project" })).toEqual([])
      }))

    test("Pipeline: a run that never started counts from when it was queued", () =>
      withStorage(async (storage) => {
        const runs = required(storage.pipelineRuns)
        await startTestPipelineRun(storage, { id: "ended", projectId, pipelineId: "clean" })
        await runs.finish({ id: "ended", projectId, status: "succeeded" })
        await queueTestPipelineRun(storage, {
          id: "queued",
          projectId,
          pipelineId: "report",
          queuedAt: at(1),
        })

        const { runs: listed } = await runs.list({ projectId })
        expect(listed.map((run) => run.id)).toEqual(["queued", "ended"])
        expect(await runs.listSpans({ projectId })).toEqual(
          listed.map((run) => spanOf(run, run.pipelineId))
        )
        expect(await runs.listSpans({ projectId, pipelineIds: ["report"] })).toEqual([
          { id: "queued", definitionId: "report", status: "queued", startedAt: at(1) },
        ])
      }))

    test("Projection: shows only runs whose every object type may be read", () =>
      withStorage(async (storage) => {
        const runs = required(storage.projectionRuns)
        for (const [minute, name] of ["Order", "Customer"].entries()) {
          await queueTestProjectionRun(storage, {
            id: name,
            projectId,
            identity: {
              projectionKind: "object",
              protocol: "replacement",
              projectionId: `${name}-projection`,
              datasetVersion: {
                datasetId: name,
                versionId: "v1",
                createdAt: at(0).toISOString(),
              },
              ontologyRevision: "ontology",
              projectionRevision: "projection",
              ownershipHash: "ownership",
            },
            target: { objectTypeId: name },
            queuedAt: at(minute),
          })
        }

        const order = {
          id: "Order",
          definitionId: "Order-projection",
          status: "queued",
          startedAt: at(0),
        } as const
        const customer = {
          id: "Customer",
          definitionId: "Customer-projection",
          status: "queued",
          startedAt: at(1),
        } as const
        expect(await runs.listSpans({ projectId })).toEqual([customer, order])
        expect(await runs.listSpans({ projectId, objectTypeIds: ["Order"] })).toEqual([order])
        expect(await runs.listSpans({ projectId, objectTypeIds: [] })).toEqual([])
      }))

    test("Workflow: lists the runs of the workflows it is given", () =>
      withStorage(async (storage) => {
        const runs = required(storage.workflowRuns)
        for (const [minute, workflowId] of ["review", "notify"].entries()) {
          const executionId = await createTestWorkflowExecution(storage.executions, {
            projectId,
            workflowId,
            runId: workflowId,
          })
          await runs.queue({
            id: workflowId,
            projectId,
            executionId,
            workflowId,
            input: {},
            queuedAt: at(minute),
          })
        }

        const { runs: listed } = await runs.list({ projectId })
        expect(listed.map((run) => run.id)).toEqual(["notify", "review"])
        expect(await runs.listSpans({ projectId })).toEqual(
          listed.map((run) => spanOf(run, run.workflowId))
        )
        expect(await runs.listSpans({ projectId, workflowIds: ["review"] })).toEqual([
          spanOf(listed[1]!, "review"),
        ])
      }))

    test("Action: a run on an object type that may not be read stays out", () =>
      withStorage(async (storage) => {
        const runs = required(storage.actionRuns)
        await recordTestActionRun(storage, {
          id: "ship",
          projectId,
          actionId: "ship",
          subject: { kind: "object", objectTypeId: "Order", primaryId: "1" },
          params: {},
          idempotencyKey: "ship",
          startedAt: at(1),
          finishedAt: at(2),
        })
        const ship = {
          id: "ship",
          definitionId: "ship",
          status: "succeeded",
          startedAt: at(1),
          finishedAt: at(2),
        } as const

        expect(await runs.listSpans({ projectId })).toEqual([ship])
        expect(await runs.listSpans({ projectId, objectTypeIds: ["Customer"] })).toEqual([])
      }))

    test("Webhook: names a webhook with its connector", () =>
      withStorage(async (storage) => {
        const runs = required(storage.webhookRuns)
        await startTestWebhookRun(storage, {
          id: "delivery",
          projectId,
          connectorId: "github",
          webhookId: "push",
          method: "POST",
          route: "/api/webhooks/github/push",
          startedAt: at(1),
          requestBodyBytes: 12,
          requestBodySha256: "0".repeat(64),
        })
        const push = {
          id: "delivery",
          definitionId: "github/push",
          status: "running",
          startedAt: at(1),
        } as const

        expect(await runs.listSpans({ projectId })).toEqual([push])
        expect(await runs.listSpans({ projectId, connectorId: "gitlab" })).toEqual([])
      }))
  })
}

function required<TRuns>(runs: TRuns | undefined): TRuns {
  if (runs === undefined) throw new Error("This run storage is not configured for this test.")
  return runs
}
