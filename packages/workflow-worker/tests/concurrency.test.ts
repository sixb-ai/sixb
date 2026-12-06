import { afterEach, describe, expect, test } from "bun:test"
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
import type { WorkflowNodeRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../src"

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

describe("runs of one key", () => {
  // Reproduce: drop `this.wakeUp()` from `RunClaimWorker.run`. The next run then starts only at
  // the worker's next idle look, a second later, past the wait for its step.
  test("run one at a time, oldest first, and each that ends starts the next", async () => {
    const workflow = classifyThread(1)
    const host = createHost([workflow])
    for (const id of ["run-1", "run-2", "run-3"]) await request(host, workflow, id)

    const worker = new WorkflowWorker(host, { concurrency: 3 })
    workers.push(worker)
    await worker.start()

    for (const id of ["run-1", "run-2", "run-3"]) {
      await waitForGate(id, id === "run-1" ? undefined : NEXT_STARTS_MS)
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

  // Reproduce: drop `this.wakeUp()` from `RunClaimWorker.run`. Runs 3 and 4 then wait for the
  // worker's next idle look with both slots free, past the wait for their steps.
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

    await waitForGate("run-3", NEXT_STARTS_MS)
    await waitForGate("run-4", NEXT_STARTS_MS)
    gates.get("run-3")?.()
    gates.get("run-4")?.()

    await waitFor(async () => (await nodeRuns(host)).every((node) => node.status === "succeeded"))
    expect(mostAtOnce(await nodeRuns(host))).toBe(2)
  })
})

/** Well under the worker's idle look: a run that ends starts the next one at once. */
const NEXT_STARTS_MS = 500

async function waitForGate(id: string, timeoutMs?: number): Promise<void> {
  await waitFor(() => gates.has(id), timeoutMs)
}
