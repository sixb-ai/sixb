import { describe, expect, setSystemTime, test } from "bun:test"
import {
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  ref,
  SixbHost,
  type WorkflowDefinition,
} from "../src"
import { claimTestWorkflowRun, createTestSixb } from "../src/testing"
import { workflowShape } from "../src/workflows"
import { WorkflowRunDispatcher } from "../src/workflows/run-dispatch"

const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const classify = defineWorkflowStep("classify")
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .run(() => ({ kind: "other" }))

const threadInput = { thread: ref(EmailThread) }

function classifyThread(join: boolean) {
  return defineWorkflow("classify-thread")
    .input(threadInput)
    .concurrency({ key: ({ input }) => input.thread.primaryId, limit: 1, join })
    .then(classify)
}

function createHost(workflows: readonly WorkflowDefinition[]) {
  return new SixbHost({
    id: "workflow-concurrency",
    ontology: [EmailThread],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    workflows,
  })
}

function thread(primaryId: string) {
  return { thread: { objectTypeId: "EmailThread", primaryId } }
}

describe(".concurrency()", () => {
  test("defaults to one run at a time, without joining", () => {
    const workflow = defineWorkflow("classify-inbox")
      .input(threadInput)
      .concurrency({})
      .then(classify)

    expect(workflow.concurrency).toEqual({ limit: 1, join: false })
    expect(workflowShape(workflow).concurrency).toEqual({ limit: 1, join: false, keyed: false })
  })

  // Give the draft's `.sleep()` a chain without the draft's concurrency, as it had, to watch it go.
  test("is kept whatever node the workflow starts with", () => {
    const draft = defineWorkflow("classify-inbox").input(threadInput).concurrency({ limit: 2 })

    expect(draft.sleep(60_000).concurrency).toEqual({ limit: 2, join: false })
    expect(draft.if(({ input }) => input.p.thread.isPresent()).then(classify).concurrency).toEqual({
      limit: 2,
      join: false,
    })
  })

  test("the shape says whether runs have a key, never how it is computed", () => {
    const keyed = classifyThread(true)
    const otherKey = defineWorkflow("classify-thread")
      .input(threadInput)
      .concurrency({ key: () => "everything", join: true })
      .then(classify)

    expect(workflowShape(keyed).concurrency).toEqual({ limit: 1, join: true, keyed: true })
    expect(workflowShape(otherKey)).toEqual(workflowShape(keyed))
  })

  test("refuses a policy it cannot honour, saying what to write instead", () => {
    const draft = () => defineWorkflow("classify-thread").input(threadInput)

    expect(() => draft().concurrency({ limit: 0 })).toThrow(
      "limit must be an integer of at least 1"
    )
    expect(() => draft().concurrency({ limit: 1.5 })).toThrow("limit must be an integer")
    expect(() => draft().concurrency({ key: "thread" as unknown as () => string })).toThrow(
      "key must be a function of the input"
    )
    expect(() => draft().concurrency({ join: "yes" as unknown as boolean })).toThrow(
      "join must be true or false"
    )
    expect(() => draft().concurrency({ limt: 2 } as never)).toThrow('unknown option "limt"')
    expect(() => draft().concurrency({}).concurrency({})).toThrow("sets .concurrency(...) twice")
  })
})

describe("requesting a run under a concurrency key", () => {
  test("stores the key computed from the run's input", async () => {
    const workflow = classifyThread(false)
    const host = createHost([workflow])

    const { runId } = await createTestSixb(host).workflows.requestById({
      workflowId: workflow.id,
      input: thread("thread-1"),
    })

    const run = await host.storage.workflowRuns?.getById({ projectId: host.id, id: runId })
    expect(run?.concurrencyKey).toBe("thread-1")

    const [queued] = await host.events.read({ types: ["workflow.run.queued"] })
    expect(queued?.payload).toMatchObject({ runId, concurrencyKey: "thread-1" })
  })

  test("a key that throws, or is not a string, fails the request", async () => {
    const throwing = defineWorkflow("throwing")
      .input(threadInput)
      .concurrency({
        key: () => {
          throw new Error("no thread")
        },
      })
      .then(classify)
    const empty = defineWorkflow("empty")
      .input(threadInput)
      .concurrency({ key: () => "" })
      .then(classify)
    const host = createHost([throwing, empty])
    const sixb = createTestSixb(host)

    const threw = await sixb.workflows
      .requestById({ workflowId: "throwing", input: thread("t") })
      .catch((error) => error)
    expect(threw).toBeInstanceOf(Error)
    expect(threw.message).toContain('Workflow "throwing" concurrency key threw: no thread')

    const blank = await sixb.workflows
      .requestById({ workflowId: "empty", input: thread("t") })
      .catch((error) => error)
    expect(blank.message).toContain("must be a non-empty string, got an empty string")

    const { runs } = (await host.storage.workflowRuns?.list({ projectId: host.id })) ?? { runs: [] }
    expect(runs).toHaveLength(0)
  })

  test("without join, three changes of one thread queue three runs", async () => {
    const workflow = classifyThread(false)
    const host = createHost([workflow])
    const sixb = createTestSixb(host)

    const results = []
    for (let change = 0; change < 3; change += 1) {
      results.push(
        await sixb.workflows.requestById({ workflowId: workflow.id, input: thread("thread-1") })
      )
    }

    expect(new Set(results.map((result) => result.runId)).size).toBe(3)
    expect(results.every((result) => result.created)).toBe(true)
  })

  test("with join, a request joins the run of its key that has not started", async () => {
    const workflow = classifyThread(true)
    const host = createHost([workflow])
    const sixb = createTestSixb(host)
    const request = (primaryId: string, runId?: string) =>
      sixb.workflows.requestById({
        workflowId: workflow.id,
        input: thread(primaryId),
        ...(runId === undefined ? {} : { runId }),
      })

    const first = await request("thread-1", "first")
    const second = await request("thread-1", "second")
    const otherThread = await request("thread-2")

    expect(first).toMatchObject({ runId: "first", created: true })
    expect(second).toMatchObject({ runId: "first", created: false })
    expect(otherThread).toMatchObject({ created: true })
    expect(otherThread.runId).not.toBe("first")

    // The joined request created nothing: no run under its own id, and no event.
    await expect(
      host.storage.workflowRuns?.getById({ projectId: host.id, id: "second" })
    ).resolves.toBeNull()
    const queued = await host.events.read({ types: ["workflow.run.queued"] })
    expect(queued.map((event) => event.payload)).toMatchObject([
      { runId: "first" },
      { runId: otherThread.runId },
    ])
  })

  test("with join, a run that has started is not joined", async () => {
    const workflow = classifyThread(true)
    const host = createHost([workflow])
    const sixb = createTestSixb(host)
    const runs = host.storage.workflowRuns
    if (!runs) throw new Error("[Test] Workflow run storage is not configured.")

    await sixb.workflows.requestById({
      workflowId: workflow.id,
      runId: "first",
      input: thread("t"),
    })
    await claimTestWorkflowRun(runs, { projectId: host.id, id: "first" })

    const next = await sixb.workflows.requestById({ workflowId: workflow.id, input: thread("t") })
    expect(next.created).toBe(true)
    expect(next.runId).not.toBe("first")
  })
})

// Reproduce: pass `queuedAt: new Date()` to `queue` in `persistWorkflowRun`; the runs share a
// millisecond, and start in the order of their ids.
test("runs of one key start in the order they were requested, within a millisecond too", async () => {
  const workflow = classifyThread(false)
  const host = createHost([workflow])
  const runs = host.storage.workflowRuns
  if (!runs) throw new Error("[Test] Workflow run storage is not configured.")

  const dispatcher = new WorkflowRunDispatcher(host)
  const requested = ["run-d", "run-b", "run-c", "run-a"]
  const started: string[] = []

  setSystemTime(new Date("2026-06-01T12:00:00.000Z"))
  try {
    for (const runId of requested) {
      await dispatcher.dispatch({
        workflowId: workflow.id,
        runId,
        input: thread("thread-1"),
        scheduleId: "thread-changed",
        source: { type: "event", eventId: runId },
        correlationId: runId,
      })
    }

    for (const _ of requested) {
      const taken = await runs.claimNext({
        projectId: host.id,
        definitionHashes: new Map([[workflow.id, "shape"]]),
        concurrencyLimits: new Map([[workflow.id, 1]]),
      })
      if (!taken) break

      started.push(taken.run.id)
      await runs.finish({
        projectId: host.id,
        id: taken.run.id,
        executionToken: taken.run.execution?.token,
        status: "succeeded",
        output: {},
      })
    }
  } finally {
    setSystemTime()
  }

  expect(started).toEqual(requested)
})

// Reproduce: return null from `findJoin` in run-dispatch.ts. Every replay of a joined trigger, and
// every retry of a joined request, then starts a run of its own once the joined one has ended.
describe("a request that joined, delivered again", () => {
  async function finish(host: SixbHost, runId: string) {
    const runs = host.storage.workflowRuns
    if (!runs) throw new Error("[Test] Workflow run storage is not configured.")

    const { execution } = await claimTestWorkflowRun(runs, { projectId: host.id, id: runId })
    await runs.finish({
      projectId: host.id,
      id: runId,
      executionToken: execution.token,
      status: "succeeded",
      output: {},
    })
  }

  async function runIds(host: SixbHost): Promise<readonly string[]> {
    const listed = await host.storage.workflowRuns?.list({ projectId: host.id, order: "asc" })
    return (listed?.runs ?? []).map((run) => run.id)
  }

  test("an event schedule replayed after the joined run ended starts nothing new", async () => {
    const workflow = classifyThread(true)
    const host = createHost([workflow])
    const dispatcher = new WorkflowRunDispatcher(host)
    const deliver = (eventId: string) =>
      dispatcher.dispatch({
        workflowId: workflow.id,
        runId: `thread-changed:${eventId}`,
        input: thread("thread-1"),
        scheduleId: "thread-changed",
        source: { type: "event", eventId },
        correlationId: eventId,
      })

    const first = await deliver("event-1")
    const second = await deliver("event-2")
    expect(second).toMatchObject({ runId: first.runId, created: false })

    await finish(host, first.runId)

    // The orchestrator restarts and reads its retained events again, from the earliest.
    const replayedFirst = await deliver("event-1")
    const replayedSecond = await deliver("event-2")

    expect(replayedFirst).toMatchObject({ runId: first.runId, created: false })
    expect(replayedSecond).toMatchObject({ runId: first.runId, created: false })
    expect(await runIds(host)).toEqual([first.runId])

    const join = await host.storage.workflowRuns?.joins.get({
      projectId: host.id,
      runId: "thread-changed:event-2",
    })
    expect(join).toMatchObject({
      workflowId: workflow.id,
      joinedRunId: first.runId,
      source: { type: "event", eventId: "event-2" },
      correlationId: "event-2",
    })
  })

  test("a request retried with its run id gets the run it joined, and a new input is refused", async () => {
    const workflow = classifyThread(true)
    const host = createHost([workflow])
    const sixb = createTestSixb(host)
    const request = (runId: string, primaryId = "thread-1") =>
      sixb.workflows.requestById({ workflowId: workflow.id, runId, input: thread(primaryId) })

    await request("first")
    await request("retried")
    await finish(host, "first")

    await expect(request("retried")).resolves.toMatchObject({ runId: "first", created: false })
    expect(await runIds(host)).toEqual(["first"])

    const changed = await request("retried", "thread-2").catch((error) => error)
    expect(changed.message).toContain("already exists with a different request payload")
  })

  test("a trigger replayed under another event's provenance is refused", async () => {
    const workflow = classifyThread(true)
    const host = createHost([workflow])
    const dispatcher = new WorkflowRunDispatcher(host)
    const deliver = (eventId: string, runId: string) =>
      dispatcher.dispatch({
        workflowId: workflow.id,
        runId,
        input: thread("thread-1"),
        scheduleId: "thread-changed",
        source: { type: "event", eventId },
        correlationId: eventId,
      })

    await deliver("event-1", "run-1")
    await deliver("event-2", "run-2")

    const mismatch = await deliver("event-3", "run-2").catch((error) => error)
    expect(mismatch.message).toContain("different automatic provenance")
  })
})
