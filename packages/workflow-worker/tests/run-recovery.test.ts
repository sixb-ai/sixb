import { expect, setSystemTime, test } from "bun:test"
import {
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { RUN_LEASE_MS } from "@sixb/core/internal/storage"
import {
  claimTestWorkflowRun,
  createTestSixb,
  RecoveryGate,
  runRunRecoveryContractSuite,
} from "@sixb/core/testing"
import { WorkflowWorker } from "../src"

const runId = "wfrun_recovery"

/** Tells a test when an execution has nothing left to do, which `stop` would otherwise decide. */
class WatchedWorkflowWorker extends WorkflowWorker {
  ended: Promise<void> = Promise.resolve()

  protected override executeRun(...args: Parameters<WorkflowWorker["executeRun"]>): Promise<void> {
    const execution = super.executeRun(...args)
    this.ended = execution.then(
      () => {},
      () => {}
    )
    return execution
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

runRunRecoveryContractSuite("Workflow", async () => {
  const gate = new RecoveryGate()
  let starts = 0

  const prepare = defineWorkflowStep("prepare")
    .input({})
    .output({})
    .run(() => ({}))
  const decide = defineWorkflowStep("decide")
    .input({})
    .output({})
    .run(async () => {
      starts += 1
      await gate.wait()
      return {}
    })
  const workflow = defineWorkflow("recovering").input({}).then(prepare).then(decide)

  const host = new SixbHost({
    id: "workflow-recovery",
    ontology: [],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    workflows: [workflow],
  })
  const workflowRuns = host.storage.workflowRuns!
  const readRun = () => workflowRuns.getById({ projectId: host.id, id: runId })

  const first = new WatchedWorkflowWorker(host)

  /** Counts the claims that found nothing ready: a worker that looked, and left every run alone. */
  let emptyClaims = 0
  const claimNext = workflowRuns.claimNext.bind(workflowRuns)
  workflowRuns.claimNext = async (input) => {
    const taken = await claimNext(input)
    if (!taken) emptyClaims += 1
    return taken
  }

  const runWorkerUntilOver = async () => {
    const worker = new WorkflowWorker(host)
    await worker.start()
    try {
      await waitFor(async () => (await readRun())?.status !== "running")
    } finally {
      await worker.stop()
    }
  }

  return {
    afterCrash: "resumes",
    afterShutdown: "resumes",
    leaseMs: RUN_LEASE_MS,

    async begin() {
      await createTestSixb(host).workflows.requestById({
        workflowId: workflow.id,
        runId,
        input: {},
      })
      await first.start()
      await gate.reached
    },
    unblock: () => gate.open(),
    firstExecutionEnded: () => first.ended,

    // The step ignores the stop, as a step is free to: it ends when the test lets it.
    async stop() {
      const stopping = first.stop()
      gate.open()
      await stopping
    },

    redeliver: runWorkerUntilOver,

    // A second worker looks for work while the first holds the run.
    async deliverDuplicate() {
      const before = emptyClaims
      const worker = new WorkflowWorker(host)
      await worker.start()
      await waitFor(() => emptyClaims > before)
      await worker.stop()
    },

    status: async () => String((await readRun())?.status),
    workStarts: () => starts,

    async outputCopies() {
      const { nodes } = await workflowRuns.nodes.list({
        projectId: host.id,
        workflowRunId: runId,
        statuses: ["succeeded"],
      })
      return nodes.filter((node) => node.nodeKey === "decide").length
    },
    dispose: () => first.stop(),
  }
})

// Drop the `givenUp` check from `executeRun` to watch this run resume for good.
test("a run given up on ends failed, with the node it left running", async () => {
  const gate = new RecoveryGate()
  const step = defineWorkflowStep("step")
    .input({})
    .output({})
    .run(() => gate.wait().then(() => ({})))
  const workflow = defineWorkflow("spent").input({}).then(step)
  const host = new SixbHost({
    id: "workflow-recovery",
    ontology: [],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    workflows: [workflow],
    onError() {},
  })
  const workflowRuns = host.storage.workflowRuns!
  const readRun = () => workflowRuns.getById({ projectId: host.id, id: runId })

  await createTestSixb(host).workflows.requestById({ workflowId: workflow.id, runId, input: {} })

  const dead = new WorkflowWorker(host)
  await dead.start()
  await gate.reached

  setSystemTime(new Date(Date.now() + RUN_LEASE_MS + 1))
  // Four more executions take the run in turn and die: each claim spends an attempt.
  for (let crash = 1; crash <= 4; crash += 1) {
    const { execution } = await claimTestWorkflowRun(workflowRuns, {
      projectId: host.id,
      id: runId,
    })
    await workflowRuns.handBack({
      projectId: host.id,
      id: runId,
      executionToken: execution.token,
      spentAttempt: true,
    })
  }

  const worker = new WorkflowWorker(host)
  await worker.start()
  await waitFor(async () => (await readRun())?.status !== "running")
  await worker.stop()
  setSystemTime()

  expect(await readRun()).toMatchObject({
    status: "failed",
    error: { message: expect.stringContaining("stopped 5 times") },
  })

  const { nodes } = await workflowRuns.nodes.list({ projectId: host.id, workflowRunId: runId })
  expect(nodes.filter((node) => node.status === "running")).toEqual([])

  // Log the run's event alone in `endRunningWorkflowRun` to watch its node end unsaid.
  const ended = await host.events.read({
    types: ["workflow.run.node.finished", "workflow.run.finished"],
  })
  expect(ended).toMatchObject([
    { payload: { runId, nodeIndex: 0, status: "failed" } },
    { payload: { runId, status: "failed" } },
  ])

  gate.open()
  await dead.stop()
})
