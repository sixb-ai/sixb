/**
 * One process of `workflow-deploys.e2e.ts`: one release of a project, with a real workflow worker on
 * PostgreSQL and BullMQ. Each release defines `classify-thread` its own way, as a deploy changes
 * it; a run started by one release is resumed by the next, on whatever that one defines.
 *
 * bun process.ts <release> <phase> <runId>
 */
import {
  defineAgentStep,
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
import type { LanguageModel } from "@sixb/core/models"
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

/** Checked when a worker starts, never called: the `finish-agent-step` phase ends the step. */
const confirmModel: LanguageModel = {
  providerId: "test",
  modelId: "test-model",
  definition: { kind: "language", providerId: "test", modelId: "test-model", capabilities: {} },
  async stream() {
    throw new Error("[Test] The agent step's model must not be called.")
  },
}

const confirm = defineAgentStep("confirm-classification", {
  model: confirmModel,
  instructions: "Confirm the classification.",
})
  .input({ kind: "string" })
  .output({ confirmed: "boolean" })
  .prompt(({ input }) => `Confirm that the thread is of kind '${input.kind}'.`)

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
          .then(confirm, ({ steps }) => ({ kind: steps.classify.kind }))
          .then(record),
        triage,
      ]

    // Compatible: a kind added to what `classify` returns, a step added after the agent step.
    case "adds-a-kind":
      return [
        start()
          .then(classify(["invoice", "quote", "other"]))
          .then(confirm, ({ steps }) => ({ kind: steps.classify.kind }))
          .then(record)
          .then(archive),
        triage,
      ]

    // Incompatible: a step inserted where the agent step was.
    case "checks-the-sender-first":
      return [
        start()
          .then(classify(["invoice", "quote"]))
          .then(checkSender, ({ input }) => ({ thread: input.thread }))
          .then(confirm, ({ steps }) => ({ kind: steps.classify.kind }))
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

/** A request, then this release's worker runs it until it waits on its agent step. */
if (phase === "wait-for-agent-step") {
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

/** The agent step ends, as the agent worker ends it, and this release's worker resumes the run. */
if (phase === "finish-agent-step") {
  const nodeRunId = `${runId}:node:1`
  // The agent worker's claim, which gives the node its token.
  const token = (await storage.workflowRuns.agentNodes.claimNext({ projectId }))?.run.execution
    ?.token
  if (!token) throw new Error("[Test] Expected the agent node to be claimed.")

  const due = await storage.transaction(async (tx) => {
    const runs = tx.workflowRuns
    if (!runs) throw new Error("[Test] The transaction has no workflow run storage.")

    await runs.agentNodes.finish({
      projectId,
      nodeRunId,
      executionToken: token,
      status: "succeeded",
    })
    await runs.nodes.finish({
      projectId,
      id: nodeRunId,
      status: "succeeded",
      output: { confirmed: true },
    })

    return runs.wake({ projectId, id: runId, nodeRunId })
  })
  if (!due) throw new Error(`[Test] Run '${runId}' was not waiting on its agent step.`)

  await enqueueWorkflowResume(queues.workflows, { projectId, run: due.run })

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
