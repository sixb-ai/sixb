import {
  defineAction,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  param,
  prop,
  ref,
  SixbHost,
} from "@sixb/core"
import { PostgresStorage } from "../../../../../storage/pg/src"

// A mailroom: each email thread is loaded, classified and filed in the ledger through an action;
// a nightly pass classifies a hundred threads, one child run each. Its classifier and its ledger
// go down for a while, and a deploy fixes a step.

export const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

/** What the outside world does, across the workers of this process. */
export const world = {
  ledgerReadOnly: false,
  brokenThreads: new Set<string>(),
  loads: 0,
  classifications: 0,
  filed: [] as string[],
}

const loadThread = defineWorkflowStep("load-thread")
  .input({ thread: ref(EmailThread) })
  .output({ subject: "string" })
  .run(({ input }) => {
    world.loads += 1
    return { subject: `Invoice ${input.thread.primaryId}` }
  })

/** v1 reads the subject with a bug the deploy fixes: every attempt fails the same way. */
function classify(version: "v1" | "v2") {
  return defineWorkflowStep("classify", { retry: { attempts: 2, backoffMs: 50 } })
    .input({ subject: "string" })
    .output({ kind: "string", subject: "string" })
    .run(({ input }) => {
      world.classifications += 1
      if (version === "v1") throw new Error("The classifier rejects the subject's encoding.")
      return { kind: "invoice", subject: input.subject }
    })
}

export const fileInvoice = defineAction("file-invoice")
  .params({ subject: param("string") })
  .writeback(({ params }) => {
    if (world.ledgerReadOnly) throw new Error("The ledger is read-only for maintenance.")
    world.filed.push(params.subject)
  })

export function classifyEmail(version: "v1" | "v2") {
  return defineWorkflow("classify-email")
    .input({ thread: ref(EmailThread) })
    .then(loadThread)
    .then(classify(version))
    .then(fileInvoice, ({ steps }) => ({ params: { subject: steps.classify.subject } }))
}

const classifyOne = defineWorkflowStep("classify-one", { retry: { attempts: 1 } })
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .run(({ input }) => {
    if (world.brokenThreads.has(input.thread.primaryId)) {
      throw new Error(`Thread ${input.thread.primaryId} has no readable message.`)
    }
    return { kind: "other" }
  })

export const classifyThread = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread) })
  .then(classifyOne)

const listThreads = defineWorkflowStep("list-threads")
  .input({ count: "integer" })
  .output({ ids: { type: "array", items: "string" } })
  .run(({ input }) => ({ ids: Array.from({ length: input.count }, (_, index) => `t${index}`) }))

const report = defineWorkflowStep("report")
  .input({ succeeded: "integer", failed: "integer" })
  .output({ line: "string" })
  .run(({ input }) => ({ line: `${input.succeeded} classified, ${input.failed} failed` }))

export const classifyHistory = defineWorkflow("classify-history")
  .input({ count: "integer" })
  .then(listThreads)
  .forEach(
    classifyThread,
    ({ steps }) =>
      steps.listThreads.ids.map((id) => ({
        thread: { objectTypeId: "EmailThread" as const, primaryId: id },
      })),
    { concurrency: 10 }
  )
  .then(report)

export interface ProjectOptions {
  readonly connectionString: string
  readonly schemaName: string
  readonly version?: "v1" | "v2"
  /** Shared by the hosts that stand for processes of one deployment, as one queue service. */
  readonly queues?: InMemoryQueues
}

/** One process of the project: its own pool on the shared database. */
export function createProjectHost(options: ProjectOptions) {
  const storage = new PostgresStorage({
    connectionString: options.connectionString,
    schemaName: options.schemaName,
    max: 12,
  })
  const host = new SixbHost({
    id: "mailroom",
    ontology: [EmailThread],
    actions: [fileInvoice],
    workflows: [classifyEmail(options.version ?? "v2"), classifyHistory, classifyThread],
    storage,
    queues: options.queues ?? new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    onError() {},
  })

  return { host, storage }
}
