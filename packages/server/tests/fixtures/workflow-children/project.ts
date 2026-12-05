import {
  defineIntervention,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  prop,
  ref,
  SixbHost,
} from "@sixb/core"
import { PostgresStorage } from "../../../../../storage/pg/src"

// A mailbox's history classified thread by thread: a parent lists the threads, and runs one
// classification per thread, or one for a single thread, and reports. Shared by the e2e test and
// the worker processes it kills.

export const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

type Held = ReturnType<typeof Promise.withResolvers<void>>

/** Threads whose classification waits until the test lets it go, by thread id. */
export const heldThreads = new Map<string, Held>()
/** Threads whose classification fails. */
export const failingThreads = new Set<string>()
/** Threads whose classification fails its first attempt only, as a flaky provider does. */
export const flakyThreads = new Map<string, number>()
/** Called once a held classification has started, by thread id. */
export const onHeld = { started: (_threadId: string) => {} }

export function holdThread(threadId: string): Held {
  const held = Promise.withResolvers<void>()
  heldThreads.set(threadId, held)
  return held
}

const classify = defineWorkflowStep("classify", { retry: { attempts: 2, backoffMs: 50 } })
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .run(async ({ input, attempt }) => {
    const { primaryId } = input.thread
    const held = heldThreads.get(primaryId)
    if (held) {
      onHeld.started(primaryId)
      await held.promise
    }
    if (failingThreads.has(primaryId)) throw new Error(`Thread ${primaryId} cannot be read.`)
    if (flakyThreads.has(primaryId) && attempt === 1) {
      flakyThreads.set(primaryId, attempt)
      throw new Error("The provider timed out.")
    }

    return { kind: primaryId.endsWith("7") ? "invoice" : "other" }
  })

const reviewKind = defineIntervention("review-kind")
  .input({ kind: "string" })
  .response({ kind: "string" })

const threadInput = { thread: ref(EmailThread) }

export const classifyThread = defineWorkflow("classify-thread")
  .input(threadInput)
  .output({ kind: "string" })
  .then(classify)

/** A classification a person confirms before it counts. */
export const confirmThread = defineWorkflow("confirm-thread")
  .input(threadInput)
  .output({ kind: "string" })
  .then(classify)
  .then(reviewKind)

const listThreads = defineWorkflowStep("list-threads")
  .input({ count: "integer" })
  .output({ ids: { type: "array", items: "string" } })
  .run(({ input }) => ({ ids: Array.from({ length: input.count }, (_, index) => `t${index}`) }))

const report = defineWorkflowStep("report")
  .input({ succeeded: "integer", failed: "integer" })
  .output({ line: "string" })
  .run(({ input }) => ({ line: `${input.succeeded} classified, ${input.failed} failed` }))

function threadsOf(ids: readonly string[]) {
  return ids.map((id) => ({ thread: { objectTypeId: EmailThread.id, primaryId: id } }))
}

function history(id: string, options: { concurrency: number; allowFailures?: boolean }) {
  return defineWorkflow(id)
    .input({ count: "integer" })
    .then(listThreads)
    .forEach(classifyThread, ({ steps }) => threadsOf(steps.listThreads.ids), options)
    .then(report)
}

export const classifyHistory = history("classify-history", { concurrency: 10 })
export const classifyHistoryLenient = history("classify-history-lenient", {
  concurrency: 10,
  allowFailures: true,
})
export const classifyHistoryWide = history("classify-history-wide", { concurrency: 50 })

/** One thread, its classification run as a child, then reported. */
export const routeThread = defineWorkflow("route-thread")
  .input(threadInput)
  .then(classifyThread)
  .then(report, ({ steps }) => ({
    succeeded: steps.classifyThread.kind === "invoice" ? 1 : 0,
    failed: 0,
  }))

export const routeConfirmed = defineWorkflow("route-confirmed")
  .input(threadInput)
  .then(confirmThread)

export function thread(primaryId: string) {
  return { thread: { objectTypeId: EmailThread.id, primaryId } }
}

export interface ProjectOptions {
  readonly connectionString: string
  readonly schemaName: string
  /** Shared by the hosts that stand for workers of one deployment, as one queue service. */
  readonly queues?: InMemoryQueues
  readonly poolSize?: number
}

export function createProjectHost(options: ProjectOptions) {
  const storage = new PostgresStorage({
    connectionString: options.connectionString,
    schemaName: options.schemaName,
    max: options.poolSize ?? 4,
  })
  const host = new SixbHost({
    id: "mailbox",
    ontology: [EmailThread],
    workflows: [
      classifyThread,
      confirmThread,
      classifyHistory,
      classifyHistoryLenient,
      classifyHistoryWide,
      routeThread,
      routeConfirmed,
    ],
    storage,
    queues: options.queues ?? new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })

  return { host, storage }
}
