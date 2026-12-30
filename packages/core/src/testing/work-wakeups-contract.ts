import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { SixbFailure } from "../errors/types"
import type { ConversationAgentRunSpec, Storage, WorkTopic, WorkWatch } from "../storage"
import { createTestAgentExecution } from "./agent-execution"
import { queueTestPipelineRun } from "./pipeline-execution"
import { queueTestProjectionRun } from "./projection-execution"
import { claimTestRun, claimTestWorkflowRun } from "./run-claim"
import { queueTestSyncRun } from "./sync-execution"
import { createTestWorkflowExecution } from "./workflow-execution"

export type WorkWakeupsContractStorage = Pick<
  Storage,
  | "agents"
  | "auth"
  | "events"
  | "executions"
  | "jobs"
  | "pipelineRuns"
  | "projectionRuns"
  | "syncRuns"
  | "transaction"
  | "wakeups"
  | "workflowRuns"
>

export interface WorkWakeupsContractSuiteOptions<TStorage extends WorkWakeupsContractStorage> {
  /** Returns an isolated storage for every test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
  /**
   * Set for a storage that tells its watchers of other processes' writes. It wakes each of them once
   * it begins to hear, and then says when work that waits for a time is ready.
   */
  readonly hearsOtherProcesses: boolean
}

const projectId = "wakeups-contract"
const definitionHashes: ReadonlyMap<string, string> = new Map([["classify", "classify-shape"]])

const cancelled = {
  code: "runtime.cancelled",
  message: "Cancelled.",
  retryable: false,
  at: "2026-06-01T12:00:00.000Z",
} as const satisfies SixbFailure<"runtime.cancelled">

/** A job put last in every check: once it is heard, so is all that came before it. */
const MARKER = "contract.marker"
const JOB = "contract.job"

const TOPICS = [
  "sync",
  "pipeline",
  "projection",
  "workflow",
  "agent.turn",
  "agent.node",
  "events",
  `job:${JOB}`,
  `job:${MARKER}`,
] as const satisfies readonly WorkTopic[]

/**
 * Provider-neutral contract for wake-ups: which writes announce which work, once they commit, and
 * that a look announces nothing, or a worker's own looks would keep it awake.
 */
export function runWorkWakeupsContractSuite<TStorage extends WorkWakeupsContractStorage>(
  label: string,
  options: WorkWakeupsContractSuiteOptions<TStorage>
): void {
  describe(`${label} work wake-ups`, () => {
    let storage: TStorage
    let stores: Required<WorkWakeupsContractStorage>
    let watches: ReadonlyMap<WorkTopic, WorkWatch>
    let heard: WorkTopic[] = []
    let onHeard: () => void = () => {}

    beforeEach(async () => {
      storage = await options.createStorage()
      stores = storage as unknown as Required<WorkWakeupsContractStorage>
      heard = []
      onHeard = () => {}

      watches = new Map(
        TOPICS.map((topic) => [
          topic,
          stores.wakeups.watch({
            projectId,
            topics: [topic],
            onReady: () => {
              heard.push(topic)
              onHeard()
            },
          }),
        ])
      )
      if (options.hearsOtherProcesses) await untilHeard(() => heard.length >= TOPICS.length)
    })

    afterEach(async () => {
      for (const watch of watches.values()) watch.stop()
      await options.cleanup?.(storage)
    })

    async function untilHeard(enough: () => boolean): Promise<void> {
      while (!enough()) {
        await new Promise<void>((resolve) => {
          onHeard = resolve
        })
      }
    }

    /** Waits for whatever was announced so far to be heard. */
    async function untilSettled(): Promise<void> {
      const marker: WorkTopic = `job:${MARKER}`
      heard = heard.filter((topic) => topic !== marker)
      await stores.jobs.put({ projectId, kind: MARKER, key: crypto.randomUUID(), payload: {} })
      await untilHeard(() => heard.includes(marker))
    }

    /** The topics `write` announced, each once. */
    async function topicsOf(write: () => Promise<unknown>): Promise<readonly WorkTopic[]> {
      await untilSettled()
      heard = []
      await write()

      await untilSettled()
      return [...new Set(heard)].filter((topic) => topic !== `job:${MARKER}`)
    }

    const queueSync = (
      id: string,
      on: Pick<WorkWakeupsContractStorage, "executions" | "syncRuns"> = stores
    ) =>
      queueTestSyncRun(on, { id, projectId, syncId: "orders", datasetId: "orders", mode: "merge" })

    const queuePipeline = (id: string) =>
      queueTestPipelineRun(stores, { id, projectId, pipelineId: "daily" })

    const queueProjection = (id: string) =>
      queueTestProjectionRun(stores, {
        id,
        projectId,
        identity: {
          projectionId: "customers",
          projectionKind: "object",
          protocol: "replacement",
          datasetVersion: {
            datasetId: "customers",
            versionId: id,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          ontologyRevision: "ontology-1",
          projectionRevision: "projection-1",
          ownershipHash: "ownership-1",
        },
        target: { objectTypeId: "Customer" },
      })

    const queueWorkflow = async (id: string) => {
      const executionId = await createTestWorkflowExecution(stores.executions, {
        projectId,
        workflowId: "classify",
        runId: id,
      })
      return stores.workflowRuns.queue({
        id,
        projectId,
        executionId,
        workflowId: "classify",
        input: {},
        concurrencyKey: "thread-1",
      })
    }

    const claimWorkflow = (id: string) =>
      claimTestWorkflowRun(stores.workflowRuns, { projectId, id, definitionHashes })

    test("a queued run wakes the workers of its kind, and no other", async () => {
      expect(await topicsOf(() => queueSync("sync-1"))).toEqual(["sync"])
      expect(await topicsOf(() => queuePipeline("pipeline-1"))).toEqual(["pipeline"])
      expect(await topicsOf(() => queueProjection("projection-1"))).toEqual(["projection"])
      expect(await topicsOf(() => queueWorkflow("workflow-1"))).toEqual(["workflow"])
    })

    const queueTurn = async (id: string, spec: Partial<ConversationAgentRunSpec> = {}) => {
      const executionId = await createTestAgentExecution(stores, {
        projectId,
        runId: id,
        authority: "inherited",
      })
      return stores.agents.runs.create({
        id,
        projectId,
        threadId: "thread-1",
        triggerMessageId: `message:${id}`,
        executionId,
        spec: { model: { provider: "test", modelId: "large" }, ...spec },
      })
    }

    const thread = {
      id: "thread-1",
      projectId,
      ownerPrincipal: { type: "user", id: "user-1" },
    } as const

    test("a queued agent turn wakes the agent workers", async () => {
      await stores.agents.threads.create(thread)

      expect(await topicsOf(() => queueTurn("turn-1"))).toEqual(["agent.turn"])
    })

    // A worker runs no turn queued for a computer, until its conversation comes back to the cloud.
    test("a turn that moves from a computer to the cloud wakes the agent workers", async () => {
      const computer = { id: "laptop", name: "Laptop", folder: "/work" }
      await stores.agents.threads.create({ ...thread, runsOn: "computer", computer })
      await queueTurn("turn-1", { runsOn: "computer", computer })

      const topics = await topicsOf(() =>
        stores.agents.threads.moveToCloud({ projectId, id: "thread-1" })
      )

      expect(topics).toEqual(["agent.turn"])
    })

    test("a workflow's agent node wakes the agent workers, queued or handed back", async () => {
      const { executionId: sourceExecutionId } = await queueWorkflow("workflow-1")
      const { execution } = await claimWorkflow("workflow-1")
      await stores.workflowRuns.nodes.start({
        id: "node-1",
        projectId,
        workflowRunId: "workflow-1",
        workflowId: "classify",
        nodeIndex: 0,
        nodeType: "agent",
        nodeId: "triage",
        nodeKey: "triage",
        input: {},
        executionToken: execution.token,
      })
      const executionId = await createTestAgentExecution(stores, {
        projectId,
        actorId: "triage-agent",
        runId: "node-1",
        sourceExecutionId,
      })

      const { agentNodes } = stores.workflowRuns
      const queued = await topicsOf(() =>
        agentNodes.create({
          projectId,
          nodeRunId: "node-1",
          executionId,
          actorId: "triage-agent",
          prompt: "Triage.",
        })
      )
      const taken = await agentNodes.claimNext({ projectId })
      const handedBack = await topicsOf(() =>
        agentNodes.handBack({
          projectId,
          nodeRunId: "node-1",
          executionToken: taken?.run.execution?.token ?? "",
          spentAttempt: true,
        })
      )

      expect(queued).toEqual(["agent.node"])
      expect(handedBack).toEqual(["agent.node"])
    })

    test("a job wakes the workers of its kind, put, retried or handed back", async () => {
      const ref = { projectId, kind: JOB, key: "a" }
      const claim = async () => {
        const job = await stores.jobs.claimNext({ projectId, kinds: [JOB] })
        return { ...ref, executionToken: job?.execution.token ?? "" }
      }

      expect(await topicsOf(() => stores.jobs.put({ ...ref, payload: {} }))).toEqual([`job:${JOB}`])

      const first = await claim()
      expect(
        await topicsOf(() => stores.jobs.retry({ ...first, error: "failed", delayMs: 0 }))
      ).toEqual([`job:${JOB}`])

      const second = await claim()
      expect(await topicsOf(() => stores.jobs.handBack(second))).toEqual([`job:${JOB}`])
    })

    test("events wake those who read the log, appended alone or in a transaction", async () => {
      const events = [{ type: "order.created", key: "Order:1", event: {} }]
      await untilSettled()

      // Waited for by name: a storage may announce events a moment after the write returned.
      heard = []
      await stores.events.append({ projectId, events })
      await untilHeard(() => heard.includes("events"))

      heard = []
      await stores.transaction((tx) => tx.events.append({ projectId, events }))
      await untilHeard(() => heard.includes("events"))
    })

    // A job asked for again while it runs waits as that once it is complete.
    test("a job replaced while it ran wakes the workers of its kind once it is complete", async () => {
      const ref = { projectId, kind: JOB, key: "a" }
      await stores.jobs.put({ ...ref, payload: { n: 1 } })
      const job = await stores.jobs.claimNext({ projectId, kinds: [JOB] })
      await stores.jobs.put({ ...ref, payload: { n: 2 }, replace: true })

      const topics = await topicsOf(() =>
        stores.jobs.complete({ ...ref, executionToken: job?.execution.token ?? "" })
      )

      expect(topics).toEqual([`job:${JOB}`])
      expect((await stores.jobs.claimNext({ projectId, kinds: [JOB] }))?.payload).toEqual({ n: 2 })
    })

    test("a run handed back wakes the workers of its kind", async () => {
      await queuePipeline("pipeline-1")
      const { execution } = await claimTestRun(stores.pipelineRuns, { projectId, id: "pipeline-1" })

      const topics = await topicsOf(() =>
        stores.pipelineRuns.handBack({
          projectId,
          id: "pipeline-1",
          executionToken: execution.token,
          spentAttempt: false,
        })
      )

      expect(topics).toEqual(["pipeline"])
    })

    test("a cancelled run wakes the workers of the run it held back", async () => {
      const cancel = { projectId, id: "run-1", cancelledAt: new Date(), error: cancelled }
      await queueSync("run-1")
      await queuePipeline("run-1")
      await queueProjection("run-1")
      await claimTestRun(stores.syncRuns, { projectId, id: "run-1" })
      await claimTestRun(stores.pipelineRuns, { projectId, id: "run-1" })
      await stores.projectionRuns.claimNext({ projectId })

      expect(await topicsOf(() => stores.syncRuns.cancel(cancel))).toEqual(["sync"])
      expect(await topicsOf(() => stores.pipelineRuns.cancel(cancel))).toEqual(["pipeline"])
      expect(await topicsOf(() => stores.projectionRuns.cancel(cancel))).toEqual(["projection"])
    })

    // Runs of one sync, pipeline, projection or concurrency key go one at a time.
    test("a run that ends wakes the workers of the run it held back", async () => {
      await queueSync("sync-1")
      const sync = await claimTestRun(stores.syncRuns, { projectId, id: "sync-1" })
      await queueSync("sync-2")
      expect(
        await topicsOf(() =>
          stores.syncRuns.finish({
            projectId,
            id: "sync-1",
            executionToken: sync.execution.token,
            status: "succeeded",
            rowsRead: 0,
          })
        )
      ).toEqual(["sync"])

      await queuePipeline("pipeline-1")
      const pipeline = await claimTestRun(stores.pipelineRuns, { projectId, id: "pipeline-1" })
      await queuePipeline("pipeline-2")
      expect(
        await topicsOf(() =>
          stores.pipelineRuns.finish({
            projectId,
            id: "pipeline-1",
            executionToken: pipeline.execution.token,
            status: "succeeded",
          })
        )
      ).toEqual(["pipeline"])

      await queueProjection("projection-1")
      const projection = await stores.projectionRuns.claimNext({ projectId })
      if (!projection) throw new Error("[WakeupsContract] No projection run was claimed.")
      await queueProjection("projection-2")
      expect(
        await topicsOf(() =>
          stores.projectionRuns.finish({
            projectId,
            id: "projection-1",
            executionToken: projection.run.execution.token,
            identity: projection.run.identity,
            protocol: "replacement",
            status: "succeeded",
          })
        )
      ).toEqual(["projection"])

      await queueWorkflow("workflow-1")
      const workflow = await claimWorkflow("workflow-1")
      await queueWorkflow("workflow-2")
      expect(
        await topicsOf(() =>
          stores.workflowRuns.finish({
            projectId,
            id: "workflow-1",
            executionToken: workflow.execution.token,
            status: "succeeded",
            output: {},
          })
        )
      ).toEqual(["workflow"])
    })

    /** Queues and claims `id`, and starts the node it will fall asleep on. */
    const startNode = async (id: string) => {
      await queueWorkflow(id)
      const { execution } = await claimWorkflow(id)
      await stores.workflowRuns.nodes.start({
        id: `${id}:sleep`,
        projectId,
        workflowRunId: id,
        workflowId: "classify",
        nodeIndex: 0,
        nodeType: "sleep",
        nodeId: "later",
        nodeKey: "later",
        input: {},
        executionToken: execution.token,
      })
      return { nodeRunId: `${id}:sleep`, executionToken: execution.token }
    }

    // A sleeping run keeps its place under its key, and the worker it leaves looks again on its own.
    // Reproduce: announce `park`, or notify every change of status but to `running` in the
    // `workflow_runs_ready` trigger.
    test("a run that falls asleep for later wakes nobody", async () => {
      const sleeping = await startNode("sleeping")
      const waiting = await startNode("waiting")

      const asleep = await topicsOf(() =>
        stores.workflowRuns.park({
          projectId,
          id: "sleeping",
          ...sleeping,
          reason: "sleep",
          wakeAt: new Date(Date.now() + 3_600_000),
        })
      )
      const untilWoken = await topicsOf(() =>
        stores.workflowRuns.park({ projectId, id: "waiting", ...waiting, reason: "agent" })
      )

      expect([asleep, untilWoken]).toEqual([[], []])
    })

    // Reproduce: announce `claimNext` or `renew` too. An idle worker would then wake itself, and
    // every other worker of its kind, at each look.
    test("a look, a claim and a renewal wake nobody", async () => {
      await queueSync("sync-1")

      let token = ""
      const claimed = await topicsOf(async () => {
        const taken = await stores.syncRuns.claimNext({ projectId })
        token = taken?.run.execution?.token ?? ""
      })
      const renewed = await topicsOf(() =>
        stores.syncRuns.renew({ projectId, id: "sync-1", executionToken: token })
      )
      const looked = await topicsOf(() => stores.syncRuns.claimNext({ projectId }))

      expect(token).not.toBe("")
      expect([claimed, renewed, looked]).toEqual([[], [], []])
    })

    test("a transaction announces what it made ready once it commits, and never when it rolls back", async () => {
      const beforeCommit: WorkTopic[][] = []
      const committed = await topicsOf(() =>
        stores.transaction(async (tx) => {
          await queueSync("committed", tx)
          beforeCommit.push([...heard])
        })
      )

      const rolledBack = await topicsOf(() =>
        stores
          .transaction(async (tx) => {
            await queueSync("rolled-back", tx)
            throw new Error("rolled back")
          })
          .catch(() => undefined)
      )

      expect(beforeCommit).toEqual([[]])
      expect(committed).toEqual(["sync"])
      expect(rolledBack).toEqual([])
    })

    test("a watch that stopped is woken no more", async () => {
      watches.get("sync")?.stop()

      expect(await topicsOf(() => queueSync("sync-1"))).toEqual([])
    })

    test("a storage that hears no other process never promises a wait", async () => {
      expect(await watches.get("sync")?.nextReadyMs()).toBe(options.hearsOtherProcesses ? null : 0)
    })
  })
}
