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
  type WorkflowDefinition,
} from "@sixb/core"
import { PostgresStorage } from "../../../../../storage/pg/src"

// An accounts-payable project: an invoice is matched, a person approves its payment, and the
// approval is recorded. Shared by the e2e test and the worker process it kills mid-park.

export const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true })],
})

/** How often each step's code ran, across every worker of this process. */
export const stepCalls = { matchInvoice: 0, recordApproval: 0 }

const matchInvoice = defineWorkflowStep("match-invoice")
  .input({ invoice: ref(Invoice) })
  .output({ invoice: ref(Invoice), amount: "double", supplier: "string" })
  .run(({ input }) => {
    stepCalls.matchInvoice += 1
    return { invoice: input.invoice, amount: 1_250, supplier: "Atelier Morel" }
  })

const approvePayment = defineIntervention("approve-payment")
  .input({ invoice: ref(Invoice), amount: "double" })
  .response({ approved: "boolean" })

/** The deploy that lands while runs wait: the review now asks for a note. */
const approvePaymentWithNote = defineIntervention("approve-payment")
  .input({ invoice: ref(Invoice), amount: "double" })
  .response({ approved: "boolean", note: "string" })

/** Another deploy checks the supplier before the approval, in the approval's place. */
const checkSupplier = defineWorkflowStep("check-supplier")
  .input({ invoice: ref(Invoice), amount: "double", supplier: "string" })
  .output({ invoice: ref(Invoice), amount: "double" })
  .run(({ input }) => ({ invoice: input.invoice, amount: input.amount }))

const recordApproval = defineWorkflowStep("record-approval")
  .input({ approved: "boolean" })
  .output({ recorded: "boolean" })
  .run(({ input }) => {
    stepCalls.recordApproval += 1
    return { recorded: input.approved }
  })

export type ProjectVersion = "v1" | "v2" | "v3"

export function approveInvoice(version: ProjectVersion = "v1"): WorkflowDefinition {
  const draft = defineWorkflow("approve-invoice")
    .input({ invoice: ref(Invoice) })
    .then(matchInvoice)

  if (version === "v2") return draft.then(approvePaymentWithNote).then(recordApproval)
  if (version === "v3") return draft.then(checkSupplier).then(approvePayment).then(recordApproval)

  return draft.then(approvePayment).then(recordApproval)
}

/** Holds the last part of a batch until the test lets it go: the moment its worker is stopped. */
export const lastPart = Promise.withResolvers<void>()

function reconcilePart(index: number) {
  return defineWorkflowStep(`reconcile-part-${index}`)
    .input({ batch: "string" })
    .output({ batch: "string" })
    .run(async ({ input }) => {
      if (index === 11) await lastPart.promise
      return { batch: input.batch }
    })
}

/** Twelve parts, so that node 10 sorts before node 2 by id. */
export const reconcileBatch = defineWorkflow("reconcile-batch")
  .input({ batch: "string" })
  .then(reconcilePart(0))
  .then(reconcilePart(1))
  .then(reconcilePart(2))
  .then(reconcilePart(3))
  .then(reconcilePart(4))
  .then(reconcilePart(5))
  .then(reconcilePart(6))
  .then(reconcilePart(7))
  .then(reconcilePart(8))
  .then(reconcilePart(9))
  .then(reconcilePart(10))
  .then(reconcilePart(11))

export interface ProjectOptions {
  readonly connectionString: string
  readonly schemaName: string
  readonly version?: ProjectVersion
  /** Shared by the hosts that stand for workers of one deployment, as one queue service. */
  readonly queues?: InMemoryQueues
  readonly extraWorkflows?: readonly WorkflowDefinition[]
}

/** One process of the project: its own pool on the shared database. */
export function createProjectHost(options: ProjectOptions) {
  const storage = new PostgresStorage({
    connectionString: options.connectionString,
    schemaName: options.schemaName,
    max: 4,
  })
  const host = new SixbHost({
    id: "accounts-payable",
    ontology: [Invoice],
    workflows: [approveInvoice(options.version), ...(options.extraWorkflows ?? [])],
    storage,
    queues: options.queues ?? new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })

  return { host, storage }
}
