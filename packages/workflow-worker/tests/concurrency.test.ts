import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  prop,
  ref,
  SixbHost,
  type WorkflowDefinition,
} from "@sixb/core"
import type { QueueDelivery } from "@sixb/core/internal/workers"
import type { ClaimedQueueJob, WorkflowQueueJob } from "@sixb/core/queues"
import type { WorkflowNodeRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../src"

afterEach(() => {
  setSystemTime()
})

const workers: WorkflowWorker[] = []

afterEach(async () => {
  for (const worker of workers) await worker.stop().catch(() => {})
  workers.length = 0
})

const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

/** Each run of the step waits until the test opens the gate it pushed, by run id. */
const gates = new Map<string, () => void>()
const classify = defineWorkflowStep("classify")
  .input({ thread: ref(EmailThread) })
  .output({})
  .run(async ({ input }) => {
    await new Promise<void>((resolve) => gates.set(input.thread.primaryId, resolve))
    return {}
  })

afterEach(() => gates.clear())

function classifyThread(limit: number) {
  return defineWorkflow("classify-thread")
    .input({ thread: ref(EmailThread) })
    .concurrency({ key: () => "thread-1", limit })
    .then(classify)
}

function createHost(workflows: readonly WorkflowDefinition[]) {
  return new SixbHost({
    id: "workflow-concurrency-worker",
    ontology: [EmailThread],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
    workflows,
  })
}

/** Each run gets its own gate: the input names it, the key is the same for all. */
async function request(host: SixbHost, workflow: WorkflowDefinition, runId: string) {
  await createTestSixb(host).workflows.requestById({
    workflowId: workflow.id,
    runId,
    input: { thread: { objectTypeId: "EmailThread", primaryId: runId } },
  })
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 2_000) {
  const startedAt = Date.now()
  while (!(await condition())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("[Test] Timed out waiting.")
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

async function nodeRuns(host: SixbHost): Promise<readonly WorkflowNodeRunRecord[]> {
  const listed = await host.storage.workflowRuns?.nodes.list({ projectId: host.id })
  return listed?.nodes ?? []
}

/** The most runs whose step overlapped at one time, read from the node runs' recorded times. */
function mostAtOnce(nodes: readonly WorkflowNodeRunRecord[]): number {
  const edges = nodes.flatMap((node) => [
    { at: node.startedAt.getTime(), delta: 1 },
    { at: (node.finishedAt ?? new Date(8.64e15)).getTime(), delta: -1 },
  ])
  edges.sort((left, right) => left.at - right.at || left.delta - right.delta)

  let current = 0
  let most = 0
  for (const edge of edges) {
    current += edge.delta
    most = Math.max(most, current)
  }
  return most
}

class InspectableWorkflowWorker extends WorkflowWorker {
  /** One delivery of a job, as the queue would hand it, and what the worker decides after it. */
  async deliver(job: WorkflowQueueJob) {
    const claimed: ClaimedQueueJob<WorkflowQueueJob> = {
      leaseId: `lease:${job.attempt}`,
      claimedAt: new Date().toISOString(),
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      job,
    }
    const delivery = {
      claimed,
      state: "claimed",
      leaseExpiresAt: claimed.leaseExpiresAt,
      onLeaseRenewed: () => () => {},
    } as unknown as QueueDelivery<WorkflowQueueJob>

    const error = await this.execute(claimed, new AbortController().signal, delivery).then(
      () => null,
      (thrown: unknown) => thrown
    )
    return error === null ? null : this.onExecutionError(claimed, error)
  }
}

describe("runs of one key", () => {
  // Reproduce: return `SIBLING_RECHECK_BACKOFF.initialMs` alone from the waiting branch of
  // `deferredDecision`. Every look then comes a minute after the last.
  test("a held run looks again later each time, up to every ten minutes", async () => {
    const workflow = classifyThread(1)
    const host = createHost([workflow])
    await request(host, workflow, "first")
    await request(host, workflow, "second")
    const worker = new InspectableWorkflowWorker(host)

    const job = (runId: string, attempt: number): WorkflowQueueJob => ({
      id: runId,
      projectId: host.id,
      type: "workflow.run.requested",
      payload: { runId },
      attempt,
      createdAt: new Date().toISOString(),
      availableAt: new Date().toISOString(),
    })

    // The first run is in progress: it started, and its step waits on its gate.
    const started = worker.deliver(job("first", 1))
    await waitForGate("first")

    // A still clock: each delay reads exactly as the worker decided it.
    setSystemTime(new Date("2026-11-29T09:00:00.000Z"))

    const delays: number[] = []
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const decision = await worker.deliver(job("second", attempt))
      if (decision?.kind !== "retry" || !decision.availableAt) {
        throw new Error("[Test] A held run should come back later.")
      }
      delays.push((Date.parse(decision.availableAt) - Date.now()) / 60_000)
    }

    expect(delays).toEqual([1, 2, 4, 8, 10, 10])

    setSystemTime()
    gates.get("first")?.()
    await started
  })

  // Reproduce: skip `wakeNext` in `WorkflowWorkerObserver.onRunFinished`. The second run then
  // starts only at its next look, a minute later, and this test times out.
  test("run one at a time, oldest first, and each that ends starts the next", async () => {
    const workflow = classifyThread(1)
    const host = createHost([workflow])
    for (const id of ["run-1", "run-2", "run-3"]) await request(host, workflow, id)

    const worker = new WorkflowWorker(host, { concurrency: 3 })
    workers.push(worker)
    await worker.start()

    for (const id of ["run-1", "run-2", "run-3"]) {
      await waitForGate(id)
      expect([...gates.keys()]).toEqual([id])
      gates.get(id)?.()
      gates.delete(id)
    }

    await waitFor(async () => (await nodeRuns(host)).every((node) => node.status === "succeeded"))

    const nodes = [...(await nodeRuns(host))].sort(
      (left, right) => left.startedAt.getTime() - right.startedAt.getTime()
    )
    expect(nodes.map((node) => node.workflowRunId)).toEqual(["run-1", "run-2", "run-3"])
    expect(mostAtOnce(nodes)).toBe(1)
  })

  // Reproduce: return early from `wakeNextWithRoomLeft`. Both ends wake run-3, and run-4 waits for
  // its next look with a slot free, so this test times out.
  test("under limit 2, two runs that end together leave no slot idle", async () => {
    const workflow = classifyThread(2)
    const host = createHost([workflow])
    for (const id of ["run-1", "run-2", "run-3", "run-4"]) await request(host, workflow, id)

    const worker = new WorkflowWorker(host, { concurrency: 4 })
    workers.push(worker)
    await worker.start()

    await waitForGate("run-1")
    await waitForGate("run-2")
    expect(gates.has("run-3")).toBe(false)

    gates.get("run-1")?.()
    gates.get("run-2")?.()

    await waitForGate("run-3")
    await waitForGate("run-4")
    gates.get("run-3")?.()
    gates.get("run-4")?.()

    await waitFor(async () => (await nodeRuns(host)).every((node) => node.status === "succeeded"))
    expect(mostAtOnce(await nodeRuns(host))).toBe(2)
  })
})

async function waitForGate(id: string): Promise<void> {
  await waitFor(() => gates.has(id))
}
