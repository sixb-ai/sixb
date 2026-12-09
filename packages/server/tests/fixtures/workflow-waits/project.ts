import {
  defineAgentStep,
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
import type { LanguageModel } from "@sixb/core/models"
import { PostgresStorage } from "../../../../../storage/pg/src"

// An accounts-payable project: an invoice is matched, an agent checks its payment, and the check
// is recorded. Shared by the e2e test and the worker process it kills mid-park.

export const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true })],
})

/** How often each step's code ran, across every worker of this process. */
export const stepCalls = { matchInvoice: 0, recordCheck: 0 }

const matchInvoice = defineWorkflowStep("match-invoice")
  .input({ invoice: ref(Invoice) })
  .output({ invoice: ref(Invoice), amount: "double", supplier: "string" })
  .run(({ input }) => {
    stepCalls.matchInvoice += 1
    return { invoice: input.invoice, amount: 1_250, supplier: "Atelier Morel" }
  })

/** Checked when the worker starts, never called: the test ends the agent's step itself. */
const checkModel: LanguageModel = {
  providerId: "test",
  modelId: "test-model",
  definition: { kind: "language", providerId: "test", modelId: "test-model", capabilities: {} },
  async stream() {
    throw new Error("[Test] The agent step's model must not be called.")
  },
}

const checkPayment = defineAgentStep("check-payment", {
  model: checkModel,
  instructions: "Check the payment against the invoice.",
})
  .input({ invoice: ref(Invoice), amount: "double" })
  .output({ approved: "boolean" })
  .prompt(({ input }) => `Check the payment of invoice '${input.invoice.primaryId}'.`)

/** The deploy that lands while runs wait: the check now returns a note too. */
const checkPaymentWithNote = defineAgentStep("check-payment", {
  model: checkModel,
  instructions: "Check the payment against the invoice.",
})
  .input({ invoice: ref(Invoice), amount: "double" })
  .output({ approved: "boolean", note: "string" })
  .prompt(({ input }) => `Check the payment of invoice '${input.invoice.primaryId}'.`)

/** Another deploy checks the supplier before the payment, in the payment check's place. */
const checkSupplier = defineWorkflowStep("check-supplier")
  .input({ invoice: ref(Invoice), amount: "double", supplier: "string" })
  .output({ invoice: ref(Invoice), amount: "double" })
  .run(({ input }) => ({ invoice: input.invoice, amount: input.amount }))

const recordCheck = defineWorkflowStep("record-check")
  .input({ approved: "boolean" })
  .output({ recorded: "boolean" })
  .run(({ input }) => {
    stepCalls.recordCheck += 1
    return { recorded: input.approved }
  })

export type ProjectVersion = "v1" | "v2" | "v3"

export function checkInvoice(version: ProjectVersion = "v1"): WorkflowDefinition {
  const draft = defineWorkflow("check-invoice")
    .input({ invoice: ref(Invoice) })
    .then(matchInvoice)

  if (version === "v2") return draft.then(checkPaymentWithNote).then(recordCheck)
  if (version === "v3") return draft.then(checkSupplier).then(checkPayment).then(recordCheck)

  return draft.then(checkPayment).then(recordCheck)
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
    workflows: [checkInvoice(options.version), ...(options.extraWorkflows ?? [])],
    storage,
    queues: options.queues ?? new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })

  return { host, storage }
}
