import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineObjectType,
  definePipeline,
  definePipelineStep,
  defineSchedule,
  defineSync,
  defineWorkflow,
  defineWorkflowStep,
  events,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  type SixbErrorContext,
  SixbHost,
} from "@sixb/core"
import { attachSixbErrorReporter, flushSixbErrors } from "@sixb/core/internal/error-reporting"
import {
  DomainEventService,
  type EventDraft,
  ORCHESTRATOR_READER,
  type StoredDomainEvent,
} from "@sixb/core/internal/events"
import { PipelineRunDispatcher } from "@sixb/core/internal/pipelines"
import type { ProjectionDispatchDescriptor } from "@sixb/core/internal/projections"
import { SyncRunDispatcher } from "@sixb/core/internal/syncs"
import { WorkflowRunDispatcher } from "@sixb/core/internal/workflows"
import type { DatasetVersion } from "@sixb/core/lake-storage"
import type { OntologyMaterializationEvent } from "@sixb/core/storage"
import { logOntologyEvents, startTestRun } from "@sixb/core/testing"
import {
  LakeChangeFeed,
  type LakeChangeFeedInput,
} from "../../core/src/maintenance/passes/lake-change-feed"
import { projectionsPass } from "../../core/src/maintenance/passes/projections-pass"
import { compileRoutes, lanesOf } from "../src/compile-routes"
import { createMaintenancePasses } from "../src/maintenance-passes"
import type {
  OrchestratorRoutes,
  PipelineDispatcherPort,
  ProjectionDispatcherPort,
  ProjectionDispatchInput,
  SyncDispatcherPort,
  WorkflowDispatcherPort,
  WorkflowDispatchInput,
} from "../src/types"
import { OrchestratorWorker } from "../src/worker"

// A fake-timer test that times out never reaches its own cleanup; keep it from leaking.
afterEach(() => {
  jest.useRealTimers()
})

const PROJECT_ID = "test-project"

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true }), prop("amount", "double")],
})

const highValueInvoice = defineSchedule("invoice.high-value")
  .on(events.object(Invoice).updated())
  .where((event) => event.object.p.amount.gt(500))

const captureInvoice = defineWorkflowStep("capture-invoice")
  .input({ invoiceId: "string" })
  .output({})
  .run(() => ({}))

const highValueInvoiceWorkflow = defineWorkflow("notify-high-value-invoice")
  .input({ invoiceId: "string" })
  .when(highValueInvoice, ({ event }) => ({ invoiceId: event.object.primaryId }))
  .then(captureInvoice)

const emptyStep = defineWorkflowStep("empty-step")
  .input({})
  .output({})
  .run(() => ({}))

const connector = defineConnector("source", {
  type: "test",
  connect() {
    return {}
  },
})
const rawInvoices = defineDataset("raw.invoices", { schema: [col("id", "string")] })
const cleanInvoices = defineDataset("clean.invoices", { schema: [col("id", "string")] })

/** A project's events, with the ontology facts only a commit logs. */
class TestEvents extends DomainEventService {
  constructor(
    private readonly project: string,
    readonly storage: InMemoryStorage
  ) {
    super({ projectId: project, storage })
  }

  publish(events: readonly OntologyMaterializationEvent[]): Promise<readonly StoredDomainEvent[]> {
    return logOntologyEvents(this.storage, events)
  }

  /** Leaves the place of these lanes here: the next orchestrator that has them reads what follows. */
  async keepPlace(routes: OrchestratorRoutes): Promise<void> {
    await this.storage.events.readers.open({
      projectId: this.project,
      reader: ORCHESTRATOR_READER,
      lanes: lanesOf(routes).map(({ target }) => target),
    })
  }

  /** Forgets every event but the last two: the events of these tests are all about one size. */
  async keepTwo(): Promise<void> {
    const [event] = await this.read({ limit: 1 })
    const bytes = JSON.stringify(event).length
    await this.storage.events.trim({
      projectId: this.project,
      maxAgeMs: 86_400_000,
      maxBytes: bytes,
      maxUnreadBytes: bytes,
    })
  }
}

function createEvents(projectId = PROJECT_ID, storage = new InMemoryStorage()): TestEvents {
  return new TestEvents(projectId, storage)
}

function makeScheduleTriggeredEvent(
  scheduleId: string,
  occurrenceAt = "2026-04-18T02:00:00.000Z"
): EventDraft {
  return {
    type: "schedule.triggered",
    payload: {
      scheduleId,
      occurrenceAt,
      triggeredAt: occurrenceAt,
      occurrenceKey: `${scheduleId}:${occurrenceAt}`,
    },
  }
}

function makeInvoiceUpdatedEvent(
  amountBefore: number,
  amountAfter: number,
  projectId = PROJECT_ID
): OntologyMaterializationEvent {
  return {
    id: `invoice-updated-${projectId}-${amountBefore}-${amountAfter}`,
    schemaVersion: 1,
    projectId,
    occurredAt: "2026-04-18T02:00:00.000Z",
    correlationId: `correlation-${amountBefore}-${amountAfter}`,
    commitId: `commit-${amountBefore}-${amountAfter}`,
    type: "object.updated",
    topic: "objects",
    partitionKey: "Invoice:inv-1",
    payload: {
      objectTypeId: "Invoice",
      primaryId: "inv-1",
      changes: { amount: "updated" },
      values: { amount: amountAfter },
      previous: { amount: amountBefore },
    },
  }
}

function makeDatasetVersionCommittedEvent(
  versionId = "v-1",
  changed = { rowsChanged: true, lineageChanged: true }
): EventDraft {
  return {
    type: "dataset.version.committed",
    payload: {
      datasetId: rawInvoices.id,
      versionId,
      createdAt: "2026-04-18T02:00:00.000Z",
      producer: { kind: "sync", id: "source-sync", runId: "run-1" },
      ...changed,
    },
  }
}

function eventWorkflowRoutes(): OrchestratorRoutes {
  return compileRoutes({
    schedules: [highValueInvoice],
    syncs: [],
    pipelines: [],
    workflows: [highValueInvoiceWorkflow],
  })
}

/**
 * Polls between event-loop turns rather than on a timer, so it also works while timers are faked.
 * The clock is frozen then, and the test's own timeout bounds the wait instead.
 */
async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await fn()) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error("Timed out waiting for condition.")
}

/**
 * Fires the pending retry at its delay, and shows it was not due sooner. Asserted here, not left to
 * the next `waitFor`: fake timers stop `Date.now()`, so that one never times out.
 */
async function retriesAfter(delayMs: number, attempts: () => number): Promise<void> {
  // The failure has to reach its backoff first.
  await waitForTurns(10)
  const before = attempts()

  jest.advanceTimersByTime(delayMs - 1)
  await waitForTurns(10)
  expect(attempts()).toBe(before)

  jest.advanceTimersByTime(1)
  await waitFor(() => attempts() > before)
}

/** Lets queued work run for a few event-loop turns, to show that something did not happen. */
async function waitForTurns(turns: number): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const originalError = console.error
  console.error = () => {}
  try {
    return await run()
  } finally {
    console.error = originalError
  }
}

function thrownBy(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("Expected function to throw.")
}

const signal = new AbortController().signal

const workers: OrchestratorWorker[] = []

/**
 * The runs a test's sync or pipeline dispatcher queued. Their workers claim runs from storage, so
 * the orchestrator's part ends at the dispatch port, and this stands in for the run table.
 */
class DispatchedRuns {
  private readonly queued = new Set<string>()
  private readonly untaken: string[] = []

  /** Queues a run once, however often its trigger is dispatched. */
  async queue(runId: string): Promise<void> {
    if (this.queued.has(runId)) return
    this.queued.add(runId)
    this.untaken.push(runId)
  }

  /** The runs queued since the last call, oldest first. */
  take(): string[] {
    return this.untaken.splice(0)
  }
}

/** A sync that a daily cron schedule starts. */
function dailySync() {
  const daily = defineSchedule("daily-sync").cron("0 2 * * *")
  const sync = defineSync("sync-daily")
    .when(daily)
    .from(connector)
    .read(() => [])
    .intoDataset(rawInvoices)

  return { daily, routes: compileRoutes({ schedules: [daily], syncs: [sync], pipelines: [] }) }
}

/** Logs an occurrence of `scheduleId`, and returns the syncs dispatched up to it. */
async function dispatchedFor(
  eventRuntime: TestEvents,
  dispatched: TestRuns,
  scheduleId: string
): Promise<readonly string[]> {
  const [last] = await eventRuntime.append({
    events: [makeScheduleTriggeredEvent(scheduleId, "2026-04-30T02:00:00.000Z")],
  })
  const runIds: string[] = []
  await waitFor(() => {
    runIds.push(...dispatched.syncRuns.take())
    return runIds.some((id) => id.includes(last!.id))
  })
  return runIds
}

/** What each test's dispatchers queued, by kind of run. */
class TestRuns {
  readonly syncRuns = new DispatchedRuns()
  readonly pipelineRuns = new DispatchedRuns()
  readonly workflowRuns = new DispatchedRuns()
}

// Reproduce: hand `dispatch.all` over without awaiting it in `handlePage`, and both batches enter at
// once. Skip the retry in JobDispatch, and the run that failed is never queued.
test("catches up a batch at a time, and retries a failed dispatch beside them", async () => {
  const storage = new InMemoryStorage()
  const dispatched = new TestRuns()
  const eventRuntime = createEvents(PROJECT_ID, storage)
  const host = new SixbHost({
    id: PROJECT_ID,
    ontology: [Invoice],
    workflows: [highValueInvoiceWorkflow],
    schedules: [highValueInvoice],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  await eventRuntime.keepPlace(eventWorkflowRoutes())
  const publishThree = (from: number) =>
    eventRuntime.publish([0, 1, 2].map((more) => makeInvoiceUpdatedEvent(0, from + more)))
  await publishThree(700)
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  // Each new run is admitted in one transaction: the first one fails, once the test lets it.
  const transaction = host.storage.transaction.bind(host.storage)
  let attempts = 0
  let acknowledged = 0
  host.storage.transaction = (async (run, options) => {
    if (++attempts === 1) {
      await blocked
      throw new Error("temporary storage failure")
    }
    const result = await transaction(run, options)
    acknowledged += 1
    return result
  }) as typeof host.storage.transaction
  const readAs = eventRuntime.readAs.bind(eventRuntime)
  let deliveries = 0
  eventRuntime.readAs = (input) =>
    readAs({
      ...input,
      lanes: input.lanes.map((lane) => ({
        ...lane,
        handle: (batch) => {
          deliveries += 1
          return lane.handle(batch)
        },
      })),
    })
  jest.useFakeTimers()
  try {
    await quietly(async () => {
      await startWorker(
        eventRuntime,
        dispatched,
        eventWorkflowRoutes(),
        PROJECT_ID,
        undefined,
        new WorkflowRunDispatcher(host)
      )
      await waitFor(() => attempts > 0)
      await publishThree(800)
      await waitForTurns(20)
      expect(deliveries).toBe(1)
      release()
      // The failed run left the line: every other event is queued while it waits out its 250ms.
      await waitFor(() => acknowledged === 5)
      expect(deliveries).toBe(2)
      await retriesAfter(250, () => attempts)
      await waitFor(() => acknowledged === 6)
    })
    expect(attempts).toBe(7)
    expect(deliveries).toBe(2)
    const queued = await host.storage.workflowRuns!.list({
      projectId: PROJECT_ID,
      statuses: ["queued"],
    })
    expect(queued.total).toBe(6)
  } finally {
    release()
    jest.useRealTimers()
  }
})

// Removal proof: drop `onTrimmed` from the orchestrator's lanes; the busy schedule misses the
// events retention discarded under it and nothing is reported.
test("reports events an event schedule missed while retention discarded them", async () => {
  const eventRuntime = createEvents()
  const dispatched = new TestRuns()
  const reporter = {}
  const reported: SixbErrorContext[] = []
  attachSixbErrorReporter(reporter, (_error, context) => void reported.push(context), null)
  let release!: () => void
  const busy = new Promise<void>((resolve) => {
    release = resolve
  })
  const queue = dispatched.workflowRuns.queue.bind(dispatched.workflowRuns)
  let enqueued = 0
  dispatched.workflowRuns.queue = async (runId) => {
    enqueued += 1
    await busy
    return queue(runId)
  }

  try {
    await startWorker(
      eventRuntime,
      dispatched,
      eventWorkflowRoutes(),
      PROJECT_ID,
      undefined,
      createTestWorkflowRunDispatcher(dispatched),
      reporter
    )
    await eventRuntime.publish([makeInvoiceUpdatedEvent(400, 700)])
    await waitFor(() => enqueued === 1)
    for (const amount of [1, 2, 3, 4]) {
      await eventRuntime.publish([makeInvoiceUpdatedEvent(amount, amount + 1)])
    }
    await eventRuntime.keepTwo()
    release()
    await waitFor(() => reported.length > 0)
    await flushSixbErrors(reporter)

    expect(reported).toEqual([
      expect.objectContaining({
        type: "orchestrator.events.missed",
        projectId: PROJECT_ID,
        target: `workflow:${highValueInvoiceWorkflow.id}`,
      }),
    ])
  } finally {
    release()
  }
})

// Removal proof: report on every call of `MissedEvents.upTo`, and the gap the schedule stays
// in across two batches is reported twice. Never end a gap on a clean batch, and the second gap is
// not reported.
test("reports a gap the schedule stays behind in once, and the next gap again", async () => {
  const eventRuntime = createEvents()
  const dispatched = new TestRuns()
  const reporter = {}
  const reported: SixbErrorContext[] = []
  attachSixbErrorReporter(reporter, (_error, context) => void reported.push(context), null)

  // Every queued run waits for the gate, so the schedule stays on one batch while events arrive.
  // An invoice's runs are queued one at a time: each release lets exactly one more through.
  let release = () => {}
  let gate = Promise.resolve()
  let enqueued = 0
  const queue = dispatched.workflowRuns.queue.bind(dispatched.workflowRuns)
  dispatched.workflowRuns.queue = async (runId) => {
    enqueued += 1
    await gate
    return queue(runId)
  }
  const close = () => {
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
  }
  const letOneThrough = () => {
    const opened = release
    close()
    opened()
  }
  // Each event crosses the schedule's threshold, so each one queues a run.
  const publish = async (...events: number[]) => {
    for (const n of events) {
      await eventRuntime.publish([makeInvoiceUpdatedEvent(400 + n, 700 + n)])
    }
    await eventRuntime.keepTwo()
  }

  await startWorker(
    eventRuntime,
    dispatched,
    eventWorkflowRoutes(),
    PROJECT_ID,
    undefined,
    createTestWorkflowRunDispatcher(dispatched),
    reporter
  )
  try {
    close()
    await publish(0)
    await waitFor(() => enqueued === 1)

    // Retention keeps the last two events. Behind before two batches in a row: one gap.
    await publish(1, 2, 3, 4)
    letOneThrough()
    await waitFor(() => enqueued === 2)
    await publish(5, 6, 7, 8)
    letOneThrough()
    await waitFor(() => enqueued === 3)
    letOneThrough()
    await waitFor(() => enqueued === 4)
    expect(reported).toHaveLength(1)

    // A batch with nothing missed before it ends the gap.
    letOneThrough()
    await waitFor(() => enqueued === 5)
    letOneThrough()
    await publish(9)
    await waitFor(() => enqueued === 6)
    expect(reported).toHaveLength(1)

    // Behind again: a second gap.
    await publish(10, 11, 12, 13)
    letOneThrough()
    await waitFor(() => enqueued === 7)
    await flushSixbErrors(reporter)

    expect(reported.map((context) => context.type)).toEqual([
      "orchestrator.events.missed",
      "orchestrator.events.missed",
    ])
  } finally {
    gate = Promise.resolve()
    release()
  }
})

afterEach(async () => {
  for (const worker of workers) await worker.stop().catch(() => {})
  workers.length = 0
})

async function startWorker(
  eventRuntime: DomainEventService,
  dispatched: TestRuns,
  routes: OrchestratorRoutes,
  projectId = PROJECT_ID,
  projectionDispatcher?: ProjectionDispatcherPort,
  workflowDispatcher = createTestWorkflowRunDispatcher(dispatched),
  reporter: object = {},
  syncDispatcher = createTestSyncRunDispatcher(dispatched)
): Promise<OrchestratorWorker> {
  const worker = new OrchestratorWorker({
    projectId,
    events: eventRuntime,
    routes,
    dispatchers: {
      syncs: syncDispatcher,
      pipelines: createTestPipelineRunDispatcher(dispatched),
      workflows: workflowDispatcher,
      ...(projectionDispatcher === undefined ? {} : { projections: projectionDispatcher }),
    },
    reporter,
  })
  workers.push(worker)
  await worker.start()
  return worker
}

function createTestSyncRunDispatcher(
  dispatched: TestRuns,
  dispatches?: Parameters<SyncDispatcherPort["dispatch"]>[0][]
): SyncDispatcherPort {
  return {
    async dispatch(input) {
      dispatches?.push(input)
      await dispatched.syncRuns.queue(input.runId)
      return [
        {
          syncId: input.syncId,
          runId: input.runId,
          queuedAt: new Date().toISOString(),
          created: true,
        },
      ]
    },
  }
}

function createTestPipelineRunDispatcher(dispatched: TestRuns): PipelineDispatcherPort {
  return {
    async dispatch(input) {
      await dispatched.pipelineRuns.queue(input.runId)
      return {
        pipelineId: input.pipelineId,
        runId: input.runId,
        queuedAt: new Date().toISOString(),
        created: true,
      }
    },
  }
}

function createTestWorkflowRunDispatcher(
  dispatched: TestRuns,
  calls?: WorkflowDispatchInput[]
): WorkflowDispatcherPort {
  return {
    async dispatch(input) {
      calls?.push(structuredClone(input))
      await dispatched.workflowRuns.queue(input.runId)
      return {
        workflowId: input.workflowId,
        runId: input.runId,
        queuedAt: new Date().toISOString(),
        created: true,
      }
    },
  }
}

function createTestProjectionDispatcher(
  calls: ProjectionDispatchInput[],
  dispatch?: (input: ProjectionDispatchInput) => Promise<void>
): ProjectionDispatcherPort {
  return {
    async dispatch(input) {
      await dispatch?.(input)
      calls.push(structuredClone(input))
      return {
        projectionId: input.projectionId,
        runId: `projection:${input.projectionId}:${input.datasetVersion.versionId}`,
        queuedAt: input.datasetVersion.createdAt,
        created: true,
      }
    },
  }
}

function testFeed(lakeStorage: LakeChangeFeedInput["lakeStorage"]): LakeChangeFeed {
  return new LakeChangeFeed({ lakeStorage, projectId: PROJECT_ID, freshForMs: 0 })
}

async function noLakeChanges() {
  return { cursor: "0", versions: [] }
}

function invoiceProjectionDescriptor(
  overrides: Partial<ProjectionDispatchDescriptor> = {}
): ProjectionDispatchDescriptor {
  return {
    projectionId: "invoice-projection",
    projectionKind: "object",
    protocol: "replacement",
    datasetId: rawInvoices.id,
    ontologyRevision: "ontology-1",
    projectionRevision: "projection-1",
    ownershipHash: "ownership-1",
    ...overrides,
  } as ProjectionDispatchDescriptor
}

async function commitInvoiceDatasetVersion(lakeStorage: InMemoryLakeStorage) {
  await lakeStorage.createDataset(rawInvoices)
  const write = await lakeStorage.beginWrite({
    dataset: rawInvoices,
    mode: "snapshot",
    producer: { kind: "sync", id: "source-sync", runId: "run-1" },
  })
  await write.writeRows([{ id: "invoice-1" }])
  return write.commit()
}

describe("OrchestratorWorker", () => {
  test("cron schedule queues deterministic sync and workflow runs with provenance", async () => {
    const daily = defineSchedule("daily").cron("0 2 * * *")
    const sync = defineSync("sync-invoices")
      .when(daily)
      .from(connector)
      .read(() => [])
      .intoDataset(rawInvoices)
    const workflow = defineWorkflow("daily-workflow").input({}).when(daily).then(emptyStep)
    const routes = compileRoutes({
      schedules: [daily],
      syncs: [sync],
      pipelines: [],
      workflows: [workflow],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const dispatches: WorkflowDispatchInput[] = []
    await startWorker(
      eventRuntime,
      dispatched,
      routes,
      PROJECT_ID,
      undefined,
      createTestWorkflowRunDispatcher(dispatched, dispatches)
    )

    const [sourceEvent] = await eventRuntime.append({
      events: [makeScheduleTriggeredEvent(daily.id)],
    })

    await waitFor(() => dispatches.length === 1)
    const [syncRunId] = dispatched.syncRuns.take()
    const [workflowRunId] = dispatched.workflowRuns.take()

    expect(syncRunId).toBe(`sync:${sync.id}:schedule:${daily.id}:event:${sourceEvent!.id}`)
    expect(workflowRunId).toBe(
      `workflow:${workflow.id}:schedule:${daily.id}:event:${sourceEvent!.id}`
    )
    expect(dispatches).toEqual([
      expect.objectContaining({
        workflowId: workflow.id,
        input: {},
        scheduleId: daily.id,
        source: { type: "schedule", eventId: sourceEvent!.id },
        correlationId: sourceEvent!.correlationId ?? sourceEvent!.id,
      }),
    ])
  })

  // Events reach a subscription in publication order, so once the edge is dispatched, the earlier
  // events have been judged too.
  test("event schedules fire only on their own project's false-to-true transitions", async () => {
    const storage = new InMemoryStorage()
    const eventRuntime = createEvents(PROJECT_ID, storage)
    const otherEvents = createEvents("other-project", storage)
    const dispatched = new TestRuns()
    const dispatches: WorkflowDispatchInput[] = []
    await startWorker(
      eventRuntime,
      dispatched,
      eventWorkflowRoutes(),
      PROJECT_ID,
      undefined,
      createTestWorkflowRunDispatcher(dispatched, dispatches)
    )

    await otherEvents.publish([makeInvoiceUpdatedEvent(400, 700, "other-project")])
    await eventRuntime.publish([makeInvoiceUpdatedEvent(600, 700)])
    const [sourceEvent] = await eventRuntime.publish([makeInvoiceUpdatedEvent(400, 700)])
    await waitFor(() => dispatches.length > 0)

    expect(dispatches).toEqual([
      expect.objectContaining({
        workflowId: highValueInvoiceWorkflow.id,
        input: { invoiceId: "inv-1" },
        scheduleId: highValueInvoice.id,
        source: { type: "event", eventId: sourceEvent!.id },
        correlationId: sourceEvent!.correlationId ?? sourceEvent!.id,
      }),
    ])
    expect(dispatched.workflowRuns.take()).toEqual([
      `workflow:${highValueInvoiceWorkflow.id}:schedule:${highValueInvoice.id}:event:${sourceEvent!.id}`,
    ])
  })

  // Reproduce: give each event type a lane of its own, or each schedule; the runs of one all go out
  // before those of the next, whatever the order of their events.
  test("runs of one workflow go out together, in the order of their events, whatever starts them", async () => {
    const started = (threshold: number, id: string) =>
      defineSchedule(id)
        .on(events.object(Invoice).updated())
        .where((event) => event.object.p.amount.eq(threshold))
    const small = started(100, "invoice.small")
    const large = started(900, "invoice.large")
    const daily = defineSchedule("invoice.daily").cron("0 2 * * *")
    const workflow = defineWorkflow("review-invoice")
      .input({})
      .when(small)
      .when(large)
      .when(daily)
      .then(emptyStep)
    const routes = compileRoutes({
      schedules: [small, large, daily],
      syncs: [],
      pipelines: [],
      workflows: [workflow],
    })

    const eventRuntime = createEvents()
    await eventRuntime.keepPlace(routes)
    const logged = [
      ...(await eventRuntime.publish([
        makeInvoiceUpdatedEvent(1, 100),
        makeInvoiceUpdatedEvent(2, 900),
      ])),
      ...(await eventRuntime.append({ events: [makeScheduleTriggeredEvent(daily.id)] })),
      ...(await eventRuntime.publish([makeInvoiceUpdatedEvent(3, 100)])),
    ]

    const batches: string[][] = []
    const dispatched = new TestRuns()
    const alone = createTestWorkflowRunDispatcher(dispatched)
    await startWorker(eventRuntime, dispatched, routes, PROJECT_ID, undefined, {
      ...alone,
      dispatchMany: async (inputs) => {
        batches.push(inputs.map((input) => input.source.eventId))
        return Promise.allSettled(inputs.map((input) => alone.dispatch(input)))
      },
    })
    await waitFor(() => batches.length > 0)

    expect(batches).toEqual([logged.map((event) => event.id)])
  })

  test("one dataset event schedule fans out to all three kinds of run", async () => {
    const datasetSchedule = defineSchedule("raw-invoices-updated").on(
      events.dataset(rawInvoices).updated()
    )
    const sync = defineSync("sync-copy")
      .when(datasetSchedule)
      .from(connector)
      .read(() => [])
      .intoDataset(rawInvoices)
    const pipeline = definePipeline("clean-invoices")
      .when(datasetSchedule)
      .then(
        definePipelineStep("clean")
          .inputs({ invoices: rawInvoices })
          .output(cleanInvoices)
          .run(() => {})
      )
    const workflow = defineWorkflow("inspect-invoices")
      .input({})
      .when(datasetSchedule)
      .then(emptyStep)
    const routes = compileRoutes({
      schedules: [datasetSchedule],
      syncs: [sync],
      pipelines: [pipeline],
      workflows: [workflow],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    await startWorker(eventRuntime, dispatched, routes)

    const [sourceEvent] = await eventRuntime.append({
      events: [makeDatasetVersionCommittedEvent()],
    })
    // Runs go out one at a time, so they land across polls, and taking them clears them.
    const runIds: string[] = []
    await waitFor(() => {
      runIds.push(
        ...dispatched.syncRuns.take(),
        ...dispatched.pipelineRuns.take(),
        ...dispatched.workflowRuns.take()
      )
      return runIds.length === 3
    })

    for (const runId of runIds) {
      expect(runId).toContain(`event:${sourceEvent!.id}`)
    }
  })

  test("dataset schedules skip versions that change neither rows nor lineage", async () => {
    // Red check: make `matchesDatasetChange` in core's selector predicate return true.
    const datasetSchedule = defineSchedule("raw-invoices-updated").on(
      events.dataset(rawInvoices).updated()
    )
    const sync = defineSync("sync-copy")
      .when(datasetSchedule)
      .from(connector)
      .read(() => [])
      .intoDataset(rawInvoices)
    const pipeline = definePipeline("clean-invoices")
      .when(datasetSchedule)
      .then(
        definePipelineStep("clean")
          .inputs({ invoices: rawInvoices })
          .output(cleanInvoices)
          .run(() => {})
      )
    const workflow = defineWorkflow("inspect-invoices")
      .input({})
      .when(datasetSchedule)
      .then(emptyStep)
    const routes = compileRoutes({
      schedules: [datasetSchedule],
      syncs: [sync],
      pipelines: [pipeline],
      workflows: [workflow],
      projections: [invoiceProjectionDescriptor()],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const projectionDispatches: ProjectionDispatchInput[] = []
    await startWorker(
      eventRuntime,
      dispatched,
      routes,
      PROJECT_ID,
      createTestProjectionDispatcher(projectionDispatches)
    )

    // One ordered subscription: the jobs of the later versions show the first one was judged.
    const [, lineageOnly, rowsOnly] = await eventRuntime.append({
      events: [
        makeDatasetVersionCommittedEvent("v-1", { rowsChanged: false, lineageChanged: false }),
        makeDatasetVersionCommittedEvent("v-2", { rowsChanged: false, lineageChanged: true }),
        makeDatasetVersionCommittedEvent("v-3", { rowsChanged: true, lineageChanged: false }),
      ],
    })

    const claimed = { sync: [] as string[], pipeline: [] as string[], workflow: [] as string[] }
    await waitFor(() => {
      claimed.sync.push(...dispatched.syncRuns.take())
      claimed.pipeline.push(...dispatched.pipelineRuns.take())
      claimed.workflow.push(...dispatched.workflowRuns.take())

      return Object.values(claimed).every((runIds) => runIds.length >= 2)
    })

    for (const runIds of Object.values(claimed)) {
      expect(runIds).toEqual([
        expect.stringContaining(`event:${lineageOnly!.id}`),
        expect.stringContaining(`event:${rowsOnly!.id}`),
      ])
    }

    // Projections apply every version: their markings follow the version they applied.
    await waitFor(() => projectionDispatches.length === 3)
    expect(projectionDispatches.map((dispatch) => dispatch.datasetVersion.versionId)).toEqual([
      "v-1",
      "v-2",
      "v-3",
    ])
  })

  test("sync outcome selectors only dispatch the selected status", async () => {
    const upstream = defineSync("upstream")
      .from(connector)
      .read(() => [])
      .intoDataset(rawInvoices)
    const succeeded = defineSchedule("upstream-succeeded").on(events.sync(upstream).succeeded())
    const workflow = defineWorkflow("after-upstream").input({}).when(succeeded).then(emptyStep)
    const routes = compileRoutes({
      schedules: [succeeded],
      syncs: [],
      pipelines: [],
      workflows: [workflow],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const dispatches: WorkflowDispatchInput[] = []
    await startWorker(
      eventRuntime,
      dispatched,
      routes,
      PROJECT_ID,
      undefined,
      createTestWorkflowRunDispatcher(dispatched, dispatches)
    )

    await eventRuntime.append({
      events: [
        {
          type: "sync.run.finished",
          payload: { syncId: upstream.id, runId: "failed-run", status: "failed" },
        },
      ],
    })
    await eventRuntime.append({
      correlationId: "upstream-correlation",
      events: [
        {
          type: "sync.run.finished",
          payload: { syncId: upstream.id, runId: "ok-run", status: "succeeded" },
        },
      ],
    })
    // Both events share one ordered subscription: the failed run was judged first.
    await waitFor(() => dispatches.length > 0)
    expect(dispatches).toHaveLength(1)
    expect(dispatches[0]?.correlationId).toBe("upstream-correlation")
    expect(dispatched.workflowRuns.take()).toHaveLength(1)
  })

  test("a member's first sign-in starts a workflow with input mapped from the event", async () => {
    const memberJoined = defineSchedule("member-joined").on(events.users().joined())
    const welcome = defineWorkflow("welcome-member")
      .input({ userId: "string", email: "string" })
      .when(memberJoined, ({ event }) => ({ userId: event.user.id, email: event.user.email }))
      .then(
        defineWorkflowStep("greet")
          .input({ userId: "string", email: "string" })
          .output({})
          .run(() => ({}))
      )
    const routes = compileRoutes({
      schedules: [memberJoined],
      syncs: [],
      pipelines: [],
      workflows: [welcome],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const dispatches: WorkflowDispatchInput[] = []
    await startWorker(
      eventRuntime,
      dispatched,
      routes,
      PROJECT_ID,
      undefined,
      createTestWorkflowRunDispatcher(dispatched, dispatches)
    )

    const user = { id: "usr_ava", email: "ava@acme.com", status: "active", attributes: {} } as const
    await eventRuntime.append({
      events: [
        {
          type: "user.suspended",
          payload: { user, requestedBy: { type: "user", id: "usr_admin" } },
        },
      ],
    })
    const [joined] = await eventRuntime.append({
      events: [{ type: "user.joined", payload: { user } }],
    })

    await waitFor(() => dispatches.length === 1)
    expect(dispatches[0]).toMatchObject({
      workflowId: welcome.id,
      input: { userId: "usr_ava", email: "ava@acme.com" },
      scheduleId: memberJoined.id,
      source: { type: "event", eventId: joined!.id },
    })
  })

  test("someone connecting starts a workflow with the connection mapped from the event", async () => {
    const outlookConnected = defineSchedule("outlook-connected").on(
      events.connector({ kind: "connector", id: "outlook" }).connected()
    )
    const subscribe = defineWorkflow("subscribe-mailbox")
      .input({ connectionId: "string" })
      .when(outlookConnected, ({ event }) => ({ connectionId: event.connection.id }))
      .then(
        defineWorkflowStep("subscribe")
          .input({ connectionId: "string" })
          .output({})
          .run(() => ({}))
      )
    const routes = compileRoutes({
      schedules: [outlookConnected],
      syncs: [],
      pipelines: [],
      workflows: [subscribe],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const dispatches: WorkflowDispatchInput[] = []
    await startWorker(
      eventRuntime,
      dispatched,
      routes,
      PROJECT_ID,
      undefined,
      createTestWorkflowRunDispatcher(dispatched, dispatches)
    )

    const connection = (connectorId: string) => ({
      id: `ccn_${connectorId}`,
      connectorId,
      owner: { type: "user", id: "usr_ada" } as const,
      slot: "default",
      account: { id: "account-a", label: "ada@example.com" },
    })
    // Another connector's connection, and this one leaving, start nothing.
    await eventRuntime.append({
      events: [
        {
          type: "connector.connection.connected",
          payload: { connectorId: "gmail", connection: connection("gmail"), reason: "connected" },
        },
        {
          type: "connector.connection.disconnected",
          payload: { connectorId: "outlook", connection: connection("outlook"), reason: "revoked" },
        },
      ],
    })
    const [connected] = await eventRuntime.append({
      events: [
        {
          type: "connector.connection.connected",
          payload: {
            connectorId: "outlook",
            connection: connection("outlook"),
            reason: "connected",
          },
        },
      ],
    })

    await waitFor(() => dispatches.length === 1)
    expect(dispatches[0]).toMatchObject({
      workflowId: subscribe.id,
      input: { connectionId: "ccn_outlook" },
      scheduleId: outlookConnected.id,
      source: { type: "event", eventId: connected!.id },
    })
  })

  // Drop the connection from the Sync dispatch in `dispatchEventScheduleTarget` to watch this fail.
  test("someone connecting starts the sync of that connection alone", async () => {
    const outlook = defineConnector("outlook", {
      type: "test-oauth",
      authentication: {
        type: "oauth2",
        authorizationUrl: () => "https://provider.test/oauth",
        exchangeCode: () => ({ accessToken: "access" }),
        refresh: () => ({ accessToken: "refreshed" }),
      },
      discoverAccounts: () => [],
      connect: () => ({}),
    })
    const outlookConnected = defineSchedule("outlook-connected").on(
      events.connector(outlook).connected()
    )
    const inbox = defineSync("inbox", { mode: "append" })
      .when(outlookConnected)
      .from(outlook)
      .read(() => [])
      .intoDataset(rawInvoices)
    const routes = compileRoutes({
      schedules: [outlookConnected],
      syncs: [inbox],
      pipelines: [],
      workflows: [],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const dispatches: Parameters<SyncDispatcherPort["dispatch"]>[0][] = []
    await startWorker(
      eventRuntime,
      dispatched,
      routes,
      PROJECT_ID,
      undefined,
      undefined,
      {},
      createTestSyncRunDispatcher(dispatched, dispatches)
    )

    await eventRuntime.append({
      events: [
        {
          type: "connector.connection.connected",
          payload: {
            connectorId: "outlook",
            connection: {
              id: "ccn_ada",
              connectorId: "outlook",
              owner: { type: "user", id: "usr_ada" },
              slot: "default",
              account: { id: "account-a", label: "ada@example.com" },
            },
            reason: "connected",
          },
        },
      ],
    })

    await waitFor(() => dispatches.length === 1)
    expect(dispatches[0]).toMatchObject({
      syncId: inbox.id,
      connection: { id: "ccn_ada", connectorId: "outlook" },
    })
  })

  test("dataset commits pass the immutable version to the Projection dispatcher", async () => {
    const descriptor = invoiceProjectionDescriptor()
    const routes = compileRoutes({
      schedules: [],
      syncs: [],
      pipelines: [],
      projections: [descriptor],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const dispatches: ProjectionDispatchInput[] = []
    await startWorker(
      eventRuntime,
      dispatched,
      routes,
      PROJECT_ID,
      createTestProjectionDispatcher(dispatches)
    )

    await eventRuntime.append({ events: [makeDatasetVersionCommittedEvent("version-42")] })
    await waitFor(() => dispatches.length === 1)
    expect(dispatches[0]).toMatchObject({
      projectionId: descriptor.projectionId,
      datasetVersion: {
        datasetId: rawInvoices.id,
        versionId: "version-42",
        createdAt: "2026-04-18T02:00:00.000Z",
      },
    })
  })

  test("reconciles a committed dataset version when its live event is missing", async () => {
    const lakeStorage = new InMemoryLakeStorage()
    const version = await commitInvoiceDatasetVersion(lakeStorage)
    const dispatches: ProjectionDispatchInput[] = []

    await projectionsPass({
      projectId: PROJECT_ID,
      feed: testFeed(lakeStorage),
      dispatcher: createTestProjectionDispatcher(dispatches),
      descriptors: [invoiceProjectionDescriptor()],
      lakeStorage,
    }).run(signal)

    expect(dispatches[0]).toMatchObject({
      datasetVersion: {
        datasetId: rawInvoices.id,
        versionId: version.versionId,
        createdAt: version.createdAt.toISOString(),
      },
    })
  })

  test("keeps reconciliation retryable when the dispatcher fails", async () => {
    const descriptor = invoiceProjectionDescriptor()
    const lakeStorage = new InMemoryLakeStorage()
    await commitInvoiceDatasetVersion(lakeStorage)
    const dispatches: ProjectionDispatchInput[] = []
    let attempts = 0
    const dispatcher = createTestProjectionDispatcher(dispatches, async () => {
      attempts += 1
      if (attempts === 1) throw new Error("queue unavailable")
    })
    const pass = projectionsPass({
      projectId: PROJECT_ID,
      feed: testFeed(lakeStorage),
      dispatcher,
      descriptors: [descriptor],
      lakeStorage,
    })

    const failure = await pass.run(signal).catch((error) => error)
    expect(failure).toBeInstanceOf(AggregateError)

    await pass.run(signal)
    await pass.run(signal)

    // The failed lookup is retried once; nothing changed after it succeeded.
    expect(attempts).toBe(2)
    expect(dispatches).toHaveLength(1)
  })

  test("reconciles the latest data version behind schema-only versions", async () => {
    const dataVersion: DatasetVersion = {
      datasetId: rawInvoices.id,
      versionId: "data-v1",
      mode: "snapshot",
      createdAt: new Date("2026-04-18T02:00:00.000Z"),
      schema: rawInvoices.schema,
      rowsChanged: true,
      lineageChanged: true,
    }
    const schemaVersion: DatasetVersion = {
      datasetId: rawInvoices.id,
      versionId: "schema-v2",
      parentVersionId: dataVersion.versionId,
      mode: "schema",
      createdAt: new Date("2026-04-19T02:00:00.000Z"),
      schema: rawInvoices.schema,
      rowsChanged: true,
      lineageChanged: true,
    }
    const dispatches: ProjectionDispatchInput[] = []

    await projectionsPass({
      projectId: PROJECT_ID,
      dispatcher: createTestProjectionDispatcher(dispatches),
      descriptors: [invoiceProjectionDescriptor()],
      feed: testFeed({ listLatestVersionsSince: noLakeChanges }),
      lakeStorage: {
        async listVersions() {
          return [schemaVersion, dataVersion]
        },
        async getLatestVersion() {
          return schemaVersion
        },
        async getVersion(_datasetId, versionId) {
          return versionId === dataVersion.versionId ? dataVersion : null
        },
      },
    }).run(signal)

    expect(dispatches[0]?.datasetVersion.versionId).toBe(dataVersion.versionId)
  })

  test("reports malformed projection version ancestry structurally", async () => {
    const descriptor = invoiceProjectionDescriptor()
    const schemaVersion: DatasetVersion = {
      datasetId: rawInvoices.id,
      versionId: "schema-cycle",
      parentVersionId: "schema-cycle",
      mode: "schema",
      createdAt: new Date("2026-04-19T02:00:00.000Z"),
      schema: rawInvoices.schema,
      rowsChanged: true,
      lineageChanged: true,
    }
    const failure = await projectionsPass({
      projectId: PROJECT_ID,
      dispatcher: createTestProjectionDispatcher([]),
      descriptors: [descriptor],
      feed: testFeed({ listLatestVersionsSince: noLakeChanges }),
      lakeStorage: {
        async listVersions() {
          return [schemaVersion]
        },
        async getLatestVersion() {
          return schemaVersion
        },
        async getVersion() {
          return schemaVersion
        },
      },
    })
      .run(signal)
      .catch((error) => error)

    expect(failure.errors).toHaveLength(1)
    expect(failure.errors[0].cause).toMatchObject({
      code: "internal.unexpected",
      retryable: false,
      message: "[Sixb] Dataset 'raw.invoices' version ancestry contains a cycle at 'schema-cycle'.",
      details: {
        projectId: PROJECT_ID,
        datasetId: rawInvoices.id,
        versionId: schemaVersion.versionId,
      },
    })
  })

  test("direct fan-out retries failed siblings without duplicating admitted jobs", async () => {
    const daily = defineSchedule("daily-fanout").cron("0 2 * * *")
    const sync = defineSync("sync-fails")
      .when(daily)
      .from(connector)
      .read(() => [])
      .intoDataset(rawInvoices)
    const pipeline = definePipeline("pipeline-succeeds")
      .when(daily)
      .then(
        definePipelineStep("pass-through")
          .inputs({ invoices: rawInvoices })
          .output(cleanInvoices)
          .run(() => {})
      )
    const routes = compileRoutes({
      schedules: [daily],
      syncs: [sync],
      pipelines: [pipeline],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const queueSync = dispatched.syncRuns.queue.bind(dispatched.syncRuns)
    let syncAttempts = 0
    dispatched.syncRuns.queue = async (runId) => {
      if (++syncAttempts === 1) throw new Error("Unavailable")
      return queueSync(runId)
    }
    const queuePipeline = dispatched.pipelineRuns.queue.bind(dispatched.pipelineRuns)
    let pipelineDispatches = 0
    dispatched.pipelineRuns.queue = async (runId) => {
      await queuePipeline(runId)
      pipelineDispatches += 1
    }

    jest.useFakeTimers()
    try {
      await quietly(async () => {
        await startWorker(eventRuntime, dispatched, routes)
        await eventRuntime.append({ events: [makeScheduleTriggeredEvent(daily.id)] })
        // Only the sync sibling failed, and only it waits out a 250ms retry backoff.
        await waitFor(() => pipelineDispatches === 1)
        await retriesAfter(250, () => syncAttempts)
      })

      // Claimed on the faked clock: the retried job is stamped with it.
      expect(pipelineDispatches).toBe(1)
      expect(dispatched.syncRuns.take()).toHaveLength(1)
      expect(dispatched.pipelineRuns.take()).toHaveLength(1)
    } finally {
      jest.useRealTimers()
    }
  })

  // Reproduce: read every target in one lane; the pipeline waits for the sync's dispatch to end,
  // and the test's frozen clock never lets it time out.
  test("a dispatch that hangs holds back no other target, not even for the same event", async () => {
    const daily = defineSchedule("daily-beside-a-hang").cron("0 2 * * *")
    const sync = defineSync("sync-hangs")
      .when(daily)
      .from(connector)
      .read(() => [])
      .intoDataset(rawInvoices)
    const pipeline = definePipeline("pipeline-keeps-running")
      .when(daily)
      .then(
        definePipelineStep("pass-through")
          .inputs({ invoices: rawInvoices })
          .output(cleanInvoices)
          .run(() => {})
      )
    const routes = compileRoutes({
      schedules: [daily],
      syncs: [sync],
      pipelines: [pipeline],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const hang = Promise.withResolvers<void>()
    dispatched.syncRuns.queue = () => hang.promise

    jest.useFakeTimers()
    try {
      await startWorker(eventRuntime, dispatched, routes)
      const occurrences = ["2026-04-18T02:00:00.000Z", "2026-04-19T02:00:00.000Z"]
      for (const at of occurrences) {
        await eventRuntime.append({ events: [makeScheduleTriggeredEvent(daily.id, at)] })
      }

      const started: string[] = []
      await waitFor(() => started.push(...dispatched.pipelineRuns.take()) === occurrences.length)
    } finally {
      hang.resolve()
      jest.useRealTimers()
    }
  })

  // Reproduce: read every target in one lane; it stops once 64 projections retry, and the cron event
  // behind them is never read.
  test("failing projections leave cron routes alone", async () => {
    const daily = defineSchedule("daily-beside-projections").cron("0 2 * * *")
    const sync = defineSync("sync-beside-projections")
      .when(daily)
      .from(connector)
      .read(() => [])
      .intoDataset(rawInvoices)
    const routes = compileRoutes({
      schedules: [daily],
      syncs: [sync],
      pipelines: [],
      projections: [invoiceProjectionDescriptor()],
    })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const failingProjections = createTestProjectionDispatcher([], async () => {
      throw new Error("Unavailable")
    })

    jest.useFakeTimers()
    try {
      await quietly(async () => {
        await startWorker(eventRuntime, dispatched, routes, PROJECT_ID, failingProjections)
        await eventRuntime.append({
          events: Array.from({ length: 80 }, (_, index) =>
            makeDatasetVersionCommittedEvent(`v-${index}`)
          ),
        })
        await waitForTurns(20)
        await eventRuntime.append({ events: [makeScheduleTriggeredEvent(daily.id)] })

        await waitFor(() => dispatched.syncRuns.take().length === 1)
      })
    } finally {
      jest.useRealTimers()
    }
  })

  // Reproduce: return the mapper's call in `dispatchEventScheduleTarget` unwrapped; its TypeError
  // reads as an outage and the job retries forever.
  test("a mapper that throws loses that event alone, reported at once", async () => {
    const reported: SixbErrorContext[] = []
    const reporter = {}
    attachSixbErrorReporter(
      reporter,
      (_error, context) => {
        reported.push(context)
      },
      null
    )
    const updated = defineSchedule("invoice.updated.mapped").on(events.object(Invoice).updated())
    const mapped = defineWorkflow("mapped-workflow")
      .input({ invoiceId: "string" })
      .when(updated, ({ event }) => {
        if (event.object.primaryId === "inv-1") throw new TypeError("cannot read this one")
        return { invoiceId: event.object.primaryId }
      })
      .then(
        defineWorkflowStep("takes-invoice")
          .input({ invoiceId: "string" })
          .output({})
          .run(() => ({}))
      )
    const routes = compileRoutes({
      schedules: [updated],
      syncs: [],
      pipelines: [],
      workflows: [mapped],
    })
    const dispatched = new TestRuns()
    const eventRuntime = createEvents()

    await startWorker(eventRuntime, dispatched, routes, PROJECT_ID, undefined, undefined, reporter)
    await eventRuntime.publish([
      makeInvoiceUpdatedEvent(0, 700),
      {
        ...makeInvoiceUpdatedEvent(0, 800),
        payload: { ...makeInvoiceUpdatedEvent(0, 800).payload, primaryId: "inv-2" },
      } as OntologyMaterializationEvent,
    ])

    await waitFor(() => dispatched.workflowRuns.take().length === 1)
    await flushSixbErrors(reporter)

    expect(reported).toHaveLength(1)
    expect(reported[0]).toMatchObject({
      type: "orchestrator.dispatch.failed",
      target: `workflow:${mapped.id}`,
      attempts: 1,
      dropped: true,
    })
  })

  // Reproduce: start new lanes at the beginning of the log; the occurrence from before the start
  // runs too.
  test("a project's first orchestrator starts with what comes next", async () => {
    const { daily, routes } = dailySync()
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    await eventRuntime.append({ events: [makeScheduleTriggeredEvent(daily.id)] })

    await startWorker(eventRuntime, dispatched, routes)
    expect(await dispatchedFor(eventRuntime, dispatched, daily.id)).toHaveLength(1)
  })

  // Reproduce: subscribe from the end of the log, or from its beginning, in `readAs`; the occurrence
  // logged while nothing ran is lost, or the one that ran already runs again.
  test("a restart goes on from where the last one stopped", async () => {
    const { daily, routes } = dailySync()
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()

    const worker = await startWorker(eventRuntime, dispatched, routes)
    await dispatchedFor(eventRuntime, dispatched, daily.id)
    await worker.stop()

    const [meanwhile] = await eventRuntime.append({
      events: [makeScheduleTriggeredEvent(daily.id, "2026-04-19T02:00:00.000Z")],
    })
    const restarted = new TestRuns()
    await startWorker(eventRuntime, restarted, routes)
    const runIds = await dispatchedFor(eventRuntime, restarted, daily.id)

    expect(runIds).toHaveLength(2)
    expect(runIds[0]).toContain(meanwhile!.id)
  })

  // Reproduce: pass over a batch as soon as its handler returns, in `handlePage`; the trigger that
  // was still retrying when the process stopped is lost.
  test("a restart dispatches again what a stop left retrying", async () => {
    const { daily, routes } = dailySync()
    const eventRuntime = createEvents()
    const failing = new TestRuns()
    let attempts = 0
    failing.syncRuns.queue = async () => {
      attempts += 1
      throw new Error("Unavailable")
    }

    const [occurrence] = await quietly(async () => {
      const worker = await startWorker(eventRuntime, failing, routes)
      const appended = await eventRuntime.append({ events: [makeScheduleTriggeredEvent(daily.id)] })
      await waitFor(() => attempts > 0)
      await worker.stop()
      return appended
    })

    const dispatched = new TestRuns()
    await startWorker(eventRuntime, dispatched, routes)
    const runIds: string[] = []
    await waitFor(() => runIds.push(...dispatched.syncRuns.take()) > 0)
    expect(runIds[0]).toContain(occurrence!.id)
  })

  // Reproduce: open no lane list for a project with no route, or keep in `open` the lanes it is not
  // given; the place stays where the last route left it, and the schedule a deploy adds runs for
  // everything logged since.
  test("a schedule a deploy adds starts with the next event", async () => {
    const { daily, routes } = dailySync()
    const eventRuntime = createEvents()
    const none = compileRoutes({ schedules: [], syncs: [], pipelines: [] })

    // Schedules once ran here, then a deploy dropped them all.
    await eventRuntime.keepPlace(routes)
    await eventRuntime.append({ events: [makeScheduleTriggeredEvent(daily.id)] })
    const before = await startWorker(eventRuntime, new TestRuns(), none)
    await eventRuntime.append({ events: [makeScheduleTriggeredEvent(daily.id)] })
    await waitForTurns(20)
    await before.stop()

    const dispatched = new TestRuns()
    await startWorker(eventRuntime, dispatched, routes)
    expect(await dispatchedFor(eventRuntime, dispatched, daily.id)).toHaveLength(1)
  })

  // Reproduce the duplicate run: make `findRequestedRun` (packages/core/src/workers/run-admission.ts)
  // ignore a join. The trigger that joined then finds no run under its id, nothing queued, and
  // queues a run of its own when it is read again.
  test("events read again queue nothing new for a sync and a pipeline that answered them", async () => {
    const changed = defineSchedule("invoice-changed").on(events.object(Invoice).updated())
    const sync = defineSync("sync-invoices")
      .when(changed)
      .from(connector)
      .read(() => [])
      .intoDataset(rawInvoices)
    const pipeline = definePipeline("prepare-invoices")
      .when(changed)
      .then(
        definePipelineStep("copy-invoices")
          .inputs({ invoices: rawInvoices })
          .output(cleanInvoices)
          .run(() => {})
      )
    const storage = new InMemoryStorage()
    const eventRuntime = createEvents(PROJECT_ID, storage)
    const host = new SixbHost({
      id: PROJECT_ID,
      ontology: [Invoice],
      connectors: [connector],
      datasets: [rawInvoices, cleanInvoices],
      syncs: [sync],
      pipelines: [pipeline],
      schedules: [changed],
      broker: new InMemoryBroker(),
      storage,
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
    })

    let dispatched = 0
    const syncs = new SyncRunDispatcher(host)
    const pipelines = new PipelineRunDispatcher(host)
    const routes = compileRoutes({ schedules: [changed], syncs: [sync], pipelines: [pipeline] })
    const start = async () => {
      const worker = new OrchestratorWorker({
        projectId: PROJECT_ID,
        events: eventRuntime,
        routes,
        dispatchers: {
          syncs: { dispatch: (input) => syncs.dispatch(input).finally(() => dispatched++) },
          pipelines: {
            dispatch: (input) => pipelines.dispatch(input).finally(() => dispatched++),
          },
          workflows: createTestWorkflowRunDispatcher(new TestRuns()),
        },
        reporter: {},
      })
      workers.push(worker)
      await worker.start()
      return worker
    }

    // The first orchestrator dies before its places are kept.
    await eventRuntime.keepPlace(routes)
    const { advance } = storage.events.readers
    storage.events.readers.advance = async () => {}

    // Two changes while the runs wait: the second joins the run the first queued.
    await eventRuntime.publish([
      makeInvoiceUpdatedEvent(400, 700),
      makeInvoiceUpdatedEvent(700, 800),
    ])
    const worker = await start()
    await waitFor(() => dispatched === 4)

    const runsOf = async () => ({
      syncs: (await storage.syncRuns.list({ projectId: PROJECT_ID })).runs,
      pipelines: (await storage.pipelineRuns.list({ projectId: PROJECT_ID })).runs,
    })
    const before = await runsOf()
    expect(before.syncs).toHaveLength(1)
    expect(before.pipelines).toHaveLength(1)

    const syncRun = { projectId: PROJECT_ID, id: before.syncs[0]!.id }
    await startTestRun(storage.syncRuns, syncRun)
    await storage.syncRuns.finish({ ...syncRun, status: "cancelled" })

    const pipelineRun = { projectId: PROJECT_ID, id: before.pipelines[0]!.id }
    await startTestRun(storage.pipelineRuns, pipelineRun)
    await storage.pipelineRuns.finish({ ...pipelineRun, status: "cancelled" })

    // The next one reads both changes again.
    await worker.stop()
    storage.events.readers.advance = advance
    await start()
    await waitFor(() => dispatched === 8)

    const after = await runsOf()
    expect(after.syncs.map((run) => run.id)).toEqual([before.syncs[0]!.id])
    expect(after.pipelines.map((run) => run.id)).toEqual([before.pipelines[0]!.id])
  })

  // Reproduce: let `hasRequestedInput` compare the input of an automatic run. The event read again is
  // then reported as work that was lost.
  test.each([
    {
      name: "is started by something else",
      deployed: () => {
        const removed = defineSchedule("invoice-removed").on(events.object(Invoice).deleted())
        return {
          schedules: [removed],
          workflows: [
            defineWorkflow("notify-high-value-invoice")
              .input({ invoiceId: "string" })
              .when(removed, ({ event }) => ({ invoiceId: event.object.primaryId }))
              .then(captureInvoice),
          ],
        }
      },
    },
    {
      name: "maps the event to another input",
      deployed: () => ({
        schedules: [highValueInvoice],
        workflows: [
          defineWorkflow("notify-high-value-invoice")
            .input({ invoiceId: "string" })
            .when(highValueInvoice, ({ event }) => ({ invoiceId: `v2-${event.object.primaryId}` }))
            .then(captureInvoice),
        ],
      }),
    },
  ])(
    "an event read again starts nothing when the workflow it started $name",
    async ({ deployed }) => {
      const storage = new InMemoryStorage()
      const eventRuntime = createEvents(PROJECT_ID, storage)
      const errors: SixbErrorContext[] = []
      const reporter = {}
      attachSixbErrorReporter(reporter, (_error, context) => void errors.push(context), null)

      const runsOf = async () => (await storage.workflowRuns.list({ projectId: PROJECT_ID })).runs
      const read = async (
        definitions: {
          readonly schedules: Parameters<typeof compileRoutes>[0]["schedules"]
          readonly workflows: Parameters<typeof compileRoutes>[0]["workflows"]
        },
        isRead: () => Promise<boolean>
      ) => {
        const host = new SixbHost({
          id: PROJECT_ID,
          ontology: [Invoice],
          ...definitions,
          broker: new InMemoryBroker(),
          storage,
          lakeStorage: new InMemoryLakeStorage(),
          blobStorage: new InMemoryBlobStorage(),
        })
        const worker = new OrchestratorWorker({
          projectId: PROJECT_ID,
          events: eventRuntime,
          routes: compileRoutes({ syncs: [], pipelines: [], ...definitions }),
          dispatchers: { workflows: new WorkflowRunDispatcher(host) },
          reporter,
        })
        workers.push(worker)
        await worker.start()
        await waitFor(isRead)
        await worker.stop()
        await flushSixbErrors(reporter)
      }

      // The first orchestrator dies before its place is kept.
      await eventRuntime.keepPlace(eventWorkflowRoutes())
      const { readers } = storage.events
      const { advance } = readers
      readers.advance = async () => {}
      await eventRuntime.publish([makeInvoiceUpdatedEvent(400, 700)])
      const trigger = { schedules: [highValueInvoice], workflows: [highValueInvoiceWorkflow] }
      await read(trigger, async () => (await runsOf()).length === 1)
      const [started] = await runsOf()

      readers.advance = advance
      await read(deployed(), async () => {
        const lag = await readers.lag({ projectId: PROJECT_ID, reader: ORCHESTRATOR_READER })
        return lag?.events === 0
      })

      expect(await runsOf()).toEqual([started!])
      expect(errors).toEqual([])
    }
  )

  test("stop drains pending direct dispatches", async () => {
    const daily = defineSchedule("daily-stop").cron("0 2 * * *")
    const sync = defineSync("sync-stop")
      .when(daily)
      .from(connector)
      .read(() => [])
      .intoDataset(rawInvoices)
    const routes = compileRoutes({ schedules: [daily], syncs: [sync], pipelines: [] })
    const eventRuntime = createEvents()
    const dispatched = new TestRuns()
    const queue = dispatched.syncRuns.queue.bind(dispatched.syncRuns)
    const reached = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    dispatched.syncRuns.queue = async (runId) => {
      reached.resolve()
      await released.promise
      return queue(runId)
    }
    const worker = await startWorker(eventRuntime, dispatched, routes)

    await eventRuntime.append({ events: [makeScheduleTriggeredEvent(daily.id)] })
    await reached.promise
    const stopped = worker.stop()
    released.resolve()
    await stopped

    expect(dispatched.syncRuns.take()).toHaveLength(1)
  })

  const invoiceProjectionRoutes = (...descriptors: ProjectionDispatchDescriptor[]) =>
    compileRoutes({ schedules: [], syncs: [], pipelines: [], projections: descriptors })

  test.each([
    {
      name: "an empty project id",
      projectId: "",
      routes: new Map() as OrchestratorRoutes,
      error: { message: "[SixbOrchestrator] projectId is required." },
    },
    {
      name: "workflow routes without durable Core dispatch",
      projectId: PROJECT_ID,
      routes: eventWorkflowRoutes(),
      error: {
        message: "[SixbOrchestrator] Routes require the 'workflows' dispatcher.",
        details: { projectId: PROJECT_ID, dispatcher: "workflows" },
      },
    },
  ])("rejects $name structurally", ({ projectId, routes, error }) => {
    expect(
      thrownBy(
        () =>
          new OrchestratorWorker({
            projectId,
            events: createEvents(),
            routes,
            dispatchers: {},
            reporter: {},
          })
      )
    ).toMatchObject({ code: "internal.unexpected", retryable: false, ...error })
  })

  test.each([
    {
      name: "projection routes without durable reconciliation",
      routes: invoiceProjectionRoutes(invoiceProjectionDescriptor()),
      error: {
        message:
          "[SixbOrchestrator] Projection routes require lake storage for durable reconciliation.",
        details: { projectId: PROJECT_ID, projectionIds: ["invoice-projection"] },
      },
    },
    {
      name: "conflicting projection routes",
      routes: invoiceProjectionRoutes(
        invoiceProjectionDescriptor(),
        invoiceProjectionDescriptor({ projectionRevision: "projection-2" })
      ),
      error: {
        message:
          "[SixbOrchestrator] Projection 'invoice-projection' has conflicting dispatch routes.",
        details: { projectId: PROJECT_ID, projectionId: "invoice-projection" },
      },
    },
  ])("reconciliation rejects $name structurally", ({ routes, error }) => {
    expect(
      thrownBy(() =>
        createMaintenancePasses({
          projectId: PROJECT_ID,
          routes,
          dispatchers: { projections: createTestProjectionDispatcher([]) },
          lakeStorage: new InMemoryLakeStorage(),
        })
      )
    ).toMatchObject({ code: "internal.unexpected", retryable: false, ...error })
  })

  // Reproduce: create a `LakeChangeFeed` per pass in `createMaintenancePasses`; it counts two.
  test("projections and dataset triggers read the lake's feed with one query", async () => {
    const updated = defineSchedule("raw.updated.shared").on(events.dataset(rawInvoices).updated())
    const pipeline = definePipeline("shared-feed-pipeline")
      .when(updated)
      .then(
        definePipelineStep("pass-through")
          .inputs({ invoices: rawInvoices })
          .output(cleanInvoices)
          .run(() => {})
      )
    const lakeStorage = new InMemoryLakeStorage()
    const storage = new InMemoryStorage()
    const passes = createMaintenancePasses({
      projectId: PROJECT_ID,
      routes: compileRoutes({
        schedules: [updated],
        syncs: [],
        pipelines: [pipeline],
        projections: [invoiceProjectionDescriptor()],
      }),
      dispatchers: {
        projections: createTestProjectionDispatcher([]),
        pipelines: createTestPipelineRunDispatcher(new TestRuns()),
      },
      lakeStorage,
      projectionRuns: storage.projectionRuns,
      pipelineRuns: storage.pipelineRuns,
    })
    const feed = spyOn(lakeStorage, "listLatestVersionsSince")

    await Promise.all(passes.map((pass) => pass.run(signal)))

    expect(passes.map((pass) => pass.id)).toEqual(["projections", "triggers"])
    expect(feed).toHaveBeenCalledTimes(1)
  })

  test("adds no pass for a project with nothing to reconcile", () => {
    const passes = createMaintenancePasses({
      projectId: PROJECT_ID,
      routes: new Map(),
      dispatchers: {},
      lakeStorage: new InMemoryLakeStorage(),
    })

    expect(passes).toEqual([])
  })
})
