import { afterEach } from "bun:test"
import {
  type DomainEvent,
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
  type StoredDomainEvent,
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
    entries.clear()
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
const entries = new Map<string, () => void>()

export const classify = defineWorkflowStep("classify", { retry: { attempts: 1 } })
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .run(async ({ input }) => {
    const { primaryId } = input.thread
    entries.get(primaryId)?.()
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

/**
 * Resolves once the log holds `count` events of `type` that `accept` takes, those already in it
 * included: a test waits on what the runs announce, never on the clock.
 */
export async function announced<TType extends DomainEvent["type"]>(
  host: SixbHost,
  type: TType,
  accept: (event: Extract<StoredDomainEvent, { type: TType }>) => boolean,
  count = 1
): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  let seen = 0

  const stop = await host.events.subscribe({ from: "earliest", types: [type] }, (events) => {
    for (const event of events) {
      if (event.type === type && accept(event as Extract<StoredDomainEvent, { type: TType }>)) {
        seen += 1
      }
    }
    if (seen >= count) resolve()
  })

  try {
    await promise
  } finally {
    stop()
  }
}

export function runs(host: SixbHost) {
  const storage = host.storage.workflowRuns
  if (!storage) throw new Error("[Test] No workflow run storage.")
  return storage
}

/** The run once it has ended `times` times: a retried run ends once more. */
export async function ended(host: SixbHost, id: string, times = 1): Promise<WorkflowRunRecord> {
  await announced(host, "workflow.run.finished", (event) => event.payload.runId === id, times)

  const run = await runs(host).getById({ projectId: host.id, id })
  if (!run) throw new Error(`[Test] Run '${id}' ended but is gone.`)
  return run
}

/** Resolves once the step of each of these threads has started, before it waits on its gate. */
export function entered(ids: readonly string[]): Promise<void> {
  return Promise.all(
    ids.map((id) => {
      const { promise, resolve } = Promise.withResolvers<void>()
      entries.set(id, resolve)
      return promise
    })
  ).then(() => undefined)
}

export async function nodeOf(host: SixbHost, runId: string, nodeId: string) {
  const { nodes } = await runs(host).nodes.list({ projectId: host.id, workflowRunId: runId })
  return nodes.find((node) => node.nodeId === nodeId)
}

export async function children(host: SixbHost, parentRunId: string) {
  const { runs: listed } = await runs(host).list({ projectId: host.id, parentRunId, limit: 1_000 })
  return listed
}
