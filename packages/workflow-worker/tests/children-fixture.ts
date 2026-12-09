import { afterEach } from "bun:test"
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
import type { WorkflowRunRecord } from "@sixb/core/storage"
import { WorkflowWorker } from "../src"

// Shared by the tests of nodes that run workflows: an email thread classified by a child workflow.

export const workers: WorkflowWorker[] = []

/** Opens every gate a test held, so that its workers can stop. */
export const opens: (() => void)[] = []

/** Stops what a test started: call it at the top of each file that uses these. */
export function useChildrenFixture(): void {
  afterEach(async () => {
    for (const open of opens.splice(0)) open()
    for (const worker of workers) await worker.stop().catch(() => {})
    workers.length = 0
    gates.clear()
    failing.clear()
  })
}

export const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

/** A thread's step waits on its gate when the test holds one, and fails when it is failing. */
export const gates = new Map<string, Promise<void>>()
export const failing = new Set<string>()

export const classify = defineWorkflowStep("classify", { retry: { attempts: 1 } })
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .run(async ({ input }) => {
    const { primaryId } = input.thread
    await gates.get(primaryId)
    if (failing.has(primaryId)) throw new Error(`Thread ${primaryId} cannot be classified.`)

    return { kind: primaryId.endsWith("7") ? "invoice" : "other" }
  })

export const classifyThread = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .then(classify)

export const report = defineWorkflowStep("report")
  .input({ succeeded: "integer", failed: "integer" })
  .output({ line: "string" })
  .run(({ input }) => ({ line: `${input.succeeded} classified, ${input.failed} failed` }))

export function threads(ids: readonly string[]) {
  return ids.map((id) => ({ thread: { objectTypeId: "EmailThread" as const, primaryId: id } }))
}

export function createHost(workflows: readonly WorkflowDefinition[]) {
  return new SixbHost({
    id: "workflow-children",
    ontology: [EmailThread],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
    workflows,
  })
}

export async function start(host: SixbHost, concurrency = 8): Promise<WorkflowWorker> {
  const worker = new WorkflowWorker(host, { concurrency })
  workers.push(worker)
  await worker.start()
  return worker
}

export async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const startedAt = Date.now()
  while (!(await condition())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("[Test] Timed out waiting.")
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

export function runs(host: SixbHost) {
  const storage = host.storage.workflowRuns
  if (!storage) throw new Error("[Test] No workflow run storage.")
  return storage
}

export async function ended(host: SixbHost, id: string): Promise<WorkflowRunRecord> {
  let run: WorkflowRunRecord | null = null
  await waitFor(async () => {
    run = await runs(host).getById({ projectId: host.id, id })
    return run?.status === "succeeded" || run?.status === "failed" || run?.status === "cancelled"
  })
  if (!run) throw new Error("[Test] Unreachable.")
  return run
}

export async function nodeOf(host: SixbHost, runId: string, nodeId: string) {
  const { nodes } = await runs(host).nodes.list({ projectId: host.id, workflowRunId: runId })
  return nodes.find((node) => node.nodeId === nodeId)
}

export async function children(host: SixbHost, parentRunId: string) {
  const { runs: listed } = await runs(host).list({ projectId: host.id, parentRunId, limit: 1_000 })
  return listed
}
