/**
 * One process of `workflow-deploys.e2e.ts`: one release of a project, with a real workflow worker on
 * PostgreSQL and BullMQ. Each release defines `classify-thread` its own way, as a deploy changes
 * it; a run started by one release is resumed by the next, on whatever that one defines.
 *
 * bun process.ts <release> <phase> <runId>
 */
import {
  defineIntervention,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  migrateStorage,
  prop,
  ref,
  SixbHost,
  stringEnum,
  type WorkflowDefinition,
} from "@sixb/core"
import { enqueueWorkflowResume } from "@sixb/core/internal/workflows"
import { createTestSixb } from "@sixb/core/testing"
import { PostgresStorage } from "@sixb/pg"
import { BullMqQueues } from "@sixb/queues-bullmq"
import { WorkflowWorker } from "@sixb/workflow-worker"

type Release = "v1" | "adds-a-kind" | "checks-the-sender-first" | "drops-the-workflow"

const [release, phase, runId] = process.argv.slice(2) as [Release, string, string]

const projectId = "workflow-deploys"

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`[Test] ${name} is not set.`)
  return value
}

const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

function classify(kinds: [string, ...string[]]) {
  return defineWorkflowStep("classify")
    .input({ thread: ref(EmailThread) })
    .output({ kind: stringEnum(kinds) })
    .run(() => ({ kind: "invoice" }))
}

const review = defineIntervention("review-classification")
  .input({ kind: "string" })
  .response({ confirmed: "boolean" })

const record = defineWorkflowStep("record")
  .input({ confirmed: "boolean" })
  .output({ recorded: "boolean" })
  .run(({ input }) => ({ recorded: input.confirmed }))

const archive = defineWorkflowStep("archive")
  .input({ recorded: "boolean" })
  .output({ archived: "boolean" })
  .run(({ input }) => ({ archived: input.recorded }))

const checkSender = defineWorkflowStep("check-sender")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread) })
  .run(({ input }) => ({ thread: input.thread }))

const triage = defineWorkflow("triage")
  .input({})
  .then(record, () => ({ confirmed: true }))

function workflows(): WorkflowDefinition[] {
  const start = () => defineWorkflow("classify-thread").input({ thread: ref(EmailThread) })

  switch (release) {
    case "v1":
      return [
        start()
          .then(classify(["invoice", "quote"]))
          .then(review, ({ steps }) => ({ kind: steps.classify.kind }))
          .then(record),
        triage,
      ]

    // Compatible: a kind added to what `classify` returns, a step added after the review.
    case "adds-a-kind":
      return [
        start()
          .then(classify(["invoice", "quote", "other"]))
          .then(review, ({ steps }) => ({ kind: steps.classify.kind }))
          .then(record)
          .then(archive),
        triage,
      ]

    // Incompatible: a step inserted where the review was.
    case "checks-the-sender-first":
      return [
        start()
          .then(classify(["invoice", "quote"]))
          .then(checkSender, ({ input }) => ({ thread: input.thread }))
          .then(review, ({ steps }) => ({ kind: steps.classify.kind }))
          .then(record),
        triage,
      ]

    case "drops-the-workflow":
      return [triage]
  }
}

const storage = new PostgresStorage({
  connectionString: requireEnv("E2E_POSTGRES_URL"),
  schemaName: "sixb",
  max: 5,
})

const queues = new BullMqQueues({ connection: requireEnv("E2E_REDIS_URL") })

const host = new SixbHost({
  id: projectId,
  ontology: [EmailThread],
  broker: new InMemoryBroker(),
  storage,
  lakeStorage: new InMemoryLakeStorage(),
  blobStorage: new InMemoryBlobStorage(),
  queues,
  workflows: workflows(),
})

await migrateStorage(storage)

const readRun = () => storage.workflowRuns.getById({ projectId, id: runId })

async function readNodes(): Promise<string[]> {
  const { nodes } = await storage.workflowRuns.nodes.list({
    projectId,
    workflowRunId: runId,
    order: "asc",
  })
  return nodes.map((node) => `${node.nodeId}:${node.status}`)
}

async function waitForRun(done: (status: string | undefined) => boolean): Promise<void> {
  while (!done((await readRun())?.status)) await Bun.sleep(25)
}

function report(result: unknown): never {
  console.log(JSON.stringify(result))
  process.exit(0)
}

/** The request a person makes, then this release's worker runs it until it waits for them. */
if (phase === "wait-for-review") {
  const worker = new WorkflowWorker(host)
  await worker.start()

  await createTestSixb(host).workflows.requestById({
    workflowId: "classify-thread",
    runId,
    input: { thread: { objectTypeId: "EmailThread", primaryId: runId } },
  })
  await waitForRun((status) => status === "waiting")
  await worker.stop()

  report({ run: await readRun(), nodes: await readNodes() })
}

/** A request this release takes, while no worker of it is up yet. */
if (phase === "request") {
  await createTestSixb(host).workflows.requestById({
    workflowId: "classify-thread",
    runId,
    input: { thread: { objectTypeId: "EmailThread", primaryId: runId } },
  })

  report({ run: await readRun() })
}

/** The reviewer answers, as the submit route does, and this release's worker resumes the run. */
if (phase === "submit-review") {
  await storage.workflowInterventions.submit({
    projectId,
    id: `${runId}:intervention:1`,
    response: { confirmed: true },
  })
  const due = await storage.workflowRuns.wake({
    projectId,
    id: runId,
    nodeRunId: `${runId}:node:1`,
  })
  await enqueueWorkflowResume(queues.workflows, { projectId, run: due!.run })

  const worker = new WorkflowWorker(host)
  await worker.start()
  await waitForRun((status) => status !== "waiting" && status !== "running")
  await worker.stop()

  const run = await readRun()
  const shape = run?.definitionHash
    ? await storage.workflowRuns.definitions.get({ projectId, hash: run.definitionHash })
    : null

  report({ run, nodes: await readNodes(), shapeNodes: shape?.shape.nodes.length ?? null })
}

/** This release's worker meets the run, and is watched for what it does with the run's job. */
if (phase === "meet-the-run") {
  const decisions: {
    readonly kind: "retry" | "fail"
    readonly at: string
    readonly availableAt?: string
  }[] = []
  const lane = queues.workflows
  const retry = lane.retry.bind(lane)
  const fail = lane.fail.bind(lane)
  lane.retry = async (input) => {
    decisions.push({ kind: "retry", at: new Date().toISOString(), availableAt: input.availableAt })
    return retry(input)
  }
  lane.fail = async (input) => {
    decisions.push({ kind: "fail", at: new Date().toISOString() })
    return fail(input)
  }

  const worker = new WorkflowWorker(host)
  await worker.start()
  while (decisions.length === 0) await Bun.sleep(25)
  await worker.stop()

  report({ decisions, run: await readRun() })
}

/** A worker of a release that defines the run's workflow, up until the run waits or ends. */
if (phase === "take-the-run") {
  const worker = new WorkflowWorker(host)
  await worker.start()
  await waitForRun((status) => status !== "queued" && status !== "running")
  await worker.stop()

  report({ run: await readRun(), nodes: await readNodes() })
}

throw new Error(`[Test] Unknown phase '${phase}'.`)
