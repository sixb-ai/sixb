import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import {
  decimal,
  defineAgentStep,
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
  stringEnum,
  type WorkflowDefinition,
} from "@sixb/core"
import { bindDurablePrimitiveExecution } from "@sixb/core/internal/primitive-execution"
import type { LanguageModel } from "@sixb/core/models"
import type { WorkflowNodeRunRecord, WorkflowRunRecord } from "@sixb/core/storage"
import { claimTestRun, createTestSixb, testRunExecution } from "@sixb/core/testing"
import { EventsRuntimeWorkflowRunObserver } from "../src/events"
import { runWorkflowJob, runWorkflowResumeJob } from "../src/run-workflow-job"
import type { WorkflowRunResult, WorkflowWorkerContext } from "../src/types"

// A mailroom routes each email thread by what it is about: a thread already decided ends the run,
// an invoice is recorded, a quote is not. Conditions are evaluated once and recorded on the node;
// a worker that stops, then a deploy that changes the condition, never changes what was recorded.

const NOW = new Date("2026-11-29T09:00:00.000Z")
const projectId = "mailroom"

const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const Kind = stringEnum(["invoice", "quote", "other"])

/** What the mail provider holds for each thread. */
const threads: Record<string, { decided: boolean; kind: "invoice" | "quote" | "other" }> = {
  "thread-417": { decided: false, kind: "invoice" },
  "thread-418": { decided: false, kind: "quote" },
  "thread-419": { decided: true, kind: "other" },
}

/** How often each step's code ran. */
const calls: string[] = []

/** Checked when the project starts, never called: the test ends the agent's step itself. */
const screenModel: LanguageModel = {
  providerId: "test",
  modelId: "test-model",
  definition: { kind: "language", providerId: "test", modelId: "test-model", capabilities: {} },
  async stream() {
    throw new Error("[Test] The agent step's model must not be called.")
  },
}

const loadThread = defineWorkflowStep("load-thread")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), decided: "boolean" })
  .run(({ input }) => {
    calls.push("load-thread")
    return { thread: input.thread, decided: threads[input.thread.primaryId]?.decided ?? false }
  })

const classify = defineWorkflowStep("classify")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), kind: Kind })
  .run(({ input }) => {
    calls.push("classify")
    return { thread: input.thread, kind: threads[input.thread.primaryId]?.kind ?? "other" }
  })

/** Records the invoice; `hold` keeps it from answering, the moment a test stops its worker. */
const recorder = { hold: undefined as Promise<void> | undefined }
const recordInvoice = defineWorkflowStep("record-invoice")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), invoiceId: "string" })
  .run(async ({ input }) => {
    calls.push("record-invoice")
    await recorder.hold
    return { thread: input.thread, invoiceId: `inv-${input.thread.primaryId}` }
  })

const archive = defineWorkflowStep("archive")
  .input({ thread: ref(EmailThread) })
  .output({ archived: "string" })
  .run(({ input }) => {
    calls.push("archive")
    return { archived: input.thread.primaryId }
  })

/** v2, deployed later, records quotes too. */
function routeThread(recorded: "invoice" | "quote" = "invoice"): WorkflowDefinition {
  return defineWorkflow("route-thread")
    .input({ thread: ref(EmailThread) })
    .then(loadThread)
    .endIf(({ steps }) => steps.loadThread.p.decided.eq(true))
    .then(classify)
    .if(({ steps }) => steps.classify.p.kind.eq(recorded))
    .then(recordInvoice)
    .then(archive)
}

function project(workflow: WorkflowDefinition, storage = new InMemoryStorage()) {
  const host = new SixbHost({
    id: projectId,
    ontology: [EmailThread],
    workflows: [workflow],
    storage,
    queues: new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    onError() {},
  })
  const runs = host.storage.workflowRuns
  if (!runs) throw new Error("[Test] The project has no workflow run storage.")

  return { host, runs, workflow, storage }
}

type Project = ReturnType<typeof project>

async function request(target: Project, runId: string, primaryId = runId): Promise<void> {
  await createTestSixb(target.host).workflows.requestById({
    workflowId: target.workflow.id,
    runId,
    input: { thread: { objectTypeId: "EmailThread", primaryId } },
  })
}

async function runtimeFor(target: Project, run: WorkflowRunRecord): Promise<WorkflowWorkerContext> {
  const execution = await target.host.storage.executions.getById({ projectId, id: run.executionId })
  if (!execution) throw new Error(`[Test] Run '${run.id}' has no execution.`)

  const bound = bindDurablePrimitiveExecution(target.host, {
    execution,
    primitive: { kind: "workflow", id: run.workflowId, runId: run.id },
  })

  return {
    projectId,
    events: target.host.events,
    ontology: target.host.definitions.ontology,
    storage: target.host.storage,
    queues: target.host.queues,
    workflowRuns: target.runs,
    logging: target.host.logging,
    sixb: bound.sixb,
  }
}

/** One delivery of the run: it starts it, or picks up what a stopped worker left running. */
async function deliver(
  target: Project,
  runId: string,
  options: { readonly signal?: AbortSignal; readonly token?: string } = {}
): Promise<WorkflowRunResult> {
  const claim = await claimTestRun(target.runs, { projectId, id: runId, token: options.token })
  const run = claim.run

  return runWorkflowJob({
    runtime: await runtimeFor(target, run),
    claim,
    job: { id: run.id, workflowId: run.workflowId, input: run.input, execution: claim.execution },
    signal: options.signal,
    observer: new EventsRuntimeWorkflowRunObserver(target.host.events),
  })
}

/** A resume of the run on `nodeRunId`, as the end of an agent step asks for. */
async function resume(
  target: Project,
  runId: string,
  nodeRunId: string
): Promise<WorkflowRunResult> {
  const run = await readRun(target, runId)

  return runWorkflowResumeJob({
    runtime: await runtimeFor(target, run),
    job: {
      id: run.id,
      workflowId: run.workflowId,
      nodeRunId,
      execution: testRunExecution(run.id, `resume:${crypto.randomUUID()}`),
    },
    observer: new EventsRuntimeWorkflowRunObserver(target.host.events),
  })
}

async function readRun(target: Project, runId: string): Promise<WorkflowRunRecord> {
  const run = await target.runs.getById({ projectId, id: runId })
  if (!run) throw new Error(`[Test] Run '${runId}' is missing.`)
  return run
}

async function readNodes(target: Project, runId: string): Promise<WorkflowNodeRunRecord[]> {
  const { nodes } = await target.runs.nodes.list({ projectId, workflowRunId: runId, order: "asc" })
  return [...nodes]
}

function statuses(nodes: readonly WorkflowNodeRunRecord[]) {
  return nodes.map((node) => `${node.nodeId}:${node.status}`)
}

/** Lets a held step reach its await: real turns of the event loop, no time passes. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
}

/** A worker stopping in the middle of `recordInvoice`, which then leaves the run as it was. */
async function stopDuringRecord(target: Project, runId: string): Promise<void> {
  const held = Promise.withResolvers<void>()
  recorder.hold = held.promise
  const stopped = new AbortController()

  const delivery = deliver(target, runId, { signal: stopped.signal }).catch((error) => error)
  await settle()
  stopped.abort()
  held.resolve()
  await delivery
  recorder.hold = undefined
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
})

afterEach(() => {
  calls.length = 0
  recorder.hold = undefined
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe("a node on a condition", () => {
  test("runs when it holds", async () => {
    const target = project(routeThread())
    await request(target, "thread-417")

    const result = await deliver(target, "thread-417")

    expect(result.status).toBe("succeeded")
    expect(statuses(await readNodes(target, "thread-417"))).toEqual([
      "load-thread:succeeded",
      "end:skipped",
      "classify:succeeded",
      "record-invoice:succeeded",
      "archive:succeeded",
    ])
    expect(result.run.output).toEqual({ archived: "thread-417" })
  })

  test("is skipped when it does not, and the next node gets the output of the last that ran", async () => {
    const target = project(routeThread())
    await request(target, "thread-418")

    const result = await deliver(target, "thread-418")

    expect(result.status).toBe("succeeded")
    const nodes = await readNodes(target, "thread-418")
    expect(statuses(nodes)).toEqual([
      "load-thread:succeeded",
      "end:skipped",
      "classify:succeeded",
      "record-invoice:skipped",
      "archive:succeeded",
    ])
    expect(calls).toEqual(["load-thread", "classify", "archive"])

    const skipped = nodes[3]
    expect(skipped).toMatchObject({ nodeType: "step", input: {}, attempt: 1 })
    expect(skipped?.output).toBeUndefined()
    expect(skipped?.finishedAt).toEqual(skipped?.startedAt)
    expect(nodes[4]?.input).toEqual({
      thread: { objectTypeId: "EmailThread", primaryId: "thread-418" },
    })
    expect(result.steps.recordInvoice).toBeUndefined()

    const events = await target.host.events.read({ types: ["workflow.run.node.skipped"] })
    expect(events.map((event) => event.payload)).toEqual([
      expect.objectContaining({ nodeId: "end", nodeType: "end", nodeIndex: 1, totalNodes: 5 }),
      expect.objectContaining({
        nodeId: "record-invoice",
        nodeType: "step",
        nodeIndex: 3,
        nodeRunId: "thread-418:node:3",
        skippedAt: NOW.toISOString(),
      }),
    ])
  })

  test("skips a sleep without parking the run", async () => {
    const target = project(
      defineWorkflow("route-thread")
        .input({ thread: ref(EmailThread) })
        .then(classify)
        .if(({ steps }) => steps.classify.p.kind.eq("quote"))
        .sleep(60 * 60_000)
        .then(archive)
    )
    await request(target, "thread-417")

    expect((await deliver(target, "thread-417")).status).toBe("succeeded")
    expect(statuses(await readNodes(target, "thread-417"))).toEqual([
      "classify:succeeded",
      "sleep:skipped",
      "archive:succeeded",
    ])
  })

  // Remove the `recorded` check in `WorkflowNodeRunner.runNode` to watch recovery evaluate v2's
  // condition, skip the invoice the first worker had started recording, and record a skip on top.
  test("recovered after a stop mid-node runs it, whatever its condition says by then", async () => {
    const storage = new InMemoryStorage()
    const v1 = project(routeThread("invoice"), storage)
    await request(v1, "thread-417")
    await stopDuringRecord(v1, "thread-417")

    expect(statuses(await readNodes(v1, "thread-417")).at(-1)).toBe("record-invoice:running")

    // A deploy between the stop and the recovery: v2 records quotes, not invoices.
    jest.setSystemTime(new Date(NOW.getTime() + 61_000))
    const v2 = project(routeThread("quote"), storage)
    const recovered = await deliver(v2, "thread-417", { token: "recovery" })

    expect(recovered.status).toBe("succeeded")
    expect(statuses(await readNodes(v2, "thread-417"))).toEqual([
      "load-thread:succeeded",
      "end:skipped",
      "classify:succeeded",
      "record-invoice:succeeded",
      "archive:succeeded",
    ])
    expect(calls.filter((call) => call === "record-invoice")).toHaveLength(2)
  })

  // Make `analyzeRunningWorkflowHistory` count only succeeded nodes to watch recovery find the
  // skip in its way and fail the run.
  test("recovered after a skip keeps it, whatever its condition says by then", async () => {
    const storage = new InMemoryStorage()
    const v1 = project(routeThread("invoice"), storage)
    await request(v1, "thread-418")

    // The worker stops as the node after the skip starts.
    spyOn(console, "error").mockImplementation(() => {})
    const stopped = new AbortController()
    const start = v1.runs.nodes.start.bind(v1.runs.nodes)
    v1.runs.nodes.start = async (input) => {
      if (input.nodeId === "archive") {
        stopped.abort()
        throw new Error("The worker stopped.")
      }
      return start(input)
    }
    await deliver(v1, "thread-418", { signal: stopped.signal }).catch((error) => error)
    v1.runs.nodes.start = start

    expect(statuses(await readNodes(v1, "thread-418")).at(-1)).toBe("record-invoice:skipped")

    jest.setSystemTime(new Date(NOW.getTime() + 61_000))
    const v2 = project(routeThread("quote"), storage)
    const recovered = await deliver(v2, "thread-418", { token: "recovery" })

    expect(recovered.status).toBe("succeeded")
    expect(statuses(await readNodes(v2, "thread-418"))).toEqual([
      "load-thread:succeeded",
      "end:skipped",
      "classify:succeeded",
      "record-invoice:skipped",
      "archive:succeeded",
    ])
    expect(calls).not.toContain("record-invoice")
  })
})

// Remove the `decimal` case of `snapshotSchemaValue` to watch the run record "1250.00" as given,
// which no canonical decimal compares with: the invoice is skipped, and archived as not 1250.
describe("a condition on a decimal", () => {
  async function requestAmount(target: Project, runId: string, amount: string): Promise<void> {
    await createTestSixb(target.host).workflows.requestById({
      workflowId: target.workflow.id,
      runId,
      input: { thread: { objectTypeId: "EmailThread", primaryId: runId }, amount },
    })
  }

  test("compares an amount given with trailing zeros", async () => {
    const target = project(
      defineWorkflow("record-large-invoice")
        .input({ thread: ref(EmailThread), amount: "decimal" })
        .if(({ input }) => input.p.amount.gt(decimal("500")))
        .then(recordInvoice)
    )
    await requestAmount(target, "thread-417", "1250.00")

    expect((await deliver(target, "thread-417")).status).toBe("succeeded")
    expect(statuses(await readNodes(target, "thread-417"))).toEqual(["record-invoice:succeeded"])
    expect((await readRun(target, "thread-417")).input).toMatchObject({ amount: "1250" })
  })

  test("finds it equal to the same amount written without them", async () => {
    const target = project(
      defineWorkflow("record-exact-invoice")
        .input({ thread: ref(EmailThread), amount: "decimal" })
        .if(({ input }) => input.p.amount.eq(decimal("1250")))
        .then(recordInvoice)
        .if(({ input }) => input.p.amount.notEq(decimal("1250")))
        .then(archive)
    )
    await requestAmount(target, "thread-417", "1250.00")

    expect((await deliver(target, "thread-417")).status).toBe("succeeded")
    expect(statuses(await readNodes(target, "thread-417"))).toEqual([
      "record-invoice:succeeded",
      "archive:skipped",
    ])
  })
})

describe(".endIf()", () => {
  test("ends the run when it holds, with the current output, and runs nothing after it", async () => {
    const target = project(routeThread())
    await request(target, "thread-419")

    const result = await deliver(target, "thread-419")

    expect(result.status).toBe("succeeded")
    const nodes = await readNodes(target, "thread-419")
    expect(statuses(nodes)).toEqual(["load-thread:succeeded", "end:succeeded"])
    expect(calls).toEqual(["load-thread"])
    expect(result.steps.end).toBeUndefined()

    const decided = {
      thread: { objectTypeId: "EmailThread", primaryId: "thread-419" },
      decided: true,
    }
    expect(nodes[1]?.output).toEqual(decided)
    expect(result.run.output).toEqual(decided)
  })

  test("ends with the declared output its mapper returns", async () => {
    const target = project(
      defineWorkflow("route-thread")
        .input({ thread: ref(EmailThread) })
        .output({ kind: stringEnum(["invoice", "quote", "other", "decided"]) })
        .then(loadThread)
        .endIf(
          ({ steps }) => steps.loadThread.p.decided.eq(true),
          () => ({ kind: "decided" as const })
        )
        .then(classify)
    )
    await request(target, "thread-419")
    await request(target, "thread-418")

    expect((await deliver(target, "thread-419")).run.output).toEqual({ kind: "decided" })

    // Past the end, the run returns the declared fields of the last output, and drops `thread`.
    expect((await deliver(target, "thread-418")).run.output).toEqual({ kind: "quote" })
  })

  // Make `recoverRunning` resume after the end node instead of at the workflow's end to watch
  // recovery run classify; make `applyCompletedNodeToState` put the end node in `steps` to watch
  // the recovered run's steps differ from the live one's.
  test("recovered after it held, ends the run with what it recorded", async () => {
    const target = project(routeThread())
    await request(target, "thread-419")

    // The worker stops as it ends the run.
    spyOn(console, "error").mockImplementation(() => {})
    const stopped = new AbortController()
    const finish = target.runs.finish.bind(target.runs)
    target.runs.finish = async () => {
      stopped.abort()
      throw new Error("The worker stopped.")
    }
    await deliver(target, "thread-419", { signal: stopped.signal }).catch((error) => error)
    target.runs.finish = finish

    expect(await readRun(target, "thread-419")).toMatchObject({ status: "running" })

    jest.setSystemTime(new Date(NOW.getTime() + 61_000))
    const recovered = await deliver(target, "thread-419", { token: "recovery" })

    expect(recovered.status).toBe("succeeded")
    expect(recovered.run.output).toMatchObject({ decided: true })
    expect(recovered.steps.end).toBeUndefined()
    expect(statuses(await readNodes(target, "thread-419"))).toEqual([
      "load-thread:succeeded",
      "end:succeeded",
    ])
    expect(calls).toEqual(["load-thread"])
  })
})

// Make the session's `runOutput` return the recorded output after an end node, without checking
// it, to watch the run succeed with an output its workflow no longer declares.
test("a run recovered after its end held checks its output against the workflow it ends on", async () => {
  const storage = new InMemoryStorage()
  const v1 = project(routeThread(), storage)
  await request(v1, "thread-419")

  // The worker stops as it ends the run.
  spyOn(console, "error").mockImplementation(() => {})
  const stopped = new AbortController()
  const finish = v1.runs.finish.bind(v1.runs)
  v1.runs.finish = async () => {
    stopped.abort()
    throw new Error("The worker stopped.")
  }
  await deliver(v1, "thread-419", { signal: stopped.signal }).catch((error) => error)
  v1.runs.finish = finish

  // A deploy declares the run's output, which the recorded end does not fit.
  jest.setSystemTime(new Date(NOW.getTime() + 61_000))
  const v2 = project(
    defineWorkflow("route-thread")
      .input({ thread: ref(EmailThread) })
      .output({ decided: "string" })
      .then(loadThread)
      // @ts-expect-error the types see it too: loadThread's `decided` is no string
      .endIf(({ steps }) => steps.loadThread.p.decided.eq(true)),
    storage
  )
  expect(
    await deliver(v2, "thread-419", { token: "recovery" }).catch((error) => error)
  ).toBeInstanceOf(Error)

  expect(await readRun(v2, "thread-419")).toMatchObject({
    status: "failed",
    error: {
      code: "workflow.node_failed",
      message: expect.stringContaining('"decided" does not match its schema'),
      details: { nodeId: "end" },
    },
  })
})

// Make `reconstructWorkflowState` read past a succeeded end node to watch the repeated resume fail
// on the classify node that never ran.
test("an agent step whose output ends the run leaves a repeated resume nothing to do", async () => {
  const screen = defineAgentStep("screen", {
    model: screenModel,
    instructions: "Say whether the thread is spam.",
  })
    .input({ thread: ref(EmailThread) })
    .output({ thread: ref(EmailThread), spam: "boolean" })
    .prompt(({ input }) => `Is thread ${input.thread.primaryId} spam?`)
  const target = project(
    defineWorkflow("route-thread")
      .input({ thread: ref(EmailThread) })
      .then(screen)
      .endIf(({ steps }) => steps.screen.p.spam.eq(true))
      .then(classify)
  )
  await request(target, "thread-417")
  expect((await deliver(target, "thread-417")).status).toBe("waiting")

  // The agent worker's part, which no model runs here: its step ends, and the run is due.
  const thread = { objectTypeId: "EmailThread", primaryId: "thread-417" }
  const nodeRunId = "thread-417:node:0"
  const token = `agent-execution:${nodeRunId}`
  await target.runs.agentNodes.start({
    projectId,
    nodeRunId,
    execution: { token, queueLeaseExpiresAt: new Date(NOW.getTime() + 60_000) },
  })
  await target.runs.agentNodes.finish({
    projectId,
    nodeRunId,
    executionToken: token,
    status: "succeeded",
  })
  await target.runs.nodes.finish({
    projectId,
    id: nodeRunId,
    status: "succeeded",
    output: { thread, spam: true },
  })
  await target.runs.wake({ projectId, id: "thread-417", nodeRunId })

  const resumed = await resume(target, "thread-417", nodeRunId)
  const repeated = await resume(target, "thread-417", nodeRunId)

  expect(resumed.run.output).toEqual({ thread, spam: true })
  expect(repeated.status).toBe("succeeded")
  expect(statuses(await readNodes(target, "thread-417"))).toEqual([
    "screen:succeeded",
    "end:succeeded",
  ])
  expect(calls).toEqual([])
})

// Remove the `withFailureMessage` of `declaredRunOutput`, or the `runOutput` wrapping in the
// session, to watch the run's record lose the field, or the node, its output does not fit with.
describe("an output that does not fit .output()", () => {
  test("fails the run at an .endIf(), naming the end node and the field", async () => {
    const target = project(
      defineWorkflow("route-thread")
        .input({ thread: ref(EmailThread) })
        .output({ kind: Kind })
        .then(loadThread)
        .endIf(
          ({ steps }) => steps.loadThread.p.decided.eq(true),
          () => ({ kind: "decided" }) as never
        )
        .then(classify)
    )
    await request(target, "thread-419")

    expect(await deliver(target, "thread-419").catch((error) => error)).toBeInstanceOf(Error)
    expect(await readRun(target, "thread-419")).toMatchObject({
      status: "failed",
      error: {
        code: "workflow.node_failed",
        message: expect.stringContaining(
          `The run's output does not fit the workflow's .output(): "kind" does not match its schema.`
        ),
        details: { nodeId: "end" },
      },
    })
    expect(statuses(await readNodes(target, "thread-419")).at(-1)).toBe("end:failed")
  })

  test("fails the run at the end of the chain, naming the node it comes from and the field", async () => {
    const target = project(
      defineWorkflow("route-thread")
        .input({ thread: ref(EmailThread) })
        .output({ decided: "string" })
        .then(loadThread)
    )
    await request(target, "thread-417")

    expect(await deliver(target, "thread-417").catch((error) => error)).toBeInstanceOf(Error)
    expect(await readRun(target, "thread-417")).toMatchObject({
      status: "failed",
      error: {
        code: "workflow.node_failed",
        message: expect.stringContaining(
          `The run's output does not fit the workflow's .output(): "decided" does not match its schema.`
        ),
        details: { nodeId: "load-thread" },
      },
    })
    expect(statuses(await readNodes(target, "thread-417"))).toEqual(["load-thread:succeeded"])
  })
})
