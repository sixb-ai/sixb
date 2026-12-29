import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  col,
  defineDataset,
  defineObjectType,
  definePipeline,
  definePipelineStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  link,
  type ObjectQuery,
  prop,
  SixbHost,
} from "@sixb/core"
import {
  type AgentRunSessionHost,
  afterAgentRunFinished,
  claimNextAgentRun,
  SILENT_STREAM_SINK,
} from "@sixb/core/internal/agents"
import { isSixbError } from "@sixb/core/internal/errors"
import { PipelineRunDispatcher } from "@sixb/core/internal/pipelines"
import type { LanguageModel, LanguageModelStreamEvent } from "@sixb/core/models"
import {
  type ConversationAgentRunRecord,
  type CreateArtifactInput,
  compileSelectedObjectReadScope,
  type ObjectReadStorage,
} from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { PostgresStorage } from "../src"
import { createPgClient, type SQL } from "../src/pg-client"
import { createTestStorage, disposeTestStorage, waitForLockWait } from "./helpers"

// A storage's pool keeps its last connection for short work (README.md, "Work that may last").
// Removal proof: drop `limitLastingWork` from the constructor in `index.ts`. The waiting edits, or
// lists, then hold every connection, and all the rest here waits for them.

const PROJECT = "admission"

const Order = defineObjectType({
  id: "AdmissionOrder",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true }), prop("total", "integer")],
  links: [link.self("next")],
})

const Threads = defineDataset("raw.threads", { schema: [col("id", "string")] })
const copyThreads = definePipelineStep("copy")
  .inputs({ threads: Threads })
  .output(Threads)
  .run(async () => {})
const pipelines = ["held", "open"].map((id) => definePipeline(id).then(copyThreads))

/** A model that answers at once. */
const model: LanguageModel = {
  providerId: "test",
  modelId: "test-model",
  definition: {
    kind: "language",
    providerId: "test",
    modelId: "test-model",
    capabilities: {},
    contextWindow: 32_000,
  },
  stream: async () => ({ events: answer() }),
}

async function* answer(): AsyncGenerator<LanguageModelStreamEvent> {
  yield { type: "text-start", id: "answer" }
  yield { type: "text-delta", id: "answer", delta: "Done." }
  yield { type: "text-end", id: "answer" }
  yield { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 2 } }
}

const lists: ObjectQuery = {
  kind: "traverse",
  input: { kind: "start", objectTypeId: Order.id },
  linkId: "next",
  direction: "outgoing",
}

const free = { projectId: PROJECT, objectTypeId: Order.id, primaryId: "free" }

let connectionString: string
let schemaName: string
let created: PostgresStorage
let other: SQL
/** On the smallest pool, unless a test opens another. */
let storage: PostgresStorage
let host: SixbHost
const opened: PostgresStorage[] = []

beforeEach(async () => {
  ;({ storage: created, connectionString, schemaName } = await createTestStorage())
  other = createPgClient({ connectionString, schemaName, max: 1 })

  await open(2)
  await edit(free.primaryId, 1)
})

afterEach(async () => {
  await Promise.all(opened.splice(0).map((storage) => storage.close()))
  await other.end()
  await disposeTestStorage(created)
})

/** Makes `storage` and `host` a process's whose pool has `max` connections. */
async function open(max: number): Promise<void> {
  storage = new PostgresStorage({ connectionString, schemaName, max, shutdownTimeoutMillis: 1_000 })
  opened.push(storage)

  host = new SixbHost({
    id: PROJECT,
    ontology: [Order],
    datasets: [Threads],
    pipelines,
    models: { language: [model] },
    storage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  // Its background dispatch would take the pool's places in turn with what is tested here.
  await host.closeBroker()
}

test("edits that wait for a row hold up neither the reads of other objects nor claims", async () => {
  const ids = ["locked-1", "locked-2", "locked-3"]
  for (const id of ids) await edit(id, 1)
  const reader = { projectId: PROJECT, reader: "orchestrator" }
  await storage.events.readers.open({ ...reader, lanes: ["workflow:one"] })
  const lock = await hold(
    (tx) => tx`SELECT 1 FROM objects WHERE primary_id = ANY(${ids}) FOR UPDATE`
  )

  const edits = Promise.all(ids.map((id) => edit(id, 2)))
  await waitForLockWait(connectionString, edits)
  const read = await within(2_000, readFreeObject())
  const shared = await within(2_000, sharedReader().getByPrimaryId(free))
  const claims = await within(2_000, claimEachKind())
  // As the check of a shared page's session, which each of its requests starts with.
  const checked = await within(
    2_000,
    storage.transaction(async () => "checked", { short: true })
  )
  await lock.release()
  await edits

  expect(read).toEqual(["free", "free"])
  expect(shared).toMatchObject({ primaryId: "free" })
  expect(claims).toEqual([null, null, null, null])
  expect(checked).toBe("checked")
})

test("lists that take long leave the reads of objects alone", async () => {
  const { release } = await holdLists()

  const read = await within(2_000, readFreeObject())
  await release()

  expect(read).toEqual(["free", "free"])
})

// Reproduce either: give `write` and `scan` the limit of `places` in `PgAdmission`.
test("edits that wait for a row leave a place to lists, of a web server's pool", async () => {
  await open(4)
  const ids = ["locked-1", "locked-2", "locked-3"]
  for (const id of ids) await edit(id, 1)
  const reader = { projectId: PROJECT, reader: "orchestrator" }
  await storage.events.readers.open({ ...reader, lanes: ["workflow:one"] })
  const lock = await hold(
    (tx) => tx`SELECT 1 FROM objects WHERE primary_id = ANY(${ids}) FOR UPDATE`
  )

  const edits = Promise.all(ids.map((id) => edit(id, 2)))
  await waitForLockWait(connectionString, edits, 2)
  const list = await within(2_000, storage.objects.list({ projectId: PROJECT }))
  // As `GET /api/status` asks.
  const lag = await within(2_000, storage.events.readers.lag(reader))
  await lock.release()
  await edits

  expect(list).toMatchObject({ total: 4 })
  expect(lag).toMatchObject({ lane: "workflow:one" })
})

test("lists that take long leave a place to an edit, of a web server's pool", async () => {
  await open(4)
  const { release } = await holdLists()

  const edited = await within(
    2_000,
    storage.transaction(async () => "edited")
  )
  await release()

  expect(edited).toBe("edited")
})

// An orchestrator's pool of 2. Reproduce: drop `short` from `runAdmissionTransaction`
// (packages/core/src/workers/run-admission.ts), and the open pipeline waits for the held one; drop
// `lock_timeout` from `runPgTransaction`, and the held one waits for as long as its lock.
test("a run's admission held by a lock leaves the others alone, and gives up", async () => {
  const dispatcher = new PipelineRunDispatcher({
    id: PROJECT,
    definitions: host.definitions,
    storage,
  })
  const dispatch = (pipelineId: string) =>
    dispatcher.dispatch({
      pipelineId,
      runId: pipelineId,
      source: { type: "event", eventId: "evt" },
      correlationId: "evt",
    })

  // What a request that may join a queued run of the pipeline holds until it commits.
  const release = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const holder = created.transaction(async (tx) => {
    await tx.pipelineRuns!.oldestQueued({
      projectId: PROJECT,
      pipelineId: "held",
      queuedAfter: new Date(0),
    })
    held.resolve()
    await release.promise
  })
  await held.promise

  const blocked = dispatch("held").catch((error: unknown) => error)
  await waitForLockWait(connectionString, blocked)
  const admitted = await within(2_000, dispatch("open"))
  const refused = await within(10_000, blocked)
  release.resolve()
  await holder

  expect(admitted).toMatchObject({ runId: "open", created: true })
  expect(isSixbError(refused) && refused.code === "storage.unavailable").toBe(true)
  expect(refused).toMatchObject({ message: expect.stringContaining("after waiting 5s for a lock") })
}, 20_000)

// The pool of `sixb serve agents`, which runs every turn: what one turn's tool searches or edits may
// last, and the others go on beside it. Reproduce: drop `short` from any of `runConversationTransaction`,
// `readsFewRuns`, `withProjectLock`, `admitTurn`, `finishWithRetries` or
// `recordAiModelCallAccounting`, and the turn stops there until the lists end.
test("a turn starts, answers and starts the next beside a tool's search that takes long", async () => {
  const { runs, inbox } = createTestSixb(host).agent
  // With a limit, each model call also reserves what it may use, and settles it.
  await storage.aiLimits.createPolicy({
    id: "tokens",
    projectId: PROJECT,
    subject: { type: "project" },
    limit: { meter: "tokens.total", amount: 1_000_000 },
  })
  const { run } = await runs.request({ text: "Which orders are late?" })
  // Published by the turn's command, through the API: another process, with a pool of its own.
  await created.artifacts.create(artifactOf(run))
  const { release } = await holdLists()

  const answered = await within(5_000, answerNextTurn(run.threadId))
  const waiting = await within(2_000, inbox.list(run.threadId))
  const next = await within(2_000, claimTurn())
  await release()
  if (next !== "still waiting") await next.close()

  expect(answered).toMatchObject({ id: run.id, status: "succeeded" })
  // Its end reads what it published, which its reply keeps.
  const { messages } = await created.agents.messages.list({
    projectId: PROJECT,
    threadId: run.threadId,
  })
  expect(messages.flatMap(({ parts }) => parts)).toContainEqual({
    type: "artifacts",
    artifacts: [expect.objectContaining({ artifactId: "art_late", created: true })],
  })
  expect(waiting).toEqual([])
  expect(next).toMatchObject({ run: { threadId: run.threadId, status: "running" } })
})

/** Claims the next turn and answers it as a runner does, a message queued for later meanwhile. */
async function answerNextTurn(threadId: string) {
  const session = await claimTurn()
  try {
    const { runs } = createTestSixb(host).agent
    await runs.send({ threadId, text: "And which are paid?", delivery: "queue" })

    await session.inbox.takeSteers({ stepIndex: 1 })

    const recorded = await session.models.language({ provider: "test", modelId: "test-model" })
    const { events } = await recorded.stream({
      callId: "call",
      tools: [],
      signal: new AbortController().signal,
      messages: [{ role: "user", content: [{ type: "text", text: "Which orders are late?" }] }],
    })
    for await (const _ of events) {
      // Read to its end, which records the call.
    }

    return await session.finish({ status: "succeeded", finishReason: "stop" }, [
      {
        id: "answer",
        projectId: PROJECT,
        threadId,
        runId: session.run.id,
        role: "assistant",
        parts: [{ type: "text", text: "Done." }],
      },
    ])
  } finally {
    await session.close()
  }
}

/** A document the run published. */
function artifactOf(run: ConversationAgentRunRecord): CreateArtifactInput {
  const owner = { type: "user", id: "usr_ava" } as const

  return {
    projectId: PROJECT,
    id: "art_late",
    kind: "document",
    owner,
    turnRunId: run.id,
    version: {
      title: "Late orders",
      entry: "document.md",
      files: [],
      outline: { kind: "document", headings: [] },
      references: [],
      author: owner,
      origin: { threadId: run.threadId, runId: run.id },
      updatedAt: new Date("2026-12-30T10:00:00.000Z"),
    },
  }
}

async function claimTurn() {
  const sessions: AgentRunSessionHost = {
    projectId: PROJECT,
    storage,
    broker: host.broker,
    events: SILENT_STREAM_SINK,
    security: host.definitions.security,
    sdk: host,
    definitions: host.definitions,
    afterFinish: (run) => afterAgentRunFinished(sessions, run),
  }

  const session = await claimNextAgentRun(sessions, {
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  })
  if (!session) throw new Error("Expected a turn to claim.")
  return session
}

/** Lists and a count that follow links, which this holds: they last until released. */
async function holdLists() {
  const lock = await hold((tx) => tx`LOCK TABLE links IN ACCESS EXCLUSIVE MODE`)
  const list = { projectId: PROJECT, query: lists, includeTotal: false }
  const reads = Promise.all([
    storage.objects.queryObjects!(list),
    storage.objects.queryObjects!(list),
    storage.objects.queryObjects!(list),
    storage.objects.countObjects!({ projectId: PROJECT, query: lists }),
  ])
  await waitForLockWait(connectionString, reads)

  return {
    release: async () => {
      await lock.release()
      await reads
    },
  }
}

/** The free object as `/ready` and an object page read: by its id, and in a query that names it. */
async function readFreeObject(): Promise<readonly (string | undefined)[]> {
  await storage.ping()

  const row = await storage.objects.getByPrimaryId(free)
  const { objects } = await storage.objects.queryObjects!({
    projectId: PROJECT,
    query: { kind: "refs", refs: [free] },
  })
  return [row?.primaryId, objects[0]?.primaryId]
}

/** One claim per query that takes work, each finding none. */
function claimEachKind(): Promise<readonly unknown[]> {
  return Promise.all([
    storage.syncRuns.claimNext({ projectId: PROJECT }),
    storage.jobs.claimNext({ projectId: PROJECT, kinds: ["none"] }),
    storage.workflowRuns.claimNext({
      projectId: PROJECT,
      definitionHashes: new Map([["none", "hash"]]),
    }),
    storage.workflowRuns.agentNodes.claimNext({ projectId: PROJECT }),
  ])
}

/** Reads through a share of the free object: each takes a transaction, for one snapshot. */
function sharedReader(): ObjectReadStorage {
  return storage.objects.createSelectedReadScope({
    projectId: PROJECT,
    scope: compileSelectedObjectReadScope({
      kind: "selected",
      roots: [
        {
          anchor: { objectTypeId: Order.id, primaryId: free.primaryId },
          node: { objects: [{ objectTypeId: Order.id, propertyIds: ["id"] }], links: [] },
        },
      ],
    }),
    limits: { maxTraversalFacts: 100, maxOutputJsonBytes: 100_000 },
  })
}

function edit(id: string, total: number): Promise<unknown> {
  return createTestSixb(host).objects(Order).upsert({ properties: { id, total } })
}

/** Another session's transaction, holding the lock it takes until released. */
async function hold(take: (tx: SQL) => Promise<unknown>) {
  const connection = await other.reserve()
  await connection.unsafe("BEGIN")
  await take(connection as unknown as SQL)

  return {
    release: async () => {
      await connection.unsafe("COMMIT")
      connection.release()
    },
  }
}

/** `promise`'s value, or "still waiting" once `ms` have passed. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | "still waiting"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<"still waiting">((resolve) => {
    timer = setTimeout(() => resolve("still waiting"), ms)
  })
  try {
    return await Promise.race([promise, bound])
  } finally {
    clearTimeout(timer)
  }
}
