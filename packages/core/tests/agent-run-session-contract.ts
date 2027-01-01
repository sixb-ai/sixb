import { describe, expect, test } from "bun:test"
import {
  AgentToolPublicError,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  type SecurityDefinitionCatalog,
  SixbHost,
} from "../src"
import {
  AgentExecutionLostError,
  AgentRunRefusedError,
  type AgentRunSession,
  type claimAgentRun,
  createSubagentRunId,
  createSubagentThreadId,
  SILENT_STREAM_SINK,
  type StreamSink,
} from "../src/agents"
import { defineAgentTool } from "../src/agents/builders"
import { lostConnectionCode, modelCallInterrupted } from "../src/agents/model-call-retry"
import type { UserPrincipal } from "../src/auth"
import { emptyGrantIndex } from "../src/authorization/types"
import {
  createModelCatalog,
  type EmbeddingModel,
  type LanguageModel,
  type LanguageModelRequest,
  type ModelMessage,
  ModelProviderError,
  type WebSearchModel,
  type WebSearchModelRequest,
} from "../src/models"
import type { AgentRunRecord } from "../src/storage/agents"
import { createTestAgentExecution } from "../src/testing"
import { MockLanguageModel, streamFromArray } from "./helpers/models"

// What every run session does, however its runner reaches it: in process, as the worker's does,
// or over HTTP. An implementation runs the suite with how it claims a run; the suite seeds storage
// and checks the session against it.

/** How an implementation claims a run and opens its session. */
export type ClaimAgentRunSession = typeof claimAgentRun

const PROJECT_ID = "agent-run-session-contract"
const LEASE = "2099-01-01T00:00:00.000Z"
/** A lease already run out: what lets another runner take a run over. */
const LAPSED = "2000-01-01T00:00:00.000Z"

/** The project's one language model: each call answers at once, with its usage. */
const answeringModel = new MockLanguageModel({
  providerId: "test",
  modelId: "test-model",
  stream: async () =>
    streamFromArray([
      { type: "stream-start" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "Done." },
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: "stop", usage: { inputTokens: 12, outputTokens: 3 } },
    ]),
})

/**
 * A model whose provider counts a request's text at 2.4 bytes per token, and the request's and
 * each message's 8 overhead tokens, as the estimator weighs them.
 */
const countingModel = new MockLanguageModel({
  providerId: "test",
  modelId: "counting-model",
  stream: async (request) => {
    const text = request.messages.flatMap((message) =>
      message.role === "system"
        ? []
        : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
    )
    const bytes = text.reduce((total, part) => total + part.length, 0)
    const inputTokens = Math.ceil(bytes / 2.4) + 8 + 8 * request.messages.length
    return streamFromArray([
      { type: "stream-start" },
      { type: "finish", finishReason: "stop", usage: { inputTokens, outputTokens: 3 } },
    ])
  },
})

/**
 * A model whose call is interrupted once it started streaming: its provider says it is overloaded
 * when asked "Overloaded.", else its connection resets, as the provider's fetch reports it, before
 * it answers when asked "Before.".
 */
const droppingModel = new MockLanguageModel({
  providerId: "test",
  modelId: "dropping-model",
  stream: async (request) => {
    const reset = Object.assign(new TypeError("ECONNRESET: The socket connection was closed."), {
      code: "ECONNRESET",
    })
    const [message] = request.messages
    const asked = message?.role === "user" ? message.content[0] : undefined
    if (asked?.type === "text" && asked.text === "Before.") throw reset

    return {
      events: (async function* () {
        yield { type: "stream-start" } as const
        if (asked?.type !== "text" || asked.text !== "Overloaded.") throw reset

        const overloaded = new ModelProviderError("[test] Overloaded.", "test", "dropping-model", {
          code: "overloaded_error",
          reason: "interrupted",
        })
        yield { type: "error", error: overloaded } as const
      })(),
    }
  },
})

/** A model that keeps each request as it reached it. */
const receivedRequests: LanguageModelRequest[] = []
const receivingModel = new MockLanguageModel({
  providerId: "test",
  modelId: "receiving-model",
  stream: async (request) => {
    receivedRequests.push(request)
    return streamFromArray([{ type: "finish", finishReason: "stop", usage: {} }])
  },
})

/** One call of `model` with one user message, read to its end as a runner reads it. */
async function streamAll(
  model: LanguageModel,
  content: Extract<ModelMessage, { role: "user" }>["content"]
): Promise<void> {
  const stream = await model.stream({
    callId: crypto.randomUUID(),
    messages: [{ role: "user", content }],
    tools: [],
    signal: new AbortController().signal,
  })
  for await (const event of stream.events) {
    // Each event is read, and an error event fails the call, as the model loop reads it.
    if (event.type === "error") throw event.error
  }
}

/** The project's web search: it answers each query with one hit, and reports what it cost. */
const searchedRequests: WebSearchModelRequest[] = []
const searchingModel: WebSearchModel = {
  providerId: "test",
  modelId: "test-search",
  definition: { kind: "web-search", providerId: "test", modelId: "test-search" },
  async search(request) {
    searchedRequests.push(request)
    return {
      results: [{ url: "https://example.com/bun", title: "Bun", snippet: request.query }],
      reportedCost: { money: { currency: "USD", amountNanos: "5000000" } },
    }
  },
}

/** An embedding model, which makes the project's conversations searchable. */
const embeddingModel: EmbeddingModel = {
  providerId: "test",
  modelId: "test-embedding",
  definition: { kind: "embedding", providerId: "test", modelId: "test-embedding", dimensions: 2 },
  async embed(input) {
    return { vectors: input.texts.map(() => [1, 0]) }
  },
}

/** A project tool that answers what run it ran in, and stores a file for the run's sandbox. */
const chartTool = defineAgentTool("chart")
  .description("Draw a chart.")
  .input({ title: "string" })
  .run(async ({ input, run, files }) => {
    const file = await files.put({ body: new TextEncoder().encode("a,b\n"), fileName: "chart.csv" })
    return { title: input.title, runId: run.id, kind: run.kind, sandboxPath: file.sandboxPath }
  })
/** A project tool that reads one of the run's attachments, by its key. */
const readTool = defineAgentTool("read_attachment")
  .description("Read an attachment.")
  .input({ key: "string" })
  .run(async ({ input, attachments }) => {
    const opened = await attachments.open(input.key)
    return { text: opened ? await new Response(opened.body).text() : null }
  })
const otherTool = defineAgentTool("other")
  .description("Do something else.")
  .input({})
  .run(() => ({ ran: true }))

/** The project a session binds its run's SDK in, over the storage the test seeds. */
function projectOver(storage: InMemoryStorage, broker: InMemoryBroker) {
  const blobs = new InMemoryBlobStorage()
  const sdk = new SixbHost({
    id: PROJECT_ID,
    ontology: [],
    models: {
      language: [answeringModel, countingModel, droppingModel, receivingModel],
      webSearch: [searchingModel],
    },
    tools: [chartTool, readTool, otherTool],
    storage,
    blobStorage: blobs,
    broker,
    lakeStorage: new InMemoryLakeStorage(),
  })
  return { session: { sdk, definitions: sdk.definitions }, blobs }
}

/** A queued turn, with the host a session works against. */
export async function seedAgentRun(
  id = "run-1",
  storage = new InMemoryStorage(),
  requestedBy?: UserPrincipal
) {
  const broker = new InMemoryBroker()
  await storage.agents.threads.create({
    id: `thread-${id}`,
    projectId: PROJECT_ID,
    ownerPrincipal: { type: "system", id: "system" },
  })
  const executionId = await createTestAgentExecution(storage, {
    projectId: PROJECT_ID,
    runId: id,
    ...(requestedBy ? { requestedBy } : {}),
  })
  const run = await storage.agents.runs.create({
    id,
    projectId: PROJECT_ID,
    executionId,
    threadId: `thread-${id}`,
    triggerMessageId: `message-${id}`,
    spec: { model: { provider: "test", modelId: "test-model" } },
  })
  const host = {
    projectId: PROJECT_ID,
    storage,
    broker,
    events: SILENT_STREAM_SINK,
    security: { groups: [], roles: [] } as unknown as SecurityDefinitionCatalog,
    ...projectOver(storage, broker).session,
  }
  return { storage, broker, run, host }
}

/** A child the turn spawned, queued in its own thread. */
async function spawnChild(storage: InMemoryStorage, turn: AgentRunSession) {
  const id = `${turn.run.id}-child`
  const executionId = await createTestAgentExecution(storage, {
    projectId: PROJECT_ID,
    runId: id,
    sourceExecutionId: turn.run.executionId,
  })
  return storage.agents.runs.createSubagent({
    id,
    projectId: PROJECT_ID,
    executionId,
    parentRunId: turn.run.id,
    parentExecutionToken: turn.executionToken,
    spawnKey: "west",
    spec: {
      model: { provider: "test", modelId: "test-model" },
      task: "Look west.",
      toolNames: [],
    },
    thread: { id: `${id}-thread`, create: true },
    trigger: { id: `${id}-task`, parts: [{ type: "text", text: "Look west." }] },
    maxActiveChildren: 4,
  })
}

const alice = { type: "user", id: "usr_alice" } as const

// The project's roles, as the worker's host resolves them: one lets its group use the Agent.
const RUNNERS = "agent-users"
const SECURITY = {
  listResolvedRoles: () => [
    {
      id: "agent.runner",
      grantedToGroupIds: [RUNNERS],
      grants: { ...emptyGrantIndex(), "run:agent": true },
    },
  ],
} as unknown as SecurityDefinitionCatalog

/** A sink that keeps what reaches it, in order: the method, and what it was given. */
function recordingSink() {
  const records: { readonly method: keyof StreamSink; readonly input: unknown }[] = []
  const record =
    (method: keyof StreamSink) =>
    async (input: unknown): Promise<void> => {
      records.push({ method, input })
    }
  const sink: StreamSink = {
    publishStarted: record("publishStarted"),
    publishCompactionStarted: record("publishCompactionStarted"),
    publishCompactionCompleted: record("publishCompactionCompleted"),
    publishCompactionFailed: record("publishCompactionFailed"),
    publishUiChunk: record("publishUiChunk"),
    publishInboxRead: record("publishInboxRead"),
    publishMessageFinalized: record("publishMessageFinalized"),
    publishRunFinished: record("publishRunFinished"),
  }
  return { sink, records }
}

/** A conversation owned by Alice, with turns to claim. */
async function seedConversation(claim: ClaimAgentRunSession) {
  const storage = new InMemoryStorage()
  const broker = new InMemoryBroker()
  const { session, blobs } = projectOver(storage, broker)
  const published = recordingSink()
  const host = {
    projectId: PROJECT_ID,
    storage,
    broker,
    events: published.sink,
    security: SECURITY,
    ...session,
  }
  await storage.auth.users.create({
    projectId: PROJECT_ID,
    id: alice.id,
    email: "alice@example.com",
    displayName: "Alice",
  })
  const thread = await storage.agents.threads.create({
    id: "thr_1",
    projectId: PROJECT_ID,
    ownerPrincipal: alice,
  })
  const say = (id: string, role: "user" | "assistant", runId: string | null = null) =>
    storage.agents.messages.append({
      id,
      projectId: PROJECT_ID,
      threadId: thread.id,
      runId,
      role,
      ...(role === "user" ? { authorPrincipal: alice } : {}),
      parts: [{ type: "text", text: id }],
    })
  /** A turn of the thread, answering `trigger`; claimed, it opens its session. */
  const turn = async (
    id: string,
    trigger: string,
    {
      timeZone,
      locale,
      requestedBy,
    }: { timeZone?: string; locale?: string; requestedBy?: UserPrincipal } = {}
  ) => {
    const executionId = await createTestAgentExecution(storage, {
      projectId: PROJECT_ID,
      runId: id,
      ...(requestedBy ? { requestedBy } : {}),
    })
    return storage.agents.runs.create({
      id,
      projectId: PROJECT_ID,
      executionId,
      threadId: thread.id,
      triggerMessageId: trigger,
      spec: {
        model: { provider: "test", modelId: "test-model" },
        ...(timeZone ? { timeZone } : {}),
        ...(locale ? { locale } : {}),
      },
    })
  }
  /** Claim a run; under a lease already run out, another session may take it over. */
  const open = async <TRun extends AgentRunRecord>(run: TRun, lease = LEASE) => {
    const session = await claim(host, { run, leaseExpiresAt: lease })
    if (!session) throw new Error("Expected the run to be claimed.")
    return session
  }
  /** A document's bytes, stored as a version's file is before it is published. */
  const documentFile = async (markdown: string) => [
    {
      path: "document.md",
      file: await blobs.put({
        body: new TextEncoder().encode(markdown),
        fileName: "document.md",
        mediaType: "text/markdown",
      }),
    },
  ]
  return { storage, thread, say, turn, open, documentFile, published: published.records }
}

export function describeAgentRunSessionContract(claim: ClaimAgentRunSession): void {
  describe("claiming a run", () => {
    test("starts a queued run with a fresh execution token", async () => {
      const { host, run } = await seedAgentRun()

      const session = await claim(host, { run, leaseExpiresAt: LEASE })

      expect(session?.run.status).toBe("running")
      expect(session?.executionToken).toBe(session?.run.execution?.token)
      session?.close()
    })

    test("returns nothing for a run that already ended", async () => {
      const { host, storage, run } = await seedAgentRun()
      const ended = await storage.agents.runs.finishQueued({
        projectId: PROJECT_ID,
        id: run.id,
        status: "cancelled",
      })

      expect(await claim(host, { run: ended, leaseExpiresAt: LEASE })).toBeNull()
    })

    // Guard proof: let `runs.start`'s invalid_state through in startOrReclaim; the claim throws.
    test("returns nothing for a queued run that ended since it was read", async () => {
      const { host, storage, run } = await seedAgentRun()
      await storage.agents.runs.finishQueued({
        projectId: PROJECT_ID,
        id: run.id,
        status: "cancelled",
      })

      expect(await claim(host, { run, leaseExpiresAt: LEASE })).toBeNull()
    })
    // Removal proof: drop `ifLapsedBy` from startOrReclaim's reclaim; the second claim takes over a
    // run whose runner still renews its lease.
    test("leaves a run whose lease has not lapsed to its runner", async () => {
      const { host, run } = await seedAgentRun()
      const first = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!first) throw new Error("Expected the run to be claimed.")

      expect(await claim(host, { run: first.run, leaseExpiresAt: LEASE })).toBeNull()
      expect((await first.finish({ status: "succeeded" })).status).toBe("succeeded")
      first.close()
    })

    // Removal proof: rethrow in renewLease without aborting `cancelled`; the earlier runner keeps
    // calling its model until its next write.
    test("a renewal that finds the run taken over stops its runner", async () => {
      const { host, run } = await seedAgentRun()
      const first = await claim(host, { run, leaseExpiresAt: LAPSED })
      if (!first) throw new Error("Expected the run to be claimed.")
      const second = await claim(host, { run: first.run, leaseExpiresAt: LEASE })
      if (!second) throw new Error("Expected the run to be reclaimed.")

      expect(await first.renewLease(LEASE).catch((error) => error)).toBeInstanceOf(
        AgentExecutionLostError
      )
      expect(first.cancelled.reason).toBeInstanceOf(AgentExecutionLostError)
      expect(second.cancelled.aborted).toBe(false)
      first.close()
      second.close()
    })

    // The fence the whole session rests on. Return the running run unchanged in startOrReclaim, in
    // place of `runs.reclaim`; the token never rotates and the earlier session keeps writing.
    test("a reclaim fences the earlier session out of every write", async () => {
      const { host, run } = await seedAgentRun()
      const first = await claim(host, { run, leaseExpiresAt: LAPSED })
      if (!first) throw new Error("Expected the run to be claimed.")
      const second = await claim(host, { run: first.run, leaseExpiresAt: LEASE })
      if (!second) throw new Error("Expected the run to be reclaimed.")

      expect(second.executionToken).not.toBe(first.executionToken)
      expect(await first.finish({ status: "succeeded" }).catch((error) => error)).toBeInstanceOf(
        AgentExecutionLostError
      )
      expect(await first.renewLease(LEASE).catch((error) => error)).toBeDefined()
      expect((await second.finish({ status: "succeeded" })).status).toBe("succeeded")
      first.close()
      second.close()
    })
  })

  describe("an agent run session", () => {
    test("finishes with what the run did, in one transaction", async () => {
      const { host, storage, run } = await seedAgentRun()
      const session = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!session) throw new Error("Expected the run to be claimed.")

      const finished = await session.finish({ status: "succeeded", finishReason: "stop" }, [
        {
          id: "message-answer",
          projectId: PROJECT_ID,
          threadId: run.threadId,
          runId: run.id,
          role: "assistant",
          parts: [{ type: "text", text: "Done." }],
        },
      ])

      expect(finished).toMatchObject({ status: "succeeded", finishReason: "stop" })
      const messages = await storage.agents.messages.list({
        projectId: PROJECT_ID,
        threadId: run.threadId,
      })
      expect(messages.messages.map((message) => message.id)).toContain("message-answer")
      session.close()
    })

    // Guard proof: drop withTurnArtifacts from `finish`; the conversation, read again, no longer
    // shows what the turn published.
    test("saves what the turn published with its last reply", async () => {
      const { host, storage, run } = await seedAgentRun()
      const session = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!session) throw new Error("Expected the run to be claimed.")
      const owner = { type: "user", id: "user-1" } as const
      const at = new Date("2026-12-29T09:00:00.000Z")
      const publish = (id: string, title: string, createdAt: Date) =>
        storage.artifacts.create({
          projectId: PROJECT_ID,
          id,
          kind: "document",
          owner,
          turnRunId: run.id,
          version: {
            title,
            entry: "document.md",
            files: [],
            outline: { kind: "document", headings: [] },
            references: [],
            author: owner,
            origin: { threadId: run.threadId, runId: run.id },
            updatedAt: createdAt,
          },
        })
      await publish("art_second0000", "Board brief", new Date(at.getTime() + 1000))
      await publish("art_third00000", "Q3 review", at)

      const reply = (id: string, text: string) => ({
        id,
        projectId: PROJECT_ID,
        threadId: run.threadId,
        runId: run.id,
        role: "assistant" as const,
        parts: [{ type: "text" as const, text }],
      })
      await session.finish({ status: "succeeded", finishReason: "stop" }, [
        reply("message-first", "Writing both."),
        reply("message-last", "Both are ready."),
      ])

      const parts = async (id: string) =>
        (await storage.agents.messages.getById({ projectId: PROJECT_ID, id }))?.parts
      expect(await parts("message-first")).toEqual([{ type: "text", text: "Writing both." }])
      const written = { kind: "document", version: 1, revision: 1, created: true } as const
      expect(await parts("message-last")).toEqual([
        { type: "text", text: "Both are ready." },
        {
          type: "artifacts",
          artifacts: [
            { ...written, artifactId: "art_third00000", title: "Q3 review" },
            { ...written, artifactId: "art_second0000", title: "Board brief" },
          ],
        },
      ])
      session.close()
    })

    // Guard proof: drop the execution token from the store's saveWork; the runner that lost the run
    // writes over what the one holding it saved.
    test("keeps its work as it goes, until another runner holds the run", async () => {
      const { host, storage, run } = await seedAgentRun()
      const session = await claim(host, { run, leaseExpiresAt: LAPSED })
      if (!session) throw new Error("Expected the run to be claimed.")
      const step = (index: number) => ({
        step: index,
        ended: true,
        messages: [
          {
            id: `message-step-${index}`,
            projectId: PROJECT_ID,
            threadId: run.threadId,
            runId: run.id,
            role: "assistant" as const,
            parts: [{ type: "text" as const, text: `Step ${index}.` }],
          },
        ],
      })
      const kept = async () =>
        (await storage.agents.runs.getWork({ projectId: PROJECT_ID, id: run.id })).flatMap(
          ({ messages }) => messages.map((message) => message.id)
        )

      await session.saveWork([step(0)])
      await session.saveWork([step(1)])
      expect(await kept()).toEqual(["message-step-0", "message-step-1"])

      const next = await claim(host, { run: session.run, leaseExpiresAt: LEASE })
      expect(await session.saveWork([step(2)]).catch((error) => error)).toBeInstanceOf(
        AgentExecutionLostError
      )
      expect(await kept()).toEqual(["message-step-0", "message-step-1"])
      session.close()
      next?.close()
    })

    // Guard proof: return the recorded model from AgentRunSession.models without
    // measuringAgentContextTokenRates; the next run on the model starts from the default again.
    test("records what each call measured of its model, for the next run's plan", async () => {
      const { host, storage, run } = await seedAgentRun()
      const ref = { provider: "test", modelId: "counting-model" }
      const stored = () =>
        storage.agents.tokenRates.listLatest({
          projectId: PROJECT_ID,
          providerId: ref.provider,
          modelId: ref.modelId,
        })
      const session = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!session) throw new Error("Expected the run to be claimed.")
      const model = await session.models.language(ref)

      await streamAll(model, [{ type: "text", text: "a".repeat(30_000) }])
      expect(await stored()).toMatchObject([{ runId: run.id, bytes: 30_000, tokens: 12_500 }])
      // The run's latest call stands for it; one that read an image measures nothing.
      await streamAll(model, [{ type: "text", text: "b".repeat(36_000) }])
      await streamAll(model, [
        { type: "text", text: "c".repeat(30_000) },
        { type: "file", mediaType: "image/png", data: new URL("data:image/png;base64,AAAA") },
      ])
      expect(await stored()).toMatchObject([{ runId: run.id, bytes: 36_000, tokens: 15_000 }])
      await session.finish({ status: "succeeded", finishReason: "stop" })
      session.close()

      const next = await storage.agents.runs.create({
        id: "run-2",
        projectId: PROJECT_ID,
        executionId: await createTestAgentExecution(storage, {
          projectId: PROJECT_ID,
          runId: "run-2",
        }),
        threadId: run.threadId,
        triggerMessageId: "message-run-2",
        spec: { model: ref },
      })
      const nextSession = await claim(host, { run: next, leaseExpiresAt: LEASE })
      if (!nextSession) throw new Error("Expected the next run to be claimed.")
      expect((await nextSession.plan()).tokenRates).toEqual([{ bytes: 36_000, tokens: 15_000 }])
      nextSession.close()
    })

    // Guard proof: pass `call.messages` as they are in streamModelCall; over HTTP each file then
    // reaches the model as a string, which its binding takes for a link.
    test("hands the model a call's files as URLs, inline or linked", async () => {
      const { host, run } = await seedAgentRun()
      const session = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!session) throw new Error("Expected the run to be claimed.")
      const model = await session.models.language({ provider: "test", modelId: "receiving-model" })
      const content = [
        { type: "text", text: "What do these show?" },
        { type: "file", mediaType: "image/png", data: new URL("data:image/png;base64,AAAA") },
        { type: "file", mediaType: "application/pdf", data: new URL("https://example.com/a.pdf") },
      ] as const

      receivedRequests.length = 0
      await streamAll(model, content)

      expect(receivedRequests.map((request) => request.messages)).toEqual([
        [{ role: "user", content }],
      ])
      session.close()
    })

    // Guard proof: drop `conversationSearch` from the session's plan; the Agent is never told its
    // `sixb` can search.
    test("plans a conversation search with an embedding model, on storage that searches", async () => {
      const plain = await seedAgentRun()
      const searching = await seedAgentRun("run-2")
      const models = createModelCatalog({ language: [answeringModel], embedding: [embeddingModel] })

      const without = await claim(plain.host, { run: plain.run, leaseExpiresAt: LEASE })
      if (!without) throw new Error("Expected the run to be claimed.")
      expect((await without.plan()).conversationSearch).toBe(false)
      without.close()

      const withModel = await claim(
        { ...searching.host, definitions: { ...searching.host.definitions, models } },
        { run: searching.run, leaseExpiresAt: LEASE }
      )
      if (!withModel) throw new Error("Expected the run to be claimed.")
      expect((await withModel.plan()).conversationSearch).toBe(true)
      withModel.close()
    })

    // Guard proof: measure every call in AgentRunSession.models.language whatever its options, or
    // drop `measures` from the HTTP model's body; the side call then stands for the run.
    test("keeps a tool's own call out of what the run measured of its model", async () => {
      const { host, storage, run } = await seedAgentRun()
      const ref = { provider: "test", modelId: "counting-model" }
      const session = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!session) throw new Error("Expected the run to be claimed.")

      await streamAll(await session.models.language(ref), [
        { type: "text", text: "a".repeat(30_000) },
      ])
      await streamAll(await session.models.language(ref, { measures: false }), [
        { type: "text", text: "b".repeat(36_000) },
      ])

      expect(
        await storage.agents.tokenRates.listLatest({
          projectId: PROJECT_ID,
          providerId: ref.provider,
          modelId: ref.modelId,
        })
      ).toMatchObject([{ runId: run.id, bytes: 30_000, tokens: 12_500 }])
      session.close()
    })
  })

  describe("a cancel recorded on the run", () => {
    // Guard proof: drop readCancel from renewLease; the renewal returns and the session runs on.
    test("cancels the session at its next lease renewal, with no broker cancel", async () => {
      const { host, storage, run } = await seedAgentRun()
      const session = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!session) throw new Error("Expected the run to be claimed.")

      await storage.agents.runs.requestCancel({ projectId: PROJECT_ID, id: run.id })
      expect(session.cancelled.aborted).toBe(false)
      await session.renewLease(LEASE)

      expect(session.cancelled.aborted).toBe(true)
      session.close()
    })

    // Guard proof: drop the cancelWith read from renewLease; the child of a cancelled turn runs
    // on wherever no broker reaches it.
    test("cancels a child's session at its next renewal once its parent's cancel is recorded", async () => {
      const { host, storage, run } = await seedAgentRun()
      const turn = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!turn) throw new Error("Expected the run to be claimed.")
      const child = await claim(host, {
        run: await spawnChild(storage, turn),
        leaseExpiresAt: LEASE,
        cancelWith: [run.id],
      })
      if (!child) throw new Error("Expected the child to be claimed.")

      await storage.agents.runs.requestCancel({ projectId: PROJECT_ID, id: run.id })
      await child.renewLease(LEASE)

      expect(child.cancelled.aborted).toBe(true)
      turn.close()
      child.close()
    })

    // Guard proof: drop readCancel(run) from openAgentRunSession; the reclaimed session runs on.
    test("cancels a session claimed after it", async () => {
      const { host, storage, run } = await seedAgentRun()
      const first = await claim(host, { run, leaseExpiresAt: LAPSED })
      if (!first) throw new Error("Expected the run to be claimed.")
      first.close()
      const asked = await storage.agents.runs.requestCancel({ projectId: PROJECT_ID, id: run.id })

      const second = await claim(host, { run: asked, leaseExpiresAt: LEASE })

      expect(second?.cancelled.aborted).toBe(true)
      second?.close()
    })
  })

  describe("an agent run session's children", () => {
    // Clearing a dead attempt deletes messages from a child's thread: a turn reclaimed by another
    // delivery must not. Drop the fence clearAttempt passes deleteByRunId; it deletes.
    test("clears a child's dead attempt only while the turn owns its run", async () => {
      const { host, storage, run } = await seedAgentRun()
      const first = await claim(host, { run, leaseExpiresAt: LAPSED })
      if (!first) throw new Error("Expected the run to be claimed.")
      // A child's attempt that failed, and what it wrote.
      const attempt = await claim(host, {
        run: await spawnChild(storage, first),
        leaseExpiresAt: LEASE,
      })
      if (!attempt) throw new Error("Expected the child to be claimed.")
      await storage.agents.messages.append({
        id: "message-dead",
        projectId: PROJECT_ID,
        threadId: attempt.run.threadId,
        runId: attempt.run.id,
        role: "assistant",
        parts: [{ type: "text", text: "From a failed attempt." }],
      })
      await attempt.finish({ status: "failed" })
      attempt.close()
      const dead = { threadId: attempt.run.threadId, runId: attempt.run.id }
      const second = await claim(host, { run: first.run, leaseExpiresAt: LEASE })
      if (!second) throw new Error("Expected the run to be reclaimed.")

      const refused = await first.children.clearAttempt(dead).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(AgentExecutionLostError)
      expect(
        await storage.agents.messages.getById({ projectId: PROJECT_ID, id: "message-dead" })
      ).toBeDefined()

      await second.children.clearAttempt(dead)
      expect(
        await storage.agents.messages.getById({ projectId: PROJECT_ID, id: "message-dead" })
      ).toBeNull()
      first.close()
      second.close()
    })

    // Compaction's checkpoint is the one write a run makes to its conversation besides finishing.
    // Write it with the token storage holds now in place of the session's; the stale write lands.
    test("writes a context checkpoint only while the turn owns its run", async () => {
      const { host, run } = await seedAgentRun()
      const first = await claim(host, { run, leaseExpiresAt: LAPSED })
      if (!first) throw new Error("Expected the run to be claimed.")
      const checkpoint = (id: string) => ({
        id,
        threadId: run.threadId,
        expectedPreviousCheckpointId: null,
        expectedHeadSeq: 2,
        reason: "threshold" as const,
        summary: "Earlier turns.",
        summaryFormatVersion: 1 as const,
        summarizedThroughSeq: 1,
        observedHeadSeq: 2,
        estimatedInputTokensBefore: 10,
        estimatedInputTokensAfter: 5,
        summaryModelId: "test-model",
      })
      await host.storage.agents.messages.append({
        id: "message-earlier",
        projectId: PROJECT_ID,
        threadId: run.threadId,
        runId: run.id,
        role: "assistant",
        parts: [{ type: "text", text: "An earlier answer." }],
      })
      await host.storage.agents.messages.append({
        id: "message-head",
        projectId: PROJECT_ID,
        threadId: run.threadId,
        runId: run.id,
        role: "user",
        parts: [{ type: "text", text: "The latest question." }],
      })
      const second = await claim(host, { run: first.run, leaseExpiresAt: LEASE })
      if (!second) throw new Error("Expected the run to be reclaimed.")

      expect(
        await first.checkpoint(checkpoint("ckpt-stale")).catch((error: unknown) => error)
      ).toBeInstanceOf(AgentExecutionLostError)
      expect((await second.checkpoint(checkpoint("ckpt-1"))).checkpoint?.id).toBe("ckpt-1")
      // A run that ended holds nothing either: the same error, not storage's own.
      await second.finish({ status: "succeeded" })
      expect(
        await second.checkpoint(checkpoint("ckpt-2")).catch((error: unknown) => error)
      ).toBeInstanceOf(AgentExecutionLostError)
      first.close()
      second.close()
    })

    // Guard proof: read every message of the child's thread in readChildContext; its history then
    // starts with the messages its checkpoint summarized, and no task is kept beside it.
    test("gives a child its thread from its latest checkpoint, with the task it summarized", async () => {
      const { host, storage, run } = await seedAgentRun()
      const parent = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!parent) throw new Error("Expected the run to be claimed.")
      const child = await claim(host, {
        run: await spawnChild(storage, parent),
        leaseExpiresAt: LEASE,
      })
      if (!child) throw new Error("Expected the child to be claimed.")
      const { threadId } = child.run
      for (const [id, role] of [
        ["child-work", "assistant"],
        ["child-mail", "user"],
      ] as const) {
        await storage.agents.messages.append({
          id,
          projectId: PROJECT_ID,
          threadId,
          runId: child.run.id,
          role,
          parts: [{ type: "text", text: id }],
        })
      }
      const before = await child.context()
      await child.checkpoint({
        id: "ckpt-child",
        threadId,
        expectedPreviousCheckpointId: null,
        expectedHeadSeq: 3,
        reason: "threshold",
        summary: "The child read the west.",
        summaryFormatVersion: 1,
        summarizedThroughSeq: 2,
        observedHeadSeq: 3,
        estimatedInputTokensBefore: 10,
        estimatedInputTokensAfter: 5,
        summaryModelId: "test-model",
      })

      const after = await child.context()

      if (before.kind !== "subagent" || after.kind !== "subagent") {
        throw new Error("Expected a child's context.")
      }
      expect(before.history.messages.map((message) => message.id)).toEqual([
        `${child.run.id}-task`,
        "child-work",
        "child-mail",
      ])
      expect(before.task).toBeUndefined()
      expect(after.history.checkpoint?.id).toBe("ckpt-child")
      expect(after.history.messages.map((message) => message.id)).toEqual(["child-mail"])
      expect(after.task).toMatchObject({ id: `${child.run.id}-task`, seq: 1 })
      parent.close()
      child.close()
    })

    // Guard proof: drop the scope checks from agentRunThreads and agentRunChildren; the turn reads
    // the other conversation's message, thread and run.
    test("reads only its own conversation: its thread, its children's, and their runs", async () => {
      const { host, storage, run } = await seedAgentRun()
      // Another conversation of the project: its thread, message and run.
      await storage.agents.threads.create({
        id: "thread-other",
        projectId: PROJECT_ID,
        ownerPrincipal: { type: "system", id: "system" },
      })
      const otherExecution = await createTestAgentExecution(storage, {
        projectId: PROJECT_ID,
        runId: "run-other",
      })
      const otherRun = await storage.agents.runs.create({
        id: "run-other",
        projectId: PROJECT_ID,
        executionId: otherExecution,
        threadId: "thread-other",
        triggerMessageId: "message-other",
        spec: { model: { provider: "test", modelId: "test-model" } },
      })
      const secret = await storage.agents.messages.append({
        id: "message-other",
        projectId: PROJECT_ID,
        threadId: "thread-other",
        runId: null,
        role: "user",
        parts: [{ type: "text", text: "Not yours." }],
      })
      const session = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!session) throw new Error("Expected the run to be claimed.")
      const child = await spawnChild(storage, session)

      expect(await session.threads.message(secret.id)).toBeNull()
      expect(
        await session.threads
          .messages({ threadId: otherRun.threadId })
          .catch((error: unknown) => error)
      ).toBeInstanceOf(Error)
      expect(await session.children.get(otherRun.id)).toBeNull()
      expect((await session.children.getMany([otherRun.id, child.id])).map((r) => r.id)).toEqual([
        child.id,
      ])
      expect((await session.threads.messages({ threadId: child.threadId })).messages).toHaveLength(
        1
      )
      expect((await session.children.get(run.id))?.id).toBe(run.id)
      session.close()
    })

    // Removal proof: store the runner's execution, id and limit as it sends them in
    // agentRunChildren.spawn; a runner could hand its child any authority, or any run's id.
    test("spawns a child as the turn: its id and thread by its key, its authority the turn's", async () => {
      const { host, storage, run } = await seedAgentRun()
      const turn = await claim({ ...host, maxActiveChildren: 1 }, { run, leaseExpiresAt: LEASE })
      if (!turn) throw new Error("Expected the run to be claimed.")
      const draft = (spawnKey: string) => ({
        spawnKey,
        spec: {
          model: { provider: "test", modelId: "test-model" },
          task: `Look ${spawnKey}.`,
          toolNames: [],
        },
        thread: { create: true } as const,
        trigger: { id: `${spawnKey}-task`, parts: [{ type: "text" as const, text: "Look." }] },
      })

      const child = await turn.children.spawn(draft("west"))

      expect(child).toMatchObject({
        id: createSubagentRunId(run.id, "west"),
        threadId: createSubagentThreadId(run.id, "west"),
        parentRunId: run.id,
      })
      const [turnExecution, childExecution] = await Promise.all(
        [run.executionId, child.executionId].map((id) =>
          storage.executions.getById({ projectId: PROJECT_ID, id })
        )
      )
      expect(childExecution).toMatchObject({
        executor: { type: "agent", runId: child.id },
        source: { type: "execution", executionId: run.executionId },
        authorizationRef: turnExecution?.authorizationRef,
      })
      // The host's limit, not the runner's.
      expect(await turn.children.spawn(draft("east")).catch((error) => error)).toMatchObject({
        code: "active_child_limit",
      })
      // Only the project's tools and models: a runner names no others for its child.
      for (const spec of [
        { model: { provider: "test", modelId: "test-model" }, toolNames: ["drop_tables"] },
        { model: { provider: "other", modelId: "any-model" }, toolNames: [] },
      ]) {
        const forged = { ...draft("south"), spec: { ...draft("south").spec, ...spec } }
        expect(await turn.children.spawn(forged).catch((error: Error) => error.message)).toMatch(
          /cannot (hand a child tool|delegate to model)/
        )
      }
      turn.close()
    })

    // Removal proof: drop the attempt check in clearAttempt; a runner deletes what a live child
    // wrote, or what any run of the conversation did.
    test("clears only a child's ended attempt", async () => {
      const { host, storage, run } = await seedAgentRun()
      const turn = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!turn) throw new Error("Expected the run to be claimed.")
      const spawned = await spawnChild(storage, turn)
      const child = await claim(host, { run: spawned, leaseExpiresAt: LEASE, cancelWith: [run.id] })
      if (!child) throw new Error("Expected the child to be claimed.")

      expect(
        await turn.children
          .clearAttempt({ threadId: spawned.threadId, runId: spawned.id })
          .catch((error: unknown) => error)
      ).toBeInstanceOf(Error)
      expect(
        await turn.children
          .clearAttempt({ threadId: spawned.threadId, runId: "another-run" })
          .catch((error: unknown) => error)
      ).toBeInstanceOf(Error)
      turn.close()
      child.close()
    })

    // Removal proof: drop the parent check in agentRunChildren.cancel; a turn stops another
    // turn's child, or itself. Drop the requestAgentRunCancel call; the running child runs on.
    test("stops only the turn's own children: a queued one at once, a running one at its renewal", async () => {
      const { host, storage, run } = await seedAgentRun()
      const turn = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!turn) throw new Error("Expected the run to be claimed.")
      const spawned = await spawnChild(storage, turn)

      expect(await turn.children.cancel(run.id).catch((error: Error) => error.message)).toMatch(
        /stops only its own children/
      )
      // A child of an earlier turn of the same conversation is not this turn's to stop.
      const conversation = await seedConversation(claim)
      const earlier = await conversation.open(await conversation.turn("run-a", "m1"))
      const earlierChild = await spawnChild(conversation.storage, earlier)
      await earlier.finish({ status: "succeeded", finishReason: "stop" })
      const later = await conversation.open(await conversation.turn("run-b", "m2"))
      expect(
        await later.children.cancel(earlierChild.id).catch((error: Error) => error.message)
      ).toMatch(/stops only its own children/)
      earlier.close()
      later.close()

      const child = await claim(host, { run: spawned, leaseExpiresAt: LEASE, cancelWith: [run.id] })
      if (!child) throw new Error("Expected the child to be claimed.")
      expect((await turn.children.cancel(spawned.id)).status).toBe("running")
      await child.renewLease(LEASE)
      expect(child.cancelled.aborted).toBe(true)
      turn.close()
      child.close()

      const { host: other, storage: otherStorage, run: otherRun } = await seedAgentRun()
      const otherTurn = await claim(other, { run: otherRun, leaseExpiresAt: LEASE })
      if (!otherTurn) throw new Error("Expected the run to be claimed.")
      const queued = await spawnChild(otherStorage, otherTurn)
      expect((await otherTurn.children.cancel(queued.id)).status).toBe("cancelled")
      // Ended already: returned as it is.
      expect((await otherTurn.children.cancel(queued.id)).status).toBe("cancelled")
      otherTurn.close()
    })

    // Removal proof: rethrow invalid_state from endQueuedRun; failing a child that started meanwhile
    // throws. Drop the parent check in agentRunChildren.fail; a turn fails itself.
    test("fails a queued child nothing could start, and leaves one that started alone", async () => {
      const { host, storage, run } = await seedAgentRun()
      const turn = await claim(host, { run, leaseExpiresAt: LEASE })
      if (!turn) throw new Error("Expected the run to be claimed.")
      const error = {
        code: "agent.execution_failed",
        message: "The subagent could not start.",
        retryable: false,
        at: "2026-12-31T09:00:00.000Z",
      } as const

      expect(
        await turn.children.fail(run.id, error).catch((error: Error) => error.message)
      ).toMatch(/stops only its own children/)
      const spawned = await spawnChild(storage, turn)
      expect(await turn.children.fail(spawned.id, error)).toMatchObject({
        id: spawned.id,
        status: "failed",
        error: { message: "The subagent could not start." },
      })
      expect(await turn.children.activeCount()).toBe(0)
      turn.close()

      const started = await seedAgentRun()
      const other = await claim(started.host, { run: started.run, leaseExpiresAt: LEASE })
      if (!other) throw new Error("Expected the run to be claimed.")
      const queued = await spawnChild(started.storage, other)
      const child = await claim(started.host, {
        run: queued,
        leaseExpiresAt: LEASE,
        cancelWith: [started.run.id],
      })
      if (!child) throw new Error("Expected the child to be claimed.")
      expect((await other.children.fail(queued.id, error)).status).toBe("running")
      await child.assertOwned()
      other.close()
      child.close()
    })
  })

  describe("a run's memory", () => {
    // Guard proof: read the user's repo whatever the participants in AgentRunSession.memory; the
    // shared conversation then reaches its requester's own memory.
    test("reads the project's memory alone once others take part in the conversation", async () => {
      const { storage, turn, open } = await seedConversation(claim)
      const session = await open(await turn("run-a", "m1", { requestedBy: alice }))
      const asOf = new Date()

      expect((await session.memory({ asOf })).shared).toBe(false)

      await storage.agents.threads.addParticipants({
        projectId: PROJECT_ID,
        threadId: "thr_1",
        principals: [{ type: "user", id: "usr_bob" }],
        addedBy: alice,
        maxParticipants: 50,
        addedAt: asOf,
      })
      const shared = await session.memory({ asOf })
      expect(shared.shared).toBe(true)
      expect(shared.repos.map(({ latest }) => latest.repo)).not.toContain("user")
      session.close()
    })

    // Guard proof: count only the participants in agentRunConversationShared; Bob's turn, which
    // goes on once Alice removes him, then reads his own memory into her conversation.
    test("reads the project's memory alone for a participant removed during their turn", async () => {
      const { storage, turn, open } = await seedConversation(claim)
      const bob = { type: "user", id: "usr_bob" } as const
      await storage.auth.users.create({
        projectId: PROJECT_ID,
        id: bob.id,
        email: "bob@example.com",
      })
      await storage.agents.threads.addParticipants({
        projectId: PROJECT_ID,
        threadId: "thr_1",
        principals: [bob],
        addedBy: alice,
        maxParticipants: 50,
      })
      const session = await open(await turn("run-b", "m1", { requestedBy: bob }))
      await storage.agents.threads.removeParticipant({
        projectId: PROJECT_ID,
        threadId: "thr_1",
        principal: bob,
      })

      const memory = await session.memory({ asOf: new Date() })
      expect(memory.shared).toBe(true)
      expect(memory.repos.map(({ latest }) => latest.repo)).not.toContain("user")
      session.close()
    })

    // Guard proof: count the participants of the child's own thread in agentRunConversationShared;
    // the child of a shared conversation then reaches its requester's own memory. Count every
    // child as shared; the child of a private one then loses it.
    test("reads for a child what its conversation reads", async () => {
      const { storage, turn, open } = await seedConversation(claim)
      const parent = await open(await turn("run-a", "m1", { requestedBy: alice }))
      const child = await open(await spawnChild(storage, parent))
      const asOf = new Date()

      const alone = await child.memory({ asOf })
      expect(alone.shared).toBe(false)
      expect(alone.repos.map(({ latest }) => latest.repo)).toContain("user")

      await storage.agents.threads.addParticipants({
        projectId: PROJECT_ID,
        threadId: "thr_1",
        principals: [{ type: "user", id: "usr_bob" }],
        addedBy: alice,
        maxParticipants: 50,
        addedAt: asOf,
      })
      const shared = await child.memory({ asOf })
      expect(shared.shared).toBe(true)
      expect(shared.repos.map(({ latest }) => latest.repo)).not.toContain("user")
      parent.close()
      child.close()
    })
  })

  describe("a run's models", () => {
    // Guard proof: return the resolved model from AgentRunSession.models unwrapped; the call then
    // reaches the provider unrecorded.
    test("admit and record each call they make, without the runner reporting it", async () => {
      const { storage, turn, open } = await seedConversation(claim)
      const session = await open(await turn("run-a", "m1"))
      const model = await session.models.language({ provider: "test", modelId: "test-model" })

      const stream = await model.stream({
        callId: "call-1",
        messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        tools: [],
        signal: new AbortController().signal,
      })
      for await (const _event of stream.events) {
        // The reader only reads.
      }

      const summary = await storage.aiUsage.summarizeExecution({
        projectId: PROJECT_ID,
        executionId: session.run.executionId,
      })
      expect(summary).toMatchObject({ modelCallCount: 1, usage: { inputTokens: 12 } })
      session.close()
    })

    // Guard proof: search through the catalog's unbound model in bindAgentWebSearch; the search
    // then reaches the provider unrecorded, and the run's summary counts no call.
    test("search the web where the project is, recorded against the run", async () => {
      const { storage, turn, open } = await seedConversation(claim)
      const session = await open(await turn("run-a", "m1"))
      searchedRequests.length = 0

      const found = await session.models.webSearch(
        { query: "bun test", maxResults: 3, blockedDomains: ["ads.example.com"] },
        new AbortController().signal
      )

      expect(found.results).toEqual([
        { url: "https://example.com/bun", title: "Bun", snippet: "bun test" },
      ])
      expect(searchedRequests).toMatchObject([
        { query: "bun test", maxResults: 3, blockedDomains: ["ads.example.com"] },
      ])

      const latest = await storage.aiUsage.getLatestForExecution({
        projectId: PROJECT_ID,
        executionId: session.run.executionId,
      })
      expect(latest).toMatchObject({ modelKind: "web-search", requestedModelId: "test-search" })
      session.close()
    })

    // Guard proofs: drop the ModelConnectionLost or the interrupted ModelProviderError kind from
    // encodeModelCallError, encode either of streamModelCall's failures with encodeWireError, or
    // send an error event on as any event; over HTTP the runner then reads a failure its model loop
    // does not make again.
    test("fail an interrupted call as in process, before it answers or after", async () => {
      const { turn, open } = await seedConversation(claim)
      const session = await open(await turn("run-a", "m1"))
      const model = await session.models.language({ provider: "test", modelId: "dropping-model" })

      for (const text of ["Before.", "After."]) {
        const lost = await streamAll(model, [{ type: "text", text }]).catch(
          (error: unknown) => error
        )
        expect(lostConnectionCode(lost)).toBe("ECONNRESET")
      }

      const overloaded = await streamAll(model, [{ type: "text", text: "Overloaded." }]).catch(
        (error: unknown) => error
      )
      expect(overloaded).toBeInstanceOf(ModelProviderError)
      expect(overloaded).toMatchObject({ code: "overloaded_error", reason: "interrupted" })
      expect(modelCallInterrupted(overloaded)).toBe(true)
      session.close()
    })

    test("refuse a model the project does not configure", async () => {
      const { turn, open } = await seedConversation(claim)
      const session = await open(await turn("run-a", "m1"))

      const refused = await session.models
        .language({ provider: "test", modelId: "missing" })
        .catch((error: unknown) => error)

      expect(refused).toMatchObject({ code: "agent.execution_failed" })
      session.close()
    })
  })

  describe("a run's project tools", () => {
    test("run as the run, and return the files they stored for its sandbox", async () => {
      const { turn, open } = await seedConversation(claim)
      const session = await open(await turn("run-a", "m1"))

      const result = await session.callTool(
        { toolName: "chart", toolCallId: "call-1", input: { title: "Sales" } },
        { signal: new AbortController().signal }
      )

      expect(result.output).toMatchObject({
        title: "Sales",
        runId: "run-a",
        kind: "conversation",
        sandboxPath: expect.stringMatching(/^\.sixb\/agent\/tool-files\/.+-chart\.csv$/),
      })
      expect(result.files).toEqual([
        {
          fileRef: expect.objectContaining({ sizeBytes: 4 }),
          path: expect.stringMatching(/^tool-files\//),
        },
      ])
      const [file] = result.files
      if (!file) throw new Error("Expected the tool's file.")
      expect(await new Response(await session.files.open(file.fileRef.blobId)).text()).toBe("a,b\n")
      session.close()
    })

    // Removal proof: drop contextDirectory from the session's callTool (or from what the HTTP
    // session sends); the tool is told .sixb/agent, where a computer's run keeps nothing.
    test("name their files where the runner keeps the run's files", async () => {
      const { turn, open } = await seedConversation(claim)
      const session = await open(await turn("run-a", "m1"))

      const result = await session.callTool(
        { toolName: "chart", toolCallId: "call-1", input: { title: "Sales" } },
        { signal: new AbortController().signal, contextDirectory: "/tmp/sixb-agent/run-a" }
      )

      expect(result.output).toMatchObject({
        sandboxPath: expect.stringMatching(/^\/tmp\/sixb-agent\/run-a\/tool-files\/.+-chart\.csv$/),
      })
      session.close()
    })

    // Guard proof: drop the `offered` check from AgentRunSession.callTool; the child then runs a
    // tool its parent did not give it.
    test("refuse input the tool's schema refuses, and a tool a child was not given", async () => {
      const { storage, turn, open } = await seedConversation(claim)
      const parent = await open(await turn("run-a", "m1"))
      const signal = new AbortController().signal

      const refused = await parent
        .callTool({ toolName: "chart", toolCallId: "call-1", input: { title: 42 } }, { signal })
        .catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(AgentToolPublicError)

      const child = await open(await spawnChild(storage, parent))
      const notGiven = await child
        .callTool({ toolName: "other", toolCallId: "call-2", input: {} }, { signal })
        .catch((error: unknown) => error)
      expect(notGiven).toBeInstanceOf(AgentToolPublicError)
      parent.close()
      child.close()
    })

    // Removal proof: hand a child's tools run.spec.files alone in callTool; the continuation's
    // tool cannot open out/report.txt, though its sandbox and $SIXB_ATTACHMENTS hold it.
    test("open what a child was handed, and what the run it continues left in out/", async () => {
      const { storage, turn, open } = await seedConversation(claim)
      const parent = await open(await turn("run-a", "m1"))
      const put = (text: string) =>
        parent.files.put({ body: new TextEncoder().encode(text), fileName: "file.txt" })
      const handed = { path: "brief.txt", fileRef: await put("The brief.") }
      const child = (id: string, thread: { readonly id: string; readonly create: boolean }) =>
        createTestAgentExecution(storage, {
          projectId: PROJECT_ID,
          runId: id,
          sourceExecutionId: parent.run.executionId,
        }).then((executionId) =>
          storage.agents.runs.createSubagent({
            id,
            projectId: PROJECT_ID,
            executionId,
            parentRunId: parent.run.id,
            parentExecutionToken: parent.executionToken,
            spawnKey: "west",
            spec: {
              model: { provider: "test", modelId: "test-model" },
              task: "Look west.",
              toolNames: ["read_attachment"],
              files: [handed],
            },
            thread,
            trigger: { id: `${id}-task`, parts: [{ type: "text", text: "Look west." }] },
            maxActiveChildren: 4,
          })
        )
      // The first run pauses on a call it holds, with out/report.txt.
      const first = await open(await child("child-1", { id: "child-thread", create: true }))
      await storage.agents.approvals.request({
        id: "apr-1",
        projectId: PROJECT_ID,
        runId: parent.run.id,
        callerRunId: first.run.id,
        executionToken: first.executionToken,
        requestedBy: alice,
        mode: "manual",
        call: {
          kind: "action",
          actionId: "mark-paid",
          subject: { kind: "object", objectTypeId: "invoice", primaryId: "INV-1" },
          params: {},
          actionRunId: "act-1",
          effect: "ontology",
        },
        expiresAt: new Date(Date.now() + 60_000),
      })
      await first.finish({
        status: "succeeded",
        finishReason: "awaiting_approval",
        result: { text: "", files: [{ path: "report.txt", fileRef: await put("The report.") }] },
      })
      first.close()
      const continued = await open(await child("child-2", { id: "child-thread", create: false }))
      const read = (key: string) =>
        continued.callTool(
          { toolName: "read_attachment", toolCallId: key, input: { key } },
          { signal: new AbortController().signal }
        )

      expect((await read("brief.txt")).output).toEqual({ text: "The brief." })
      expect((await read("out/report.txt")).output).toEqual({ text: "The report." })
      parent.close()
      continued.close()
    })

    // Removal proof: drop assertAgentRunOwned from callTool; the runner that lost the run still
    // runs the tool, and acts on the project.
    test("run nothing for a runner that lost the run", async () => {
      const { turn, open } = await seedConversation(claim)
      const first = await open(await turn("run-a", "m1"), LAPSED)
      const second = await open(first.run)

      const refused = await first
        .callTool(
          { toolName: "other", toolCallId: "call-1", input: {} },
          { signal: new AbortController().signal }
        )
        .catch((error: unknown) => error)

      expect(refused).toBeInstanceOf(AgentExecutionLostError)
      first.close()
      second.close()
    })
  })

  describe("a run's files", () => {
    test("stores a file and reads it back", async () => {
      const { turn, open } = await seedConversation(claim)
      const session = await open(await turn("run-a", "m1"))
      const body = new TextEncoder().encode("rows,1\n")

      const file = await session.files.put({ body, fileName: "rows.csv", mediaType: "text/csv" })

      expect(await session.files.stat(file.blobId)).toMatchObject({ sizeBytes: body.byteLength })
      expect(await new Response(await session.files.open(file.blobId)).text()).toBe("rows,1\n")
      session.close()
    })
  })

  describe("a turn's context", () => {
    // Guard proof: return every participant from readReaders; Cleo and Dan, who cannot read the
    // thread, are then named to the model as taking part.
    test("names the participants who can read the thread now, and the people it names", async () => {
      const { storage, thread, say, turn, open } = await seedConversation(claim)
      const people = [
        { id: "usr_bob", status: "active", member: true, displayName: "Bob" },
        { id: "usr_cleo", status: "active", member: false, displayName: "Cleo" },
        { id: "usr_dan", status: "suspended", member: true, displayName: "Dan" },
      ] as const
      for (const person of people) {
        await storage.auth.users.create({
          projectId: PROJECT_ID,
          id: person.id,
          email: `${person.id}@example.com`,
          status: person.status,
          displayName: person.displayName,
        })
        if (person.member) {
          await storage.auth.groupMemberships.upsert({
            projectId: PROJECT_ID,
            userId: person.id,
            groupId: RUNNERS,
            source: "manual",
          })
        }
      }
      await storage.agents.threads.addParticipants({
        projectId: PROJECT_ID,
        threadId: thread.id,
        principals: people.map((person) => ({ type: "user", id: person.id })),
        addedBy: alice,
        maxParticipants: 50,
      })
      await say("msg_1", "user")
      const session = await open(await turn("run_1", "msg_1"))

      const context = await session.context()

      expect(context.participants).toHaveLength(3)
      expect(context.readers).toEqual([{ type: "user", id: "usr_bob" }])
      // Alice owns the thread and wrote in it; Bob reads it. Cleo and Dan are not named.
      expect(context.names).toEqual({ "user:usr_alice": "Alice", "user:usr_bob": "Bob" })
      session.close()
    })

    // Guard proof: drop the `seq > afterSeq` test from readUsageAnchor; the answer the checkpoint
    // already summarized anchors the estimate.
    test("anchors its history on the latest answer after the checkpoint, with its settings", async () => {
      const { storage, thread, say, turn, open } = await seedConversation(claim)
      await say("msg_1", "user")
      const first = await open(
        await turn("run_1", "msg_1", { timeZone: "Europe/Paris", locale: "fr-FR" })
      )
      await say("msg_2", "assistant", "run_1")
      await storage.aiUsage.recordModelCall({
        id: "usage_1",
        projectId: PROJECT_ID,
        executionId: first.run.executionId,
        attempt: 1,
        callId: "call_1",
        requesterGroupIds: [],
        providerId: "test",
        requestedModelId: "test-model",
        responseId: "response_1",
        usage: { inputTokens: 100, outputTokens: 20 },
        occurredAt: new Date("2026-08-27T12:01:00.000Z"),
      })
      await first.finish({ status: "succeeded" })
      first.close()
      await say("msg_3", "user")
      const second = await open(await turn("run_2", "msg_3"))

      const { history } = await second.context()

      expect(history.messages.map((message) => message.id)).toEqual(["msg_1", "msg_2", "msg_3"])
      expect(history.sentTimeZones).toEqual({ msg_1: "Europe/Paris" })
      expect(history.sentLocales).toEqual({ msg_1: "fr-FR" })
      expect(history.usageAnchor).toMatchObject({
        messageId: "msg_2",
        modelCall: { id: "usage_1", usage: { inputTokens: 100, outputTokens: 20 } },
      })

      // An answer the checkpoint saw anchors nothing, even one it kept: its usage counted a request
      // that has since changed.
      await say("msg_4", "assistant", "run_1")
      const after = await second.checkpoint({
        id: "ckpt_1",
        threadId: thread.id,
        expectedPreviousCheckpointId: null,
        expectedHeadSeq: 4,
        reason: "threshold",
        summary: "Earlier turns.",
        summaryFormatVersion: 1,
        summarizedThroughSeq: 2,
        observedHeadSeq: 4,
        estimatedInputTokensBefore: 10,
        estimatedInputTokensAfter: 5,
        summaryModelId: "test-model",
      })
      expect(after.checkpoint?.id).toBe("ckpt_1")
      expect(after.messages.map((message) => message.id)).toEqual(["msg_3", "msg_4"])
      expect(after.usageAnchor).toBeUndefined()
      second.close()
    })

    // Guard proof: drop the createdByRunId check from readUsageAnchor; the run that failed after
    // compacting anchors the next turn on its last call, the summary's, which read the history the
    // summary replaced.
    test.each(["succeeded", "failed"] as const)(
      "anchors on a run that compacted the thread only once it %s",
      async (status) => {
        const { thread, say, turn, open, storage } = await seedConversation(claim)
        await say("msg_1", "user")
        await say("msg_2", "assistant")
        await say("msg_3", "user")
        const compacting = await open(await turn("run_1", "msg_3"))
        await compacting.checkpoint({
          id: "ckpt_1",
          threadId: thread.id,
          expectedPreviousCheckpointId: null,
          expectedHeadSeq: 3,
          reason: "threshold",
          summary: "Earlier turns.",
          summaryFormatVersion: 1,
          summarizedThroughSeq: 2,
          observedHeadSeq: 3,
          estimatedInputTokensBefore: 10,
          estimatedInputTokensAfter: 5,
          summaryModelId: "test-model",
        })
        // The steps it completed, then its last call: the summary, or a step after it.
        await say("msg_4", "assistant", "run_1")
        await storage.aiUsage.recordModelCall({
          id: "usage_1",
          projectId: PROJECT_ID,
          executionId: compacting.run.executionId,
          attempt: 1,
          callId: "call_1",
          requesterGroupIds: [],
          providerId: "test",
          requestedModelId: "test-model",
          responseId: "response_1",
          usage: { inputTokens: 100, outputTokens: 20 },
          occurredAt: new Date("2026-08-27T12:01:00.000Z"),
        })
        await compacting.finish({ status })
        compacting.close()
        await say("msg_5", "user")
        const next = await open(await turn("run_2", "msg_5"))

        const { history } = await next.context()

        expect(history.usageAnchor?.modelCall.id).toBe(
          status === "succeeded" ? "usage_1" : undefined
        )
        next.close()
      }
    )

    test("drains steers through the session, consumes persisted ones, and refuses forged user messages", async () => {
      const { thread, say, turn, open, storage } = await seedConversation(claim)
      await say("msg_1", "user")
      const session = await open(await turn("run_1", "msg_1", { requestedBy: alice }))

      await storage.agents.inbox.enqueue({
        id: "inb_1",
        projectId: PROJECT_ID,
        threadId: thread.id,
        messageId: "msg_steer_1",
        authorPrincipal: alice,
        mode: "steer",
        parts: [{ type: "text", text: "Steer 1" }],
        timeZone: "America/New_York",
        locale: "en-US",
      })
      await storage.agents.inbox.enqueue({
        id: "inb_2",
        projectId: PROJECT_ID,
        threadId: thread.id,
        messageId: "msg_steer_2",
        authorPrincipal: alice,
        mode: "steer",
        parts: [{ type: "text", text: "Steer 2 (unanswered)" }],
      })

      const steers = await session.inbox.takeSteers({ stepIndex: 1 })
      expect(steers.map((item) => item.id)).toEqual(["inb_1", "inb_2"])

      // Forging an unclaimed user message on finish is refused.
      const forgedError = await session
        .finish({ status: "succeeded" }, [
          {
            id: "msg_forged",
            projectId: PROJECT_ID,
            threadId: thread.id,
            runId: null,
            role: "user",
            parts: [{ type: "text", text: "Forged" }],
          },
        ])
        .catch((error: unknown) => error)
      expect(forgedError).toBeInstanceOf(AgentRunRefusedError)

      // Finishing with msg_steer_1 consumes inb_1 and releases unanswered inb_2 back to unclaimed.
      await session.finish({ status: "succeeded" }, [
        {
          id: "msg_asst_1",
          projectId: PROJECT_ID,
          threadId: thread.id,
          runId: "run_1",
          role: "assistant",
          parts: [{ type: "text", text: "Step 0" }],
        },
        {
          id: "msg_steer_1",
          projectId: PROJECT_ID,
          threadId: thread.id,
          runId: null,
          role: "user",
          parts: [{ type: "text", text: "Tampered client copy ignored" }],
        },
        {
          id: "msg_asst_2",
          projectId: PROJECT_ID,
          threadId: thread.id,
          runId: "run_1",
          role: "assistant",
          parts: [{ type: "text", text: "Adjusted answer" }],
        },
      ])
      session.close()

      const storedSteer = await storage.agents.messages.getById({
        projectId: PROJECT_ID,
        id: "msg_steer_1",
      })
      expect(storedSteer?.runId).toBeNull()
      expect(storedSteer?.parts).toEqual([{ type: "text", text: "Steer 1" }])
      expect(storedSteer?.authorPrincipal).toEqual(alice)
      expect(storedSteer?.metadata).toEqual({
        timeZone: "America/New_York",
        locale: "en-US",
      })

      const remaining = await storage.agents.inbox.list({
        projectId: PROJECT_ID,
        threadId: thread.id,
      })
      expect(
        remaining.map((item) => ({ id: item.id, claimed: item.claimedBy !== undefined }))
      ).toEqual([{ id: "inb_2", claimed: false }])
    })

    // Removal proof: drop publishInboxRead from the in-process takeSteers, and the read never
    // reaches the stream; send takeSteers without `live.take()` over HTTP, and there it lands
    // before the chunk the runner streamed first.
    test("tells the stream what a step read, after what streamed before it, from what was stored", async () => {
      const { thread, say, turn, open, storage, published } = await seedConversation(claim)
      await say("msg_1", "user")
      const session = await open(await turn("run_1", "msg_1", { requestedBy: alice }))
      await storage.agents.inbox.enqueue({
        id: "inb_1",
        projectId: PROJECT_ID,
        threadId: thread.id,
        messageId: "msg_steer_1",
        authorPrincipal: alice,
        mode: "steer",
        parts: [{ type: "text", text: "Use the Q3 numbers" }],
        createdAt: new Date("2026-11-15T09:00:00.000Z"),
      })

      await session.events.publishUiChunk({
        run: session.run,
        chunkIndex: 0,
        chunk: { type: "text-delta", id: "t1", delta: "Q2 says" },
      })
      await session.inbox.takeSteers({ stepIndex: 1 })
      // Nothing more to read at the next boundary: nothing more to tell.
      await session.inbox.takeSteers({ stepIndex: 2 })
      session.close()

      expect(published.map((record) => record.method)).toEqual([
        "publishUiChunk",
        "publishInboxRead",
      ])
      expect(published[1]?.input).toMatchObject({
        run: { id: "run_1" },
        messages: [
          {
            id: "msg_steer_1",
            authorPrincipal: alice,
            parts: [{ type: "text", text: "Use the Q3 numbers" }],
            createdAt: "2026-11-15T09:00:00.000Z",
          },
        ],
      })
    })
  })
}
