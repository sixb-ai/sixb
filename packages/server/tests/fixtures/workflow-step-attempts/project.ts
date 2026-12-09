import {
  ActionRunFailedError,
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
  type WorkflowDefinition,
} from "@sixb/core"
import { PostgresStorage } from "../../../../../storage/pg/src"

// A mailroom: each email thread is classified by a provider that sometimes fails, an invoice it
// finds is filed through an action, its ledger is pushed to an accounting system, and a thread
// waiting for an answer gets a follow-up later. Shared by the e2e test and the worker it kills.

export const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

/** The classifier's provider, which fails as often as a test tells it to, across the process. */
export const provider = {
  failuresLeft: 0,
  /** An attempt on which the provider never answers: the moment a test kills its worker. */
  hangOnAttempt: 0,
  attemptKeys: [] as string[],
}

const classify = defineWorkflowStep("classify", { retry: { attempts: 3, backoffMs: 100 } })
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), kind: "string", amount: "double" })
  .run(async ({ input, attempt, attemptKey }) => {
    provider.attemptKeys.push(attemptKey)
    console.log(`attempt ${attempt}`)

    if (attempt === provider.hangOnAttempt) await new Promise(() => {})
    if (provider.failuresLeft > 0) {
      provider.failuresLeft -= 1
      throw Object.assign(new Error("The classifier answered 503."), { status: 503 })
    }

    const amount = input.thread.primaryId.startsWith("refund") ? -120 : 1_250
    return { thread: input.thread, kind: "invoice", amount }
  })

export const fileInvoice = defineAction("file-invoice")
  .params({ thread: param("string"), amount: param("double") })
  .validate(({ params }) => {
    if (params.amount <= 0) return { error: "An invoice needs a positive amount." }
  })
  .edits(() => {})

/** How often the filing step's code ran, across every worker of this process. */
export const filing = { calls: 0 }

const file = defineWorkflowStep("file")
  .input({ thread: ref(EmailThread), amount: "double" })
  .output({ actionRunId: "string" })
  .run(async ({ input, sixb, attemptKey }) => {
    filing.calls += 1

    const run = await sixb.actions.request({
      actionId: fileInvoice.id,
      params: { thread: input.thread.primaryId, amount: input.amount },
      runId: `${attemptKey}:file`,
    })
    if (run.status === "failed") {
      throw new ActionRunFailedError({
        runId: run.id,
        actionId: run.actionId,
        subject: run.subject,
        error: run.error,
        finishedAt: run.finishedAt.toISOString(),
      })
    }

    return { actionRunId: run.id }
  })

export const classifyThread = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread) })
  .then(classify)
  .then(file)

/** v1 pushes with a bug the deploy fixes; its next attempt is a long way off. */
function pushLedger(version: "v1" | "v2") {
  return defineWorkflowStep("push-ledger", { retry: { attempts: 3, backoffMs: 60_000 } })
    .input({ thread: ref(EmailThread) })
    .output({ pushedBy: "string" })
    .run(() => {
      if (version === "v1") throw new Error("The ledger rejected an unknown currency field.")
      return { pushedBy: version }
    })
}

export function syncLedger(version: "v1" | "v2" = "v1"): WorkflowDefinition {
  return defineWorkflow("sync-ledger")
    .input({ thread: ref(EmailThread) })
    .then(pushLedger(version))
}

/** A model call that ignores the step's signal: it answers when the test lets it. */
export const slowModel = {
  answer: Promise.withResolvers<void>(),
  /** What the abandoned attempt's write came to: "written", or the error it got. */
  wrote: Promise.withResolvers<unknown>(),
}

const summarize = defineWorkflowStep("summarize", { retry: { attempts: 1 }, timeoutMs: 300 })
  .input({ thread: ref(EmailThread) })
  .output({ summary: "string" })
  .run(async ({ input, sixb }) => {
    await slowModel.answer.promise

    // What it does once the model answers, long after its deadline.
    try {
      await sixb.workflows.requestById({
        workflowId: "classify-thread",
        runId: `late:${input.thread.primaryId}`,
        input: { thread: input.thread },
      })
      slowModel.wrote.resolve("written")
    } catch (error) {
      slowModel.wrote.resolve(error)
    }
    return { summary: "Asks for the March invoice." }
  })

export const summarizeThread = defineWorkflow("summarize-thread")
  .input({ thread: ref(EmailThread) })
  .then(summarize)

/** How often the reminder step's code ran, across every worker of this process. */
export const reminders = { calls: 0 }

const remind = defineWorkflowStep("remind")
  .input({ thread: ref(EmailThread) })
  .output({ reminded: "string" })
  .run(({ input }) => {
    reminders.calls += 1
    return { reminded: input.thread.primaryId }
  })

export const followUp = defineWorkflow("follow-up")
  .input({ thread: ref(EmailThread), followUpAt: "string" })
  .sleep(({ input }) => ({ until: input.followUpAt }))
  .then(remind)

export interface ProjectOptions {
  readonly connectionString: string
  readonly schemaName: string
  readonly version?: "v1" | "v2"
  /** Shared by the hosts that stand for workers of one deployment, as one queue service. */
  readonly queues?: InMemoryQueues
  readonly max?: number
}

/** One process of the project: its own pool on the shared database. */
export function createProjectHost(options: ProjectOptions) {
  const storage = new PostgresStorage({
    connectionString: options.connectionString,
    schemaName: options.schemaName,
    max: options.max ?? 4,
  })
  const host = new SixbHost({
    id: "mailroom",
    ontology: [EmailThread],
    actions: [fileInvoice],
    workflows: [classifyThread, syncLedger(options.version), summarizeThread, followUp],
    storage,
    queues: options.queues ?? new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    onError() {},
  })

  return { host, storage }
}
