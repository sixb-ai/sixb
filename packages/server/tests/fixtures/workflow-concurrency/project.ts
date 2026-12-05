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

// A shared inbox: every change of an email thread classifies it again,
// and a thread that needs a person waits for their review. Shared by the e2e test and the worker
// process it kills while that process holds a thread.

export const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

type Held = ReturnType<typeof Promise.withResolvers<void>>

/** Threads whose classification waits until the test lets it go, by thread id. */
export const heldThreads = new Map<string, Held>()

/** Holds a thread's classification until the test opens it. */
export function holdThread(threadId: string): Held {
  const held = Promise.withResolvers<void>()
  heldThreads.set(threadId, held)
  return held
}

/** Called once a held classification has started, by thread id. */
export const onHeld = { started: (_threadId: string) => {} }

const classify = defineWorkflowStep("classify")
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .run(async ({ input }) => {
    const held = heldThreads.get(input.thread.primaryId)
    if (held) {
      onHeld.started(input.thread.primaryId)
      await held.promise
    }
    return { kind: "invoice" }
  })

const threadInput = { thread: ref(EmailThread) }

/** One classification at a time per thread; each change gets its own run. */
export const classifyThread = defineWorkflow("classify-thread")
  .input(threadInput)
  .concurrency({ key: ({ input }) => input.thread.primaryId, limit: 1 })
  .then(classify)

/** The same, where a change joins the classification that has not started yet. */
export const classifyThreadJoined = defineWorkflow("classify-thread-joined")
  .input(threadInput)
  .concurrency({ key: ({ input }) => input.thread.primaryId, limit: 1, join: true })
  .then(classify)

const reviewClassification = defineIntervention("review-classification")
  .input({ kind: "string" })
  .response({ confirmed: "boolean" })

/** A classification a person confirms: the thread stays held while the review waits. */
export const confirmThread = defineWorkflow("confirm-thread")
  .input(threadInput)
  .concurrency({ key: ({ input }) => input.thread.primaryId, limit: 1 })
  .then(classify)
  .then(reviewClassification)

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

/** One process of the project: its own pool on the shared database. */
export function createProjectHost(options: ProjectOptions) {
  const storage = new PostgresStorage({
    connectionString: options.connectionString,
    schemaName: options.schemaName,
    max: options.poolSize ?? 4,
  })
  const host = new SixbHost({
    id: "inbox",
    ontology: [EmailThread],
    workflows: [classifyThread, classifyThreadJoined, confirmThread],
    storage,
    queues: options.queues ?? new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })

  return { host, storage }
}
