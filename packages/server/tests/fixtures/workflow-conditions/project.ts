import {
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
  stringEnum,
  type WorkflowDefinition,
} from "@sixb/core"
import { PostgresStorage } from "../../../../../storage/pg/src"

// A mailroom routes each email thread by kind: a thread already decided ends the run, an invoice
// is recorded, then every thread is archived. v2, deployed later, records quotes instead. Shared
// by the e2e test and the worker it kills.

export const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

/** What the mail provider holds, by thread id prefix: `decided-`, `invoice-`, `quote-`. */
function readThread(primaryId: string): {
  readonly decided: boolean
  readonly kind: "invoice" | "quote" | "other"
} {
  const [prefix] = primaryId.split("-")
  return {
    decided: prefix === "decided",
    kind: prefix === "invoice" || prefix === "quote" ? prefix : "other",
  }
}

/** What each step's code did, across every worker of this process. */
export const mailroom = {
  recorded: [] as string[],
  archived: [] as string[],
  /** Archiving never answers: the moment a test kills the worker. */
  hangOnArchive: false,
}

const loadThread = defineWorkflowStep("load-thread")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), decided: "boolean" })
  .run(({ input }) => ({
    thread: input.thread,
    decided: readThread(input.thread.primaryId).decided,
  }))

const classify = defineWorkflowStep("classify")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), kind: stringEnum(["invoice", "quote", "other"]) })
  .run(({ input }) => ({ thread: input.thread, kind: readThread(input.thread.primaryId).kind }))

const recordInvoice = defineWorkflowStep("record-invoice")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), invoiceId: "string" })
  .run(({ input }) => {
    mailroom.recorded.push(input.thread.primaryId)
    return { thread: input.thread, invoiceId: `inv-${input.thread.primaryId}` }
  })

const archive = defineWorkflowStep("archive")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), outcome: "string" })
  .run(async ({ input }) => {
    if (mailroom.hangOnArchive) {
      console.log("archiving")
      await new Promise(() => {})
    }
    mailroom.archived.push(input.thread.primaryId)
    return { thread: input.thread, outcome: "archived" }
  })

export function routeThread(version: "v1" | "v2" = "v1"): WorkflowDefinition {
  return defineWorkflow("route-thread")
    .input({ thread: ref(EmailThread) })
    .output({ outcome: "string" })
    .then(loadThread)
    .endIf(
      ({ steps }) => steps.loadThread.p.decided.eq(true),
      () => ({ outcome: "decided" })
    )
    .then(classify)
    .if(({ steps }) => steps.classify.p.kind.eq(version === "v1" ? "invoice" : "quote"))
    .then(recordInvoice)
    .then(archive)
}

export interface ProjectOptions {
  readonly connectionString: string
  readonly schemaName: string
  readonly version?: "v1" | "v2"
  readonly queues?: InMemoryQueues
}

/** One process of the project: its own pool on the shared database. */
export function createProjectHost(options: ProjectOptions) {
  const storage = new PostgresStorage({
    connectionString: options.connectionString,
    schemaName: options.schemaName,
    max: 4,
  })
  const host = new SixbHost({
    id: "mailroom",
    ontology: [EmailThread],
    workflows: [routeThread(options.version)],
    storage,
    queues: options.queues ?? new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    onError() {},
  })

  return { host, storage }
}
