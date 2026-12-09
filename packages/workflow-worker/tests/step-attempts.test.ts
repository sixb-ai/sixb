import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import {
  defineConnector,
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
  type WorkflowDefinition,
  WorkflowStepError,
} from "@sixb/core"
import { bindDurablePrimitiveExecution } from "@sixb/core/internal/primitive-execution"
import type { WorkflowNodeRunRecord, WorkflowRunRecord } from "@sixb/core/storage"
import { claimTestRun, createTestSixb, testRunExecution } from "@sixb/core/testing"
import { EventsRuntimeWorkflowRunObserver } from "../src/events"
import { IN_PROCESS_RETRY_MAX_MS } from "../src/nodes/step-node-executor"
import { runWorkflowJob, runWorkflowResumeJob } from "../src/run-workflow-job"
import type { WorkflowRunResult, WorkflowWorkerContext } from "../src/types"

// A mailroom classifies each email thread with a provider that sometimes fails, and follows up
// after a while. Every wait here is a fake timer: nothing sleeps for real.

const NOW = new Date("2026-11-29T09:00:00.000Z")
const projectId = "mailroom"

const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const thread = { objectTypeId: "EmailThread", primaryId: "thread-417" }

/** A provider that answers 503 a given number of times, then classifies. */
class FlakyClassifier {
  readonly calls: { attempt: number; attemptKey: string }[] = []

  constructor(private failures: number) {}

  classify(attempt: number, attemptKey: string): { kind: string } {
    this.calls.push({ attempt, attemptKey })
    if (this.failures > 0) {
      this.failures -= 1
      throw Object.assign(new Error("The classifier answered 503."), { status: 503 })
    }

    return { kind: "invoice" }
  }
}

function classifyStep(
  classifier: FlakyClassifier,
  options?: Parameters<typeof defineWorkflowStep>[1]
) {
  return defineWorkflowStep("classify", options)
    .input({ thread: ref(EmailThread) })
    .output({ kind: "string" })
    .run(({ attempt, attemptKey }) => classifier.classify(attempt, attemptKey))
}

/** A mail provider's client, which records what it sent. */
const sent: string[] = []
const mailer = defineConnector("mailer", {
  type: "smtp",
  connect() {
    return {
      async send(to: string): Promise<{ readonly id: string }> {
        sent.push(to)
        return { id: `message-${sent.length}` }
      },
    }
  },
})

function project(workflow: WorkflowDefinition) {
  const host = new SixbHost({
    id: projectId,
    ontology: [EmailThread],
    connectors: [mailer],
    workflows: [workflow],
    storage: new InMemoryStorage(),
    queues: new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    onError() {},
  })
  const runs = host.storage.workflowRuns
  if (!runs) throw new Error("[Test] The project has no workflow run storage.")

  return { host, runs, workflow }
}

type Project = ReturnType<typeof project>

async function request(target: Project, runId: string): Promise<void> {
  await createTestSixb(target.host).workflows.requestById({
    workflowId: target.workflow.id,
    runId,
    input: { thread },
  })
}

async function runtimeFor(target: Project, run: WorkflowRunRecord): Promise<WorkflowWorkerContext> {
  const execution = await target.host.storage.executions.getById({
    projectId,
    id: run.executionId,
  })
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

/** The resume a due run's job asks for. */
async function resume(target: Project, runId: string): Promise<WorkflowRunResult> {
  const run = await readRun(target, runId)
  if (!run.wait) throw new Error(`[Test] Run '${runId}' does not wait.`)

  return runWorkflowResumeJob({
    runtime: await runtimeFor(target, run),
    job: {
      id: run.id,
      workflowId: run.workflowId,
      nodeRunId: run.wait.nodeRunId,
      execution: testRunExecution(run.id, `resume:${Date.now()}`),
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

/** Lets the run reach its next timer: real turns of the event loop, no time passes. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
}

/** Moves the clock on, firing what is due on the way, and lets the run react. */
async function advance(ms: number): Promise<void> {
  await settle()
  jest.advanceTimersByTime(ms)
  await settle()
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
})

afterEach(() => {
  sent.length = 0
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe("a step that fails", () => {
  test("tries again in the worker after a short backoff, on one node run, under a new attempt key", async () => {
    const classifier = new FlakyClassifier(2)
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(classifyStep(classifier))
    )
    await request(target, "run-1")

    const delivery = deliver(target, "run-1")
    await settle()
    expect(classifier.calls).toHaveLength(1)

    // The first retry waits 1 to 2 s, the second 4 to 8 s: both pass in the worker.
    await advance(999)
    expect(classifier.calls).toHaveLength(1)
    await advance(1_001)
    expect(classifier.calls).toHaveLength(2)
    expect((await readRun(target, "run-1")).status).toBe("running")
    await advance(8_000)

    const result = await delivery
    expect(result.status).toBe("succeeded")
    expect(classifier.calls).toEqual([
      { attempt: 1, attemptKey: "run-1:classify:attempt:1" },
      { attempt: 2, attemptKey: "run-1:classify:attempt:2" },
      { attempt: 3, attemptKey: "run-1:classify:attempt:3" },
    ])

    const [node] = await readNodes(target, "run-1")
    expect(node).toMatchObject({ status: "succeeded", attempt: 3, output: { kind: "invoice" } })
    expect(node?.error).toBeUndefined()
    expect(node?.earlierErrors).toEqual([
      expect.objectContaining({ httpStatus: 503, at: "2026-11-29T09:00:00.000Z" }),
      expect.objectContaining({
        httpStatus: 503,
        at: expect.stringMatching(/^2026-11-29T09:00:0[12]/),
      }),
    ])
  })

  test("fails the run once its attempts are spent, with every error on the node", async () => {
    const classifier = new FlakyClassifier(5)
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(classifyStep(classifier, { retry: { attempts: 2 } }))
    )
    await request(target, "run-1")

    const delivery = deliver(target, "run-1").catch((error) => error)
    await advance(2_000)

    expect(await delivery).toBeInstanceOf(Error)
    expect(classifier.calls).toHaveLength(2)
    expect(await readRun(target, "run-1")).toMatchObject({
      status: "failed",
      error: { code: "workflow.node_failed" },
    })

    const [node] = await readNodes(target, "run-1")
    expect(node).toMatchObject({
      status: "failed",
      attempt: 2,
      error: { code: "workflow.node_failed" },
    })
    expect(node?.earlierErrors).toHaveLength(1)
  })

  test("fails at once when the error says another attempt cannot help", async () => {
    let calls = 0
    const reject = defineWorkflowStep("classify")
      .input({ thread: ref(EmailThread) })
      .output({ kind: "string" })
      .run(() => {
        calls += 1
        throw new WorkflowStepError("The thread has no messages to classify.", { retryable: false })
      })
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(reject)
    )
    await request(target, "run-1")

    const error = await deliver(target, "run-1").catch((thrown) => thrown)

    expect(error).toBeInstanceOf(WorkflowStepError)
    expect(calls).toBe(1)
    expect((await readNodes(target, "run-1"))[0]).toMatchObject({ status: "failed", attempt: 1 })
  })

  test("parks the run for a long backoff, and its resume runs the next attempt on the same node", async () => {
    const classifier = new FlakyClassifier(1)
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(classifyStep(classifier, { retry: { attempts: 3, backoffMs: 60_000 } }))
    )
    await request(target, "run-1")

    const parked = await deliver(target, "run-1")

    expect(parked.status).toBe("waiting")
    const waiting = await readRun(target, "run-1")
    expect(waiting.wait).toMatchObject({ reason: "retry", nodeRunId: "run-1:node:0" })
    const wakeIn = (waiting.wait?.wakeAt?.getTime() ?? 0) - NOW.getTime()
    expect(wakeIn).toBeGreaterThanOrEqual(30_000)
    expect(wakeIn).toBeLessThanOrEqual(60_000)
    expect((await readNodes(target, "run-1"))[0]).toMatchObject({
      status: "waiting",
      attempt: 2,
      error: { code: "workflow.node_failed" },
    })

    const [event] = await target.host.events.read({ types: ["workflow.run.node.waiting"] })
    expect(event?.payload).toMatchObject({
      nodeType: "step",
      reason: "retry",
      wakeAt: waiting.wait?.wakeAt?.toISOString(),
    })

    jest.setSystemTime(waiting.wait?.wakeAt ?? NOW)
    const resumed = await resume(target, "run-1")

    expect(resumed.status).toBe("succeeded")
    expect(classifier.calls.map((call) => call.attemptKey)).toEqual([
      "run-1:classify:attempt:1",
      "run-1:classify:attempt:2",
    ])
    const nodes = await readNodes(target, "run-1")
    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({ status: "succeeded", attempt: 2 })
  })

  // Before the fix the resume called the mapper again, got another time, and the recorder refused
  // the node it recovered: the run failed `internal.unexpected`. Remove `restore` from the step
  // executor to watch it.
  test("runs its next attempt after a park on the input its mapper returned the first time", async () => {
    const received: string[] = []
    const stamp = defineWorkflowStep("stamp", { retry: { attempts: 2, backoffMs: 60_000 } })
      .input({ thread: ref(EmailThread), requestedAt: "string" })
      .output({ kind: "string" })
      .run(({ input, attempt }) => {
        received.push(input.requestedAt)
        if (attempt === 1) throw Object.assign(new Error("503"), { status: 503 })
        return { kind: "invoice" }
      })
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(stamp, ({ input }) => ({
          thread: input.thread,
          requestedAt: new Date().toISOString(),
        }))
    )
    await request(target, "run-1")

    expect((await deliver(target, "run-1")).status).toBe("waiting")
    const waiting = await readRun(target, "run-1")
    jest.setSystemTime(waiting.wait?.wakeAt ?? NOW)
    const resumed = await resume(target, "run-1")

    expect(resumed.status).toBe("succeeded")
    expect(received).toEqual([NOW.toISOString(), NOW.toISOString()])
  })

  // Make the step executor count an attempt when its worker stops (drop the `context.signal`
  // check before `isRetryableStepError`) to watch the recovered attempt become 2.
  test("runs the same attempt again after its worker stops, without counting one", async () => {
    const keys: string[] = []
    const stopped = new AbortController()
    const gate = Promise.withResolvers<void>()
    const step = defineWorkflowStep("classify")
      .input({ thread: ref(EmailThread) })
      .output({ kind: "string" })
      .run(async ({ attemptKey }) => {
        keys.push(attemptKey)
        if (keys.length === 1) {
          await gate.promise
          throw new Error("The worker's connection closed.")
        }
        return { kind: "invoice" }
      })
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(step)
    )
    await request(target, "run-1")

    const first = deliver(target, "run-1", { signal: stopped.signal }).catch((error) => error)
    await settle()
    stopped.abort()
    gate.resolve()
    await first

    expect((await readNodes(target, "run-1"))[0]).toMatchObject({ status: "running", attempt: 1 })

    jest.setSystemTime(new Date(NOW.getTime() + 61_000))
    const recovered = await deliver(target, "run-1", { token: "recovery" })

    expect(recovered.status).toBe("succeeded")
    expect(keys).toEqual(["run-1:classify:attempt:1", "run-1:classify:attempt:1"])
  })

  // Before the fix any error named `AbortError` counted as the worker stopping: the step was not
  // retried, and its run ended `cancelled`. Check `error.name === "AbortError"` again beside
  // `context.signal.aborted` in the step executor's attempt loop to watch it.
  test("retries an AbortError the step throws itself, as when its own fetch timeout fires", async () => {
    let calls = 0
    const fetchQuote = defineWorkflowStep("classify")
      .input({ thread: ref(EmailThread) })
      .output({ kind: "string" })
      .run(() => {
        calls += 1
        if (calls === 1) throw new DOMException("The operation was aborted.", "AbortError")
        return { kind: "invoice" }
      })
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(fetchQuote)
    )
    await request(target, "run-1")

    const delivery = deliver(target, "run-1")
    await advance(2_000)

    expect((await delivery).status).toBe("succeeded")
    expect(calls).toBe(2)
    expect((await readNodes(target, "run-1"))[0]).toMatchObject({ status: "succeeded", attempt: 2 })
  })

  // Check `error.name === "AbortError"` again beside the signal in `throwNodeExecutionError` and in
  // `statusForFailure` to watch the run end `cancelled`, which a run retry cannot take back.
  test("fails its run, not cancels it, when its last attempt throws an AbortError", async () => {
    const fetchQuote = defineWorkflowStep("classify", { retry: { attempts: 1 } })
      .input({ thread: ref(EmailThread) })
      .output({ kind: "string" })
      .run(() => {
        throw new DOMException("The operation was aborted.", "AbortError")
      })
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(fetchQuote)
    )
    await request(target, "run-1")

    await deliver(target, "run-1").catch((error) => error)

    expect(await readRun(target, "run-1")).toMatchObject({
      status: "failed",
      error: { code: "workflow.node_failed" },
    })
  })

  test("leaves a run cancelled while its step ran cancelled, whatever the step throws after", async () => {
    let calls = 0
    const gate = Promise.withResolvers<void>()
    const fetchQuote = defineWorkflowStep("classify")
      .input({ thread: ref(EmailThread) })
      .output({ kind: "string" })
      .run(async () => {
        calls += 1
        await gate.promise
        throw new DOMException("The operation was aborted.", "AbortError")
      })
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(fetchQuote)
    )
    await request(target, "run-1")

    const delivery = deliver(target, "run-1").catch((error) => error)
    await settle()
    await target.runs.cancel({ projectId, id: "run-1" })
    gate.resolve()
    await delivery
    await advance(2_000)

    expect(calls).toBe(1)
    expect((await readRun(target, "run-1")).status).toBe("cancelled")
    expect((await readNodes(target, "run-1"))[0]).toMatchObject({ status: "cancelled", attempt: 1 })
  })

  // Drop the `attempt` segment from the step executor's `attemptKey` to watch the key become the
  // id an action node at index 1 requests its action run under.
  test("gives an attempt a key no record the run derives can have, whatever its node key", async () => {
    const keys: string[] = []
    const keyedAction = defineWorkflowStep("action")
      .input({ thread: ref(EmailThread) })
      .output({ thread: ref(EmailThread) })
      .run(({ input, attemptKey }) => {
        keys.push(attemptKey)
        return { thread: input.thread }
      })
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(keyedAction)
        .then(classifyStep(new FlakyClassifier(0)))
    )
    await request(target, "run-1")

    await deliver(target, "run-1")

    const derived = ["node", "action", "workflow"].flatMap((kind) =>
      [0, 1].map((index) => `run-1:${kind}:${index}`)
    )
    expect(keys).toEqual(["run-1:action:attempt:1"])
    expect(derived).not.toContain(keys[0])
  })

  test("waits in the worker only below the threshold that makes a park worth it", () => {
    expect(IN_PROCESS_RETRY_MAX_MS).toBe(10_000)
  })
})

describe("a step with a timeout", () => {
  // Remove `bindToAttempt` from `runWithinDeadline` to watch the late write land.
  test("is abandoned at its deadline, and its sixb refuses the writes it tries after", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const late = Promise.withResolvers<void>()
    const after = Promise.withResolvers<unknown>()
    let seen: AbortSignal | undefined

    const step = defineWorkflowStep("classify", { retry: { attempts: 1 }, timeoutMs: 1_000 })
      .input({ thread: ref(EmailThread) })
      .output({ kind: "string" })
      .run(async ({ sixb, signal }) => {
        seen = signal
        // A provider call that ignores the signal, then a write once it answers.
        await late.promise
        try {
          await sixb.workflows.requestById({
            workflowId: "classify-thread",
            runId: "late-follow-up",
            input: { thread },
          })
          after.resolve("written")
        } catch (error) {
          after.resolve(error)
        }
        return { kind: "invoice" }
      })
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(step)
    )
    await request(target, "run-1")

    const delivery = deliver(target, "run-1").catch((error) => error)
    await advance(1_000)

    expect(await delivery).toMatchObject({ code: "workflow.step_timeout" })
    expect(seen?.aborted).toBe(true)
    expect(await readRun(target, "run-1")).toMatchObject({
      status: "failed",
      error: { code: "workflow.step_timeout", retryable: true },
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("passed its 1000 ms limit"))

    late.resolve()
    expect(await after.promise).toMatchObject({ code: "workflow.step_timeout" })
    expect(await target.runs.getById({ projectId, id: "late-follow-up" })).toBeNull()
  })

  // Return a promise as it is in `bindToAttempt`'s guard to watch the late email go out; wrap
  // every object (drop the `isCapability` check) to watch the definition lose its identity.
  test("refuses calls after its deadline on a client it got through a promise before it", async () => {
    spyOn(console, "warn").mockImplementation(() => {})
    const late = Promise.withResolvers<void>()
    const after = Promise.withResolvers<unknown>()
    let workflowSeen: unknown
    let dataClones = false

    const notify = defineWorkflowStep("notify", { retry: { attempts: 1 }, timeoutMs: 1_000 })
      .input({ thread: ref(EmailThread) })
      .output({ sent: "string" })
      .run(async ({ input, sixb }) => {
        const mail = await sixb.connector(mailer)
        const first = await mail.send("billing@atelier-morel.fr")
        workflowSeen = sixb.workflows.getById("notify-thread")
        dataClones = structuredClone({ first, thread: input.thread }).first.id === first.id

        await late.promise
        try {
          await mail.send("billing@atelier-morel.fr")
          after.resolve("sent")
        } catch (error) {
          after.resolve(error)
        }
        return { sent: first.id }
      })
    const workflow = defineWorkflow("notify-thread")
      .input({ thread: ref(EmailThread) })
      .then(notify)
    const target = project(workflow)
    await request(target, "run-1")

    const delivery = deliver(target, "run-1").catch((error) => error)
    await advance(1_000)
    expect(await delivery).toMatchObject({ code: "workflow.step_timeout" })

    late.resolve()
    expect(await after.promise).toMatchObject({ code: "workflow.step_timeout" })
    expect(sent).toEqual(["billing@atelier-morel.fr"])
    expect(workflowSeen).toBe(workflow)
    expect(dataClones).toBe(true)
  })

  test("retries an attempt that timed out, which a slow provider often needs", async () => {
    spyOn(console, "warn").mockImplementation(() => {})
    let calls = 0
    const step = defineWorkflowStep("classify", { timeoutMs: 1_000 })
      .input({ thread: ref(EmailThread) })
      .output({ kind: "string" })
      .run(async () => {
        calls += 1
        if (calls === 1) await new Promise(() => {})
        return { kind: "invoice" }
      })
    const target = project(
      defineWorkflow("classify-thread")
        .input({ thread: ref(EmailThread) })
        .then(step)
    )
    await request(target, "run-1")

    const delivery = deliver(target, "run-1")
    await advance(1_000)
    await advance(2_000)

    expect((await delivery).status).toBe("succeeded")
    expect(calls).toBe(2)
    const [node] = await readNodes(target, "run-1")
    expect(node?.earlierErrors?.[0]).toMatchObject({ code: "workflow.step_timeout" })
  })
})

describe(".sleep()", () => {
  const collect = defineWorkflowStep("collect")
    .input({ thread: ref(EmailThread) })
    .output({ thread: ref(EmailThread), followUpAt: "string" })
    .run(({ input }) => ({ thread: input.thread, followUpAt: "2026-11-29T14:00:00.000Z" }))
  const remind = defineWorkflowStep("remind")
    .input({ thread: ref(EmailThread) })
    .output({ reminded: "string" })
    .run(({ input }) => ({ reminded: input.thread.primaryId }))

  test("parks the run until its time, then hands the next node the output before it", async () => {
    const target = project(
      defineWorkflow("follow-up")
        .input({ thread: ref(EmailThread) })
        .then(collect)
        .sleep(5 * 60_000)
        .then(remind)
    )
    await request(target, "run-1")

    expect((await deliver(target, "run-1")).status).toBe("waiting")
    const waiting = await readRun(target, "run-1")
    const wakeAt = new Date(NOW.getTime() + 5 * 60_000)
    expect(waiting.wait).toEqual({ reason: "sleep", nodeRunId: "run-1:node:1", wakeAt })
    expect((await readNodes(target, "run-1"))[1]).toMatchObject({
      nodeType: "sleep",
      status: "waiting",
      input: { until: wakeAt.toISOString() },
    })

    jest.setSystemTime(wakeAt)
    const resumed = await resume(target, "run-1")

    expect(resumed.status).toBe("succeeded")
    expect(resumed.run.output).toEqual({ reminded: "thread-417" })
    expect((await readNodes(target, "run-1")).map((node) => node.status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ])
  })

  // Removal proof: drop `announceResumed` from createForTimedResume, or `parentRunId` from the
  // observer's waiting or resumed event; the wake goes unsaid, or a child's parent goes unnamed.
  test("says when the run waits and when it wakes, a child naming the run that waits on it", async () => {
    const target = project(
      defineWorkflow("follow-up")
        .input({ thread: ref(EmailThread) })
        .sleep(5 * 60_000)
        .then(remind)
    )
    await request(target, "run-1")
    await deliver(target, "run-1")

    const wakeAt = new Date(NOW.getTime() + 5 * 60_000)
    jest.setSystemTime(wakeAt)
    await resume(target, "run-1")

    const events = await target.host.events.read({ topics: ["workflows"] })
    expect(events.map((event) => event.type)).toEqual([
      "workflow.run.queued",
      "workflow.run.started",
      "workflow.run.node.started",
      "workflow.run.node.waiting",
      "workflow.run.waiting",
      "workflow.run.resumed",
      "workflow.run.node.finished",
      "workflow.run.node.started",
      "workflow.run.node.finished",
      "workflow.run.finished",
    ])
    expect(events[5]?.payload).toEqual({
      workflowId: "follow-up",
      runId: "run-1",
      resumedAt: wakeAt.toISOString(),
    })

    // A child's waits and wakes reach its parent's page, as its start and end do.
    const child = { ...(await readRun(target, "run-1")), parentRunId: "run-parent" }
    const observer = new EventsRuntimeWorkflowRunObserver(target.host.events)
    await observer.onRunWaiting(child, { waitingAt: NOW, reason: "sleep" })
    await observer.onRunResumed(child, { resumedAt: wakeAt })

    const childEvents = (await target.host.events.read({ topics: ["workflows"] })).slice(-2)
    expect(childEvents).toMatchObject([
      { type: "workflow.run.waiting", payload: { parentRunId: "run-parent" } },
      { type: "workflow.run.resumed", payload: { parentRunId: "run-parent" } },
    ])
  })

  test("sleeps until the time a mapper reads from the steps, and not at all once it passed", async () => {
    const target = project(
      defineWorkflow("follow-up")
        .input({ thread: ref(EmailThread) })
        .then(collect)
        .sleep(({ steps }) => ({ until: steps.collect.followUpAt }))
        .then(remind)
        .sleep(() => ({ until: new Date(NOW.getTime() - 1) }))
    )
    await request(target, "run-1")

    await deliver(target, "run-1")
    expect((await readRun(target, "run-1")).wait?.wakeAt).toEqual(
      new Date("2026-11-29T14:00:00.000Z")
    )

    jest.setSystemTime(new Date("2026-11-29T14:00:00.000Z"))
    expect((await resume(target, "run-1")).status).toBe("succeeded")
  })

  // Read the node runs back as the run's result instead of settling (the agent resume's way) to
  // watch this throw: the cancelled run's sleep is still waiting.
  test("leaves a run cancelled while it slept as it is when its wake comes", async () => {
    let reminded = 0
    const count = defineWorkflowStep("remind")
      .input({ thread: ref(EmailThread) })
      .output({})
      .run(() => {
        reminded += 1
        return {}
      })
    const target = project(
      defineWorkflow("follow-up")
        .input({ thread: ref(EmailThread) })
        .sleep(60_000)
        .then(count)
    )
    await request(target, "run-1")
    await deliver(target, "run-1")
    const waiting = await readRun(target, "run-1")
    await target.runs.finish({ projectId, id: "run-1", status: "cancelled" })

    jest.setSystemTime(waiting.wait?.wakeAt ?? NOW)
    const result = await runWorkflowResumeJob({
      runtime: await runtimeFor(target, waiting),
      job: {
        id: waiting.id,
        workflowId: waiting.workflowId,
        nodeRunId: "run-1:node:0",
        execution: testRunExecution(waiting.id, "late-wake"),
      },
    })

    expect(result.status).toBe("cancelled")
    expect(reminded).toBe(0)
  })

  // Accept any string `new Date()` parses in `recordedWakeTime` to watch the run sleep until a
  // time read in the worker's own timezone.
  test("fails the run at once, naming the sleep, on a time without an offset or no time at all", async () => {
    for (const until of ["2026-11-29T14:00:00", "tomorrow", new Date(Number.NaN)]) {
      const target = project(
        defineWorkflow("follow-up")
          .input({ thread: ref(EmailThread) })
          .sleep(() => ({ until }))
          .then(remind)
      )
      await request(target, "run-1")

      const error = await deliver(target, "run-1").catch((thrown) => thrown)

      expect(error).toBeInstanceOf(Error)
      expect(await readRun(target, "run-1")).toMatchObject({
        status: "failed",
        error: { code: "workflow.node_failed", details: { nodeId: "sleep" } },
      })
    }
  })

  // Drop the `restore` hook from the sleep executor to watch the recovered sleep fail: its
  // recomputed wake time no longer matches the node's recorded input.
  test("computes its wake time once: a run recovered before it parked keeps it", async () => {
    let computed = 0
    const target = project(
      defineWorkflow("follow-up")
        .input({ thread: ref(EmailThread) })
        .sleep(() => {
          computed += 1
          return { until: new Date(Date.now() + 60 * 60_000) }
        })
        .then(remind)
    )
    await request(target, "run-1")

    // The worker stops between the sleep's start and its park.
    spyOn(console, "error").mockImplementation(() => {})
    const stopped = new AbortController()
    const storage = target.host.storage
    const transaction = storage.transaction
    storage.transaction = (async () => {
      stopped.abort()
      throw new Error("The worker stopped.")
    }) as typeof storage.transaction
    await deliver(target, "run-1", { signal: stopped.signal }).catch((error) => error)
    storage.transaction = transaction

    expect(await readRun(target, "run-1")).toMatchObject({ status: "running" })
    const [started] = await readNodes(target, "run-1")

    jest.setSystemTime(new Date(NOW.getTime() + 10 * 60_000))
    await deliver(target, "run-1", { token: "recovery" })

    expect(computed).toBe(1)
    expect((await readRun(target, "run-1")).wait?.wakeAt?.toISOString()).toBe(
      started?.input.until as string
    )
  })
})
