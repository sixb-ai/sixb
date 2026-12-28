import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import {
  defineWorkflow,
  defineWorkflowStep,
  type DomainEvent,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
  type WorkflowDefinition,
} from "@sixb/core"
import { bindDurablePrimitiveExecution } from "@sixb/core/internal/primitive-execution"
import { claimTestWorkflowRun, createTestSixb, dieLogging } from "@sixb/core/testing"
import { runWorkflowJob, runWorkflowResumeJob } from "../src/run-workflow-job"

// A process dies as it logs each event of a run, and the next one takes the run up: the log must
// end up as if nothing had happened.

const projectId = "orders"
const RUN_ID = "run-1"

const send = defineWorkflowStep("send", { retry: { attempts: 1 } })
  .input({ order: "string" })
  .output({ sent: "boolean" })
  .run(() => ({ sent: true }))

const refuse = defineWorkflowStep("refuse", { retry: { attempts: 1 } })
  .input({ order: "string" })
  .output({ sent: "boolean" })
  .run(() => {
    throw new Error("The order was refused.")
  })

const remind = defineWorkflow("remind")
  .input({ order: "string" })
  .sleep(60 * 60_000)
  .then(send)
const reject = defineWorkflow("reject").input({ order: "string" }).then(refuse)

beforeEach(() => {
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
})

describe("a run's events", () => {
  // Removal proof: in the recorder's `write`, `parkWorkflowRun` or `resumeWorkflowRun`, append the
  // events on `storage` once the transaction has committed, or say `workflow.run.started` only for
  // a claim that starts the run; the event the process died on is then never logged.
  test.each([
    "workflow.run.queued",
    "workflow.run.started",
    "workflow.run.node.started",
    "workflow.run.node.waiting",
    "workflow.run.waiting",
    "workflow.run.resumed",
    "workflow.run.node.finished",
    "workflow.run.finished",
  ])("say all that happened once, whoever dies logging %s", async (type) => {
    const undisturbed = await history(remind)
    expect(undisturbed).toContain(type)

    expect(await history(remind, type)).toEqual(undisturbed)
  })

  test.each(["workflow.run.node.finished", "workflow.run.finished"])(
    "say a failed run failed once, whoever dies logging %s",
    async (type) => {
      expect(await history(reject, type)).toEqual(await history(reject))
    }
  )

  // Removal proof: log the event in `retryWorkflowRun` once its transaction has committed.
  test("say a run was retried if it was, when the process dies logging it", async () => {
    const { host, storage } = project(reject)
    const runs = createTestSixb(host).workflows.runs
    await request(host, reject)
    await untilItDies(() => runOnce(host, storage))

    const first = dieLogging(storage, "workflow.run.retried")
    await untilItDies(() => runs.retry(RUN_ID))
    first.revive()
    expect(await storage.workflowRuns.getById({ projectId, id: RUN_ID })).toMatchObject({
      status: "failed",
    })

    await runs.retry(RUN_ID)
    expect(await host.events.read({ types: ["workflow.run.retried"] })).toHaveLength(1)
  })
})

function project(workflow: WorkflowDefinition) {
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [],
    workflows: [workflow],
    storage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    onError() {},
  })

  return { host, storage }
}

async function request(host: SixbHost, workflow: WorkflowDefinition): Promise<void> {
  await createTestSixb(host).workflows.requestById({
    workflowId: workflow.id,
    runId: RUN_ID,
    input: { order: "order-417" },
  })
}

/** What the log says of a run that ended, its process having died once logging `diesLogging`. */
async function history(
  workflow: WorkflowDefinition,
  diesLogging?: DomainEvent["type"]
): Promise<readonly string[]> {
  const { host, storage } = project(workflow)
  const first = diesLogging === undefined ? null : dieLogging(storage, diesLogging)

  await untilItDies(() => request(host, workflow))
  if (first?.died) {
    first.revive()
    await request(host, workflow)
  }

  for (let claims = 0; !(await ended(storage)); claims++) {
    if (claims === 6) throw new Error("[Test] The run never ends.")

    await untilItDies(() => runOnce(host, storage))
    if (first?.died) first.revive()

    // To the end of what the run waits for, and past the lease of a process that died.
    const run = await storage.workflowRuns.getById({ projectId, id: RUN_ID })
    jest.setSystemTime(Math.max(run?.wait?.wakeAt?.getTime() ?? 0, Date.now() + 120_000))
  }

  expect(first?.died ?? true).toBe(true)
  return (await host.events.read()).map((event) => event.type)
}

/** One claim of the run, and all it does before the run waits or ends. */
async function runOnce(host: SixbHost, storage: InMemoryStorage): Promise<void> {
  const held = await claimTestWorkflowRun(storage.workflowRuns, { projectId, id: RUN_ID })
  const { run } = held
  const execution = await storage.executions.getById({ projectId, id: run.executionId })
  if (!execution) throw new Error("[Test] The run has no execution.")

  const { sixb } = bindDurablePrimitiveExecution(host, {
    execution,
    primitive: { kind: "workflow", id: run.workflowId, runId: run.id },
  })
  const runtime = {
    projectId,
    ontology: host.definitions.ontology,
    storage: host.storage,
    workflowRuns: storage.workflowRuns,
    sixb,
  }
  const job = { id: run.id, workflowId: run.workflowId, execution: held.execution }

  if (run.wait) {
    await runWorkflowResumeJob({ runtime, job: { ...job, nodeRunId: run.wait.nodeRunId } })
  } else {
    await runWorkflowJob({ runtime, claim: held, job: { ...job, input: run.input } })
  }
}

/** A process that dies, or whose run fails, leaves what it committed. */
async function untilItDies(work: () => Promise<unknown>): Promise<void> {
  await work().catch(() => {})
}

async function ended(storage: InMemoryStorage): Promise<boolean> {
  const run = await storage.workflowRuns.getById({ projectId, id: RUN_ID })
  return run?.finishedAt !== undefined
}
