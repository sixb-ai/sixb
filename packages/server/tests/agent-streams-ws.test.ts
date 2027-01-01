import { describe, expect, jest, spyOn, test } from "bun:test"
import {
  type AuthorizationContext,
  type Broker,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  type JsonValue,
  type Principal,
  SixbHost,
  type SixbHostOptions,
} from "@sixb/core"
import {
  AGENT_RUN_STREAM_SCHEMA_VERSION,
  type AgentRunStreamEvent,
} from "@sixb/core/agents/streams"
import {
  announceAgentApprovals,
  createBrokerStreamSink,
  createSubagentRunId,
  createSubagentThreadId,
} from "@sixb/core/internal/agents"
import {
  agentRunStreamDefinition,
  agentRunStreamId,
  publishAgentRunActivity,
} from "@sixb/core/internal/agents/streams"
import { emptyGrantIndex } from "@sixb/core/internal/authorization"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import type { AgentStorage } from "@sixb/core/storage"
import { createTestAgentExecution } from "@sixb/core/testing"
import {
  canAccessAgentRunStream,
  canAccessAgentThreadActivity,
  parseAgentStreamMessage,
} from "../src/routes/ws/agents"
import { SixbServer } from "../src/server"
import { createTestBrowserPolicy, nextWsMessage } from "./helpers"

const projectId = "agent-ws-test-project"
const runId = "agt_run_ws_1"
const threadId = "thr_ws_1"
// Guard proof: leave the heartbeat out; a computer that slept keeps listening to a dead connection.
const CONNECTED = { type: "connected", channel: "agents", heartbeatMs: 15_000 }

describe("parseAgentStreamMessage", () => {
  test("accepts the four message types and rejects invalid ones", () => {
    for (const message of [
      { type: "subscribe", runId, afterCursor: "1" },
      { type: "replay", runId, limit: 25 },
      { type: "unsubscribe", runId },
      { type: "subscribe.activity" },
    ]) {
      const parsed: unknown = parseAgentStreamMessage(message)
      expect(parsed).toEqual({ ok: true, data: message })
    }

    expect(parseAgentStreamMessage("subscribe")).toEqual({
      ok: false,
      error: "Message must be a JSON object.",
    })
    expect(parseAgentStreamMessage({ type: "subscribe" }).ok).toBe(false)
    expect(parseAgentStreamMessage({ type: "replay", runId, limit: 0 }).ok).toBe(false)
  })
})

describe("/ws/agents", () => {
  // Guard proof: drop the unanswered count from the heartbeat; each one keeps the socket from being
  // idle, so a computer that vanished keeps its socket and its subscription.
  test("closes the socket of a client that stopped answering, and no other", async () => {
    await withAgentWsServer(async ({ baseUrl }) => {
      const { host, hostname, port } = new URL(baseUrl)
      jest.useFakeTimers()
      let vanishedClosed = false
      // It opens a socket, then answers nothing, not even a ping.
      const vanished = await Bun.connect({
        hostname,
        port: Number(port),
        socket: {
          data() {},
          close() {
            vanishedClosed = true
          },
        },
      })
      const ws = new WebSocket(`ws://${host}/ws/agents`)
      const closed: number[] = []
      ws.onclose = (event) => closed.push(event.code)

      try {
        vanished.write(
          [
            "GET /ws/agents HTTP/1.1",
            `Host: ${host}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "\r\n",
          ].join("\r\n")
        )
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)

        for (let beat = 1; beat <= 12; beat += 1) {
          jest.advanceTimersByTime(CONNECTED.heartbeatMs)
          expect(await nextWsMessage(ws)).toEqual({ type: "heartbeat" })
          // Its pong goes up before the answer to what it asks next.
          ws.send(JSON.stringify({ type: "unsubscribe" }))
          expect(await nextWsMessage(ws)).toMatchObject({ type: "unsubscribed" })
          if (beat === 4) expect(vanishedClosed).toBe(false)
        }
        expect(vanishedClosed).toBe(true)
        expect(closed).toEqual([])
      } finally {
        jest.useRealTimers()
        ws.close()
        vanished.end()
      }
    })
  })

  test("streams project activity through one durable, visibility-filtered subscription", async () => {
    await withAgentWsServer(async ({ baseUrl, sixb }) => {
      await advanceDurableRun(sixb, { type: "agent.run.started", runId })
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)

      try {
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)
        ws.send(JSON.stringify({ type: "subscribe.activity" }))
        expect(await nextWsMessage(ws)).toEqual({ type: "subscribed.activity" })

        const run = await agentStorage(sixb).runs.getById({ projectId, id: runId })
        if (!run || run.kind !== "conversation") throw new Error("expected conversational run")
        await publishAgentRunActivity(sixb.broker, run)

        expect(await nextWsMessage(ws)).toMatchObject({
          type: "activity",
          event: {
            type: "agent.run.activity",
            runId,
            threadId,
            status: "running",
          },
        })
      } finally {
        ws.close()
      }
    })
  })

  // Guard proof: forward only `isAgentRunActivityEvent` records in `sendVisibleActivityRecords`;
  // the approval's change never reaches the thread's reader.
  test("streams a held call's changes to whoever reads its turn", async () => {
    await withAgentWsServer(async ({ baseUrl, sixb }) => {
      await advanceDurableRun(sixb, { type: "agent.run.started", runId })
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)

      try {
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)
        ws.send(JSON.stringify({ type: "subscribe.activity" }))
        expect(await nextWsMessage(ws)).toEqual({ type: "subscribed.activity" })

        await announceAgentApprovals(sixb.broker, [
          {
            id: "apr_1",
            projectId,
            threadId,
            runId,
            callerRunId: runId,
            requestedBy: { type: "user", id: "usr_owner" },
            mode: "manual",
            callKey: "act_1",
            call: { kind: "workflow", workflowId: "send", input: {}, workflowRunId: "act_1" },
            status: "pending",
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
          },
        ])

        expect(await nextWsMessage(ws)).toMatchObject({
          type: "activity",
          event: {
            type: "agent.approval.activity",
            approvalId: "apr_1",
            runId,
            threadId,
            status: "pending",
            hasOutcome: false,
          },
        })
      } finally {
        ws.close()
      }
    })
  })

  test("replays retained records, streams live records, and unsubscribes", async () => {
    await withAgentWsServer(async ({ baseUrl, sixb }) => {
      const [started] = await appendAgentStreamRecord(sixb, {
        type: "agent.run.started",
        runId,
      })
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)

      try {
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)
        ws.send(JSON.stringify({ type: "subscribe", runId }))

        expect(await nextWsMessage(ws)).toEqual({
          type: "subscribed",
          runId,
          afterCursor: null,
        })
        const replay = await nextWsMessage(ws)
        expect(replay).toMatchObject({
          type: "record",
          record: { cursor: started?.cursor, name: "agent.run.started" },
        })
        expect(replay).not.toHaveProperty("record.payload.agentId")
        const snapshot = await nextWsMessage(ws)
        expect(snapshot).toMatchObject({
          type: "run.snapshot",
          run: { id: runId, status: "running", attempt: 1 },
        })
        expect(snapshot).not.toHaveProperty("run.agentId")

        const [chunk] = await appendAgentStreamRecord(sixb, {
          type: "agent.ui.chunk",
          runId,
          chunkIndex: 0,
        })
        const live = await nextWsMessage(ws)
        expect(live).toMatchObject({
          type: "record",
          record: { cursor: chunk?.cursor, name: "agent.ui.chunk" },
        })
        expect(live).not.toHaveProperty("record.payload.agentId")

        ws.send(JSON.stringify({ type: "unsubscribe" }))
        expect(await nextWsMessage(ws)).toEqual({ type: "unsubscribed", runId })

        await appendAgentStreamRecord(sixb, { type: "agent.run.finished", runId })
        await expectNothingSent(ws)
      } finally {
        ws.close()
      }
    })
  })

  // A broker in the process's memory, with the worker in another process, carries nothing either.
  // Reproduce: drop `watch.start(run)` in `ws/agents.ts`; the reader waits for an answer forever.
  test("says a run started and ended when no broker carries its stream", async () => {
    const broker = new InMemoryBroker()
    const down = async () => {
      throw new Error("broker down")
    }
    broker.ensureStream = down
    const errors = spyOn(console, "error").mockImplementation(() => undefined)

    await withAgentWsServer({ broker }, async ({ baseUrl, sixb }) => {
      await queueDurableRun(sixb, runId)
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)

      try {
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)
        jest.useFakeTimers()
        ws.send(JSON.stringify({ type: "subscribe", runId }))
        expect(await nextWsMessage(ws)).toEqual({ type: "subscribed", runId, afterCursor: null })
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "run.snapshot",
          run: { status: "queued" },
        })

        await advanceDurableRun(sixb, { type: "agent.run.started", runId })
        jest.advanceTimersByTime(2_000)
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "run.snapshot",
          run: { status: "running" },
        })

        await advanceDurableRun(sixb, { type: "agent.run.finished", runId })
        jest.advanceTimersByTime(2_000)
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "run.snapshot",
          run: { status: "succeeded" },
        })
      } finally {
        jest.useRealTimers()
        ws.close()
      }
    })
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("cannot be followed live"),
      expect.any(Error)
    )
    errors.mockRestore()
  })

  // Reproduce: send `{ type: "subscribed.activity" }` whatever the broker; the app never reads the
  // lists again, and a thread answered by a worker elsewhere stays as it was.
  test("says the activity feed is partial when other processes cannot reach it", async () => {
    const subscribed = async (options: AgentWsServerOptions) => {
      let message: Record<string, unknown> = {}
      await withAgentWsServer(options, async ({ baseUrl }) => {
        const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)
        try {
          await nextWsMessage(ws)
          ws.send(JSON.stringify({ type: "subscribe.activity" }))
          message = await nextWsMessage(ws)
        } finally {
          ws.close()
        }
      })
      return message
    }
    const shared = Object.assign(new InMemoryBroker(), { scope: "shared" as const })

    expect(await subscribed({ otherProcesses: true })).toEqual({
      type: "subscribed.activity",
      partial: true,
    })
    expect(await subscribed({ otherProcesses: true, broker: shared })).toEqual({
      type: "subscribed.activity",
    })
  })

  test("streams a durable queued snapshot before the worker starts", async () => {
    await withAgentWsServer(async ({ baseUrl, sixb }) => {
      await queueDurableRun(sixb, runId)
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)

      try {
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)
        ws.send(JSON.stringify({ type: "subscribe", runId }))
        expect(await nextWsMessage(ws)).toEqual({
          type: "subscribed",
          runId,
          afterCursor: null,
        })
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "run.snapshot",
          run: { id: runId, status: "queued", attempt: 0 },
        })
        await expectNothingSent(ws)
      } finally {
        ws.close()
      }
    })
  })

  test("replays records without creating a live subscription", async () => {
    await withAgentWsServer(async ({ baseUrl, sixb }) => {
      const [started] = await appendAgentStreamRecord(sixb, {
        type: "agent.run.started",
        runId: "agt_run_ws_replay",
      })
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)

      try {
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)
        ws.send(JSON.stringify({ type: "replay", runId: "agt_run_ws_replay" }))

        expect(await nextWsMessage(ws)).toMatchObject({
          type: "record",
          record: { cursor: started?.cursor, name: "agent.run.started" },
        })
        expect(await nextWsMessage(ws)).toEqual({
          type: "replayed",
          runId: "agt_run_ws_replay",
          afterCursor: started?.cursor,
          count: 1,
        })
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "run.snapshot",
          run: { id: "agt_run_ws_replay", status: "running", attempt: 1 },
        })

        await appendAgentStreamRecord(sixb, {
          type: "agent.run.finished",
          runId: "agt_run_ws_replay",
        })
        await expectNothingSent(ws)
      } finally {
        ws.close()
      }
    })
  })

  test("resumes from an afterCursor", async () => {
    await withAgentWsServer(async ({ baseUrl, sixb }) => {
      const [started] = await appendAgentStreamRecord(sixb, {
        type: "agent.run.started",
        runId: "agt_run_ws_cursor",
      })
      const [finished] = await appendAgentStreamRecord(sixb, {
        type: "agent.run.finished",
        runId: "agt_run_ws_cursor",
      })
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)

      try {
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)
        ws.send(
          JSON.stringify({
            type: "subscribe",
            runId: "agt_run_ws_cursor",
            afterCursor: started?.cursor,
          })
        )

        expect(await nextWsMessage(ws)).toEqual({
          type: "subscribed",
          runId: "agt_run_ws_cursor",
          afterCursor: started?.cursor,
        })
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "record",
          record: { cursor: finished?.cursor, name: "agent.run.finished" },
        })
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "run.snapshot",
          run: { id: "agt_run_ws_cursor", status: "succeeded", attempt: 1 },
        })
      } finally {
        ws.close()
      }
    })
  })

  test("requires authentication when auth is enabled", async () => {
    await withAgentWsServer({ auth: true }, async ({ baseUrl }) => {
      await expectWebSocketRejected(`${baseUrl.replace("http://", "ws://")}/ws/agents`)
    })
  })
})

describe("canAccessAgentRunStream", () => {
  test("allows owners and rejects other principals and unknown runs", async () => {
    const sixb = createSixbInstance({
      id: projectId,
      ontology: [],
      broker: new InMemoryBroker(),
      storage: new InMemoryStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      auth: { id: "test", kind: "dev" },
    })
    const owner: Principal = { type: "user", id: "usr_owner" }
    const agents = agentStorage(sixb)
    await agents.threads.create({
      id: threadId,
      projectId,
      ownerPrincipal: owner,
    })
    const executionId = await createTestAgentExecution(sixb.storage, {
      projectId,
      runId,
    })
    await agents.runs.create({
      id: runId,
      projectId,
      executionId,
      threadId,
      triggerMessageId: "msg_ws_1",
      spec: { model: { provider: "test", modelId: "test-model" } },
    })

    await expect(
      canAccessAgentRunStream(requestSdk(sixb, authz(owner, true)), runId)
    ).resolves.toEqual({
      ok: true,
    })
    await expect(canAccessAgentRunStream(requestSdk(sixb, authz(owner)), runId)).resolves.toEqual({
      ok: false,
      message: "Agent run not found.",
    })
    await expect(
      canAccessAgentRunStream(
        requestSdk(sixb, authz({ type: "user", id: "usr_other" }, true)),
        runId
      )
    ).resolves.toEqual({ ok: false, message: "Agent run not found." })
    await expect(
      canAccessAgentRunStream(requestSdk(sixb, authz(owner, true)), "agt_run_missing")
    ).resolves.toEqual({ ok: false, message: "Agent run not found." })
  })
})

describe("a shared thread's live stream", () => {
  // Guard proof: return null for "participant" in createAgentThreadAccessRule; the participant
  // then cannot subscribe to the run or see its activity.
  test("a participant follows its runs and activity until they leave", async () => {
    const sixb = createSixbInstance({
      id: projectId,
      ontology: [],
      broker: new InMemoryBroker(),
      storage: new InMemoryStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      auth: { id: "test", kind: "dev" },
    })
    const owner: Principal = { type: "user", id: "usr_owner" }
    const participant = { type: "user", id: "usr_participant" } as const
    const agents = agentStorage(sixb)
    await agents.threads.create({ id: threadId, projectId, ownerPrincipal: owner })
    await agents.threads.addParticipants({
      projectId,
      threadId,
      principals: [participant],
      addedBy: owner,
      maxParticipants: 50,
    })
    await advanceDurableRun(sixb, { type: "agent.run.started", runId })
    const event = {
      schemaVersion: 1 as const,
      type: "agent.run.activity" as const,
      projectId,
      runId,
      threadId,
      status: "running" as const,
      attempt: 1,
      occurredAt: "2026-01-01T00:00:00.000Z",
    }
    const asParticipant = () => requestSdk(sixb, authz(participant, true))
    const asOther = () => requestSdk(sixb, authz({ type: "user", id: "usr_other" }, true))

    await expect(canAccessAgentRunStream(asParticipant(), runId)).resolves.toEqual({ ok: true })
    await expect(canAccessAgentThreadActivity(asParticipant(), event)).resolves.toBe(true)
    await expect(canAccessAgentRunStream(asOther(), runId)).resolves.toEqual({
      ok: false,
      message: "Agent run not found.",
    })
    await expect(canAccessAgentThreadActivity(asOther(), event)).resolves.toBe(false)

    await agents.threads.removeParticipant({ projectId, threadId, principal: participant })
    await expect(canAccessAgentRunStream(asParticipant(), runId)).resolves.toMatchObject({
      ok: false,
    })
    await expect(canAccessAgentThreadActivity(asParticipant(), event)).resolves.toBe(false)
  })
})

describe("a sub-agent's live stream", () => {
  // Guard proof: refuse a sub-agent's run in runs.getById, as for turns only; the subscription
  // then ends on "Agent run not found." instead of the run's snapshot.
  test("starts with its run's snapshot, read through its thread, then streams its run", async () => {
    await withAgentWsServer(async ({ baseUrl, sixb }) => {
      await advanceDurableRun(sixb, { type: "agent.run.started", runId })
      const childId = await spawnStartedChild(sixb)
      const [started] = await appendChildRecord(sixb, childId, {
        type: "agent.run.started",
        modelId: "test-model",
      })
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)

      try {
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)
        ws.send(JSON.stringify({ type: "subscribe", runId: childId }))

        expect(await nextWsMessage(ws)).toEqual({
          type: "subscribed",
          runId: childId,
          afterCursor: null,
        })
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "record",
          record: { cursor: started?.cursor, payload: { runId: childId, parentRunId: runId } },
        })
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "run.snapshot",
          run: {
            id: childId,
            kind: "subagent",
            parentRunId: runId,
            threadId: createSubagentThreadId(runId, "research"),
            status: "running",
            streamId: agentRunStreamId(childId),
          },
        })

        const [chunk] = await appendChildRecord(sixb, childId, {
          type: "agent.ui.chunk",
          chunkIndex: 0,
          chunk: { type: "text-delta", textDelta: "hello" },
        })
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "record",
          record: { cursor: chunk?.cursor, name: "agent.ui.chunk" },
        })
      } finally {
        ws.close()
      }
    })
  })
})

describe("a turn opened late", () => {
  test("reads the finished steps first, then the live records they do not cover", async () => {
    await withAgentWsServer(async ({ baseUrl, sixb }) => {
      const lateRunId = "agt_run_ws_late"
      await advanceDurableRun(sixb, { type: "agent.run.started", runId: lateRunId })
      const run = await agentStorage(sixb).runs.getById({ projectId, id: lateRunId })
      if (!run) throw new Error("expected the run")
      const sink = createBrokerStreamSink({ broker: sixb.broker, projectId, deltaWindowMs: 0 })

      // Three steps of 2,500 deltas: more than the live stream keeps.
      const expected: string[] = []
      let chunkIndex = 0
      for (let step = 0; step < 3; step += 1) {
        await sink.publishUiChunk({ run, chunkIndex: chunkIndex++, chunk: { type: "start-step" } })
        for (let index = 0; index < 2_500; index += 1) {
          const delta = `${step}.${index} `
          expected.push(delta)
          await sink.publishUiChunk({
            run,
            chunkIndex: chunkIndex++,
            chunk: { type: "text-delta", id: "text", delta },
          })
        }
      }

      // What it published, told once in the part of the stream that is gone.
      const owner = { type: "user", id: "user-1" } as const
      await sixb.storage.artifacts?.create({
        projectId,
        id: "art_review0001",
        kind: "document",
        owner,
        turnRunId: lateRunId,
        version: {
          title: "Q3 review",
          entry: "document.md",
          files: [],
          outline: { kind: "document", headings: [] },
          references: [],
          author: owner,
          updatedAt: new Date("2026-12-29T09:00:00.000Z"),
        },
      })

      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)
      try {
        expect(await nextWsMessage(ws)).toEqual(CONNECTED)
        // The broker hands a long backlog over in pages: read until the newest chunk arrives.
        const lastChunkIndex = chunkIndex - 1
        const messages = collectUntil(
          ws,
          (message) =>
            message.type === "record" &&
            (message.record as { payload: { chunkIndex?: number } }).payload.chunkIndex ===
              lastChunkIndex
        )
        ws.send(JSON.stringify({ type: "subscribe", runId: lateRunId }))
        const [subscribed, steps, ...rest] = await messages

        expect(subscribed).toEqual({ type: "subscribed", runId: lateRunId, afterCursor: null })
        expect(steps).toMatchObject({
          type: "run.steps",
          event: {
            type: "agent.ui.steps",
            runId: lateRunId,
            attempt: 1,
            throughChunkIndex: 5_001,
            artifacts: [{ artifactId: "art_review0001", title: "Q3 review", created: true }],
          },
        })
        const records = rest.filter((message) => message.type === "record")
        const live = records.map(
          (message) => (message.record as { payload: AgentRunStreamEvent }).payload
        )
        // Only the current step streams: none of the chunks the steps hold is sent again.
        expect(live).toHaveLength(2_501)
        expect(
          live.every((event) => event.type === "agent.ui.chunk" && event.chunkIndex > 5_001)
        ).toBe(true)

        const chunks = [
          ...((steps?.event as { chunks: { type: string; delta?: string }[] }).chunks ?? []),
          ...live.flatMap((event) => (event.type === "agent.ui.chunk" ? [event.chunk] : [])),
        ]
        const text = chunks
          .map((chunk) => (chunk.type === "text-delta" ? chunk.delta : ""))
          .join("")
        expect(text).toBe(expected.join(""))

        // A reader back at its place in the stream resumes from it: it has the steps already.
        const lastCursor = (records.at(-1)?.record as { cursor: string }).cursor
        const resumed = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/agents`)
        try {
          expect(await nextWsMessage(resumed)).toEqual(CONNECTED)
          const resumedMessages = collectUntil(
            resumed,
            (message) => message.type === "run.snapshot"
          )
          resumed.send(
            JSON.stringify({ type: "subscribe", runId: lateRunId, afterCursor: lastCursor })
          )
          expect((await resumedMessages).map((message) => message.type)).toEqual([
            "subscribed",
            "run.snapshot",
          ])
        } finally {
          resumed.close()
        }
      } finally {
        ws.close()
      }
    })
  })
})

describe("canAccessAgentThreadActivity", () => {
  test("filters project activity by durable run, thread, project, and owner", async () => {
    const sixb = createSixbInstance({
      id: projectId,
      ontology: [],
      broker: new InMemoryBroker(),
      storage: new InMemoryStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      auth: { id: "test", kind: "dev" },
    })
    const owner: Principal = { type: "user", id: "usr_owner" }
    await agentStorage(sixb).threads.create({
      id: threadId,
      projectId,
      ownerPrincipal: owner,
    })
    await advanceDurableRun(sixb, { type: "agent.run.started", runId })
    const event = {
      schemaVersion: 1 as const,
      type: "agent.run.activity" as const,
      projectId,
      runId,
      threadId,
      status: "running" as const,
      attempt: 1,
      occurredAt: "2026-01-01T00:00:00.000Z",
    }

    await expect(
      canAccessAgentThreadActivity(requestSdk(sixb, authz(owner, true)), event)
    ).resolves.toBe(true)
    await expect(
      canAccessAgentThreadActivity(
        requestSdk(sixb, authz({ type: "user", id: "usr_other" }, true)),
        event
      )
    ).resolves.toBe(false)
    await expect(canAccessAgentThreadActivity(requestSdk(sixb, authz(owner)), event)).resolves.toBe(
      false
    )
    // Regression proof: authorizing solely by thread accepts the forged run/project below.
    for (const mismatch of [
      { runId: "unknown-run" },
      { threadId: "other-thread" },
      { projectId: "other-project" },
    ]) {
      await expect(
        canAccessAgentThreadActivity(requestSdk(sixb, authz(owner, true)), {
          ...event,
          ...mismatch,
        })
      ).resolves.toBe(false)
    }

    // Guard proof: read a move as a run's activity in canAccessAgentThreadActivity; a thread's move
    // is refused to its owner, whose other windows keep showing where it no longer runs.
    const moved = {
      schemaVersion: event.schemaVersion,
      type: "agent.thread.moved",
      projectId,
      ownerPrincipal: owner,
      threadId,
      occurredAt: event.occurredAt,
    } as const
    await expect(canAccessAgentThreadActivity(requestSdk(sixb, authz(owner)), moved)).resolves.toBe(
      true
    )
    await expect(
      canAccessAgentThreadActivity(
        requestSdk(sixb, authz({ type: "user", id: "usr_other" })),
        moved
      )
    ).resolves.toBe(false)
  })
})

/** A child the started turn spawned into its own thread, at work. */
async function spawnStartedChild(sixb: SixbHost): Promise<string> {
  const agents = agentStorage(sixb)
  const turn = await agents.runs.getById({ projectId, id: runId })
  if (!turn) throw new Error("expected the turn")

  const childId = createSubagentRunId(runId, "research")
  const executionId = await createTestAgentExecution(sixb.storage, {
    projectId,
    runId: childId,
    sourceExecutionId: turn.executionId,
  })
  await agents.runs.createSubagent({
    projectId,
    id: childId,
    executionId,
    parentRunId: runId,
    parentExecutionToken: `exec_${runId}`,
    spawnKey: "research",
    spec: {
      model: { provider: "test", modelId: "test-model" },
      task: "Research the issue.",
      toolNames: [],
    },
    thread: { id: createSubagentThreadId(runId, "research"), create: true },
    trigger: { id: `task_${childId}`, parts: [{ type: "text", text: "Research the issue." }] },
    maxActiveChildren: 4,
  })
  await agents.runs.start({
    projectId,
    id: childId,
    execution: { token: `exec_${childId}`, leaseExpiresAt: new Date(Date.now() + 60_000) },
  })
  return childId
}

/** A record of the child's stream, with the lineage a child's records carry. */
async function appendChildRecord(
  sixb: SixbHost,
  childId: string,
  event:
    | { readonly type: "agent.run.started"; readonly modelId: string }
    | {
        readonly type: "agent.ui.chunk"
        readonly chunkIndex: number
        readonly chunk: { readonly type: "text-delta"; readonly textDelta: string }
      }
) {
  await sixb.broker.ensureStream({ projectId, stream: agentRunStreamDefinition(childId) })
  const payload = {
    schemaVersion: AGENT_RUN_STREAM_SCHEMA_VERSION,
    projectId,
    runId: childId,
    parentRunId: runId,
    attempt: 1,
    occurredAt: "2026-06-27T16:00:00.000Z",
    ...event,
  }
  return sixb.broker.append({
    projectId,
    streamId: agentRunStreamId(childId),
    records: [{ name: event.type, key: childId, payload: payload as unknown as JsonValue }],
  })
}

function requestSdk(sixb: SixbHost, authorization: AuthorizationContext) {
  return bindRequestExecution(sixb, {
    request: new Request("http://localhost/ws/agents", {
      headers: { "x-request-id": "req_agent_stream_test" },
    }),
    authorization: { type: "principal", context: authorization },
  })
}

function createSixbInstance(options: SixbHostOptions): SixbHost {
  return new SixbHost(options)
}

interface AgentWsServerOptions {
  readonly auth?: boolean
  readonly broker?: Broker
  readonly otherProcesses?: boolean
}

async function withAgentWsServer(
  run: (context: { baseUrl: string; sixb: SixbHost }) => Promise<void>
): Promise<void>
async function withAgentWsServer(
  options: AgentWsServerOptions,
  run: (context: { baseUrl: string; sixb: SixbHost }) => Promise<void>
): Promise<void>
async function withAgentWsServer(
  optionsOrRun:
    AgentWsServerOptions | ((context: { baseUrl: string; sixb: SixbHost }) => Promise<void>),
  maybeRun?: (context: { baseUrl: string; sixb: SixbHost }) => Promise<void>
): Promise<void> {
  const options = typeof optionsOrRun === "function" ? {} : optionsOrRun
  const run = typeof optionsOrRun === "function" ? optionsOrRun : maybeRun
  if (!run) {
    throw new Error("withAgentWsServer requires a run callback")
  }

  const sixb = createSixbInstance({
    id: projectId,
    ontology: [],
    broker: options.broker,
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    ...(options.auth ? { auth: { id: "test", kind: "dev" as const } } : {}),
  })
  const server = new SixbServer({
    host: sixb,
    hostname: "127.0.0.1",
    port: 0,
    quiet: true,
    browser: createTestBrowserPolicy(),
    otherProcesses: options.otherProcesses,
  })

  await server.start()
  try {
    await run({ baseUrl: `http://127.0.0.1:${server.getPort()}`, sixb })
  } finally {
    await server.stop()
  }
}

async function appendAgentStreamRecord(
  sixb: SixbHost,
  input:
    | { readonly type: "agent.run.started"; readonly runId: string }
    | { readonly type: "agent.ui.chunk"; readonly runId: string; readonly chunkIndex: number }
    | { readonly type: "agent.run.finished"; readonly runId: string }
) {
  await advanceDurableRun(sixb, input)
  await sixb.broker.ensureStream({
    projectId: sixb.id,
    stream: agentRunStreamDefinition(input.runId),
  })

  const payload = agentStreamPayload(input)
  return sixb.broker.append({
    projectId: sixb.id,
    streamId: agentRunStreamId(input.runId),
    records: [
      {
        name: payload.type,
        key: input.runId,
        payload: payload as unknown as JsonValue,
      },
    ],
  })
}

async function queueDurableRun(sixb: SixbHost, id: string): Promise<void> {
  const agents = agentStorage(sixb)
  await agents.threads.create({
    id: threadId,
    projectId,
    ownerPrincipal: { type: "system", id: "system" },
  })
  await agents.runs.create({
    id,
    projectId,
    executionId: await createTestAgentExecution(sixb.storage, { projectId, runId: id }),
    threadId,
    triggerMessageId: "msg_queued",
    spec: { model: { provider: "test", modelId: "test-model" } },
  })
}

async function advanceDurableRun(
  sixb: SixbHost,
  input:
    | { readonly type: "agent.run.started"; readonly runId: string }
    | { readonly type: "agent.ui.chunk"; readonly runId: string; readonly chunkIndex: number }
    | { readonly type: "agent.run.finished"; readonly runId: string }
): Promise<void> {
  const agents = agentStorage(sixb)
  const existingThread = await agents.threads.getById({ projectId, id: threadId })
  if (!existingThread) {
    await agents.threads.create({
      id: threadId,
      projectId,
      ownerPrincipal: { type: "system", id: "system" },
    })
  }

  let run = await agents.runs.getById({ projectId, id: input.runId })
  const executionToken = `exec_${input.runId}`
  if (!run) {
    const executionId = await createTestAgentExecution(sixb.storage, {
      projectId,
      runId: input.runId,
    })
    run = await agents.runs.create({
      id: input.runId,
      projectId,
      executionId,
      threadId,
      triggerMessageId: `msg_${input.runId}`,
      spec: { model: { provider: "test", modelId: "test-model" } },
    })
  }
  if (run.status === "queued") {
    run = await agents.runs.start({
      id: run.id,
      projectId,
      execution: {
        token: executionToken,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
      modelId: "test-model",
    })
  }
  if (input.type === "agent.run.finished" && run.status === "running") {
    await agents.runs.finish({
      id: run.id,
      projectId,
      executionToken,
      status: "succeeded",
      finishReason: "stop",
    })
  }
}

function agentStreamPayload(
  input:
    | { readonly type: "agent.run.started"; readonly runId: string }
    | { readonly type: "agent.ui.chunk"; readonly runId: string; readonly chunkIndex: number }
    | { readonly type: "agent.run.finished"; readonly runId: string }
): AgentRunStreamEvent {
  const base = {
    schemaVersion: AGENT_RUN_STREAM_SCHEMA_VERSION,
    projectId,
    runId: input.runId,
    threadId,
    attempt: 1,
    occurredAt: "2026-06-27T16:00:00.000Z",
  }

  switch (input.type) {
    case "agent.run.started":
      return { ...base, type: "agent.run.started", modelId: "test-model" }
    case "agent.ui.chunk":
      return {
        ...base,
        type: "agent.ui.chunk",
        chunkIndex: input.chunkIndex,
        chunk: { type: "text-delta", id: "text", delta: "hello" },
      }
    case "agent.run.finished":
      return { ...base, type: "agent.run.finished", status: "succeeded", finishReason: "stop" }
  }
}

/** Every message until one matches, that one included. */
function collectUntil(
  ws: WebSocket,
  done: (message: Record<string, unknown>) => boolean,
  timeoutMs = 10_000
): Promise<Record<string, unknown>[]> {
  return new Promise((resolvePromise, reject) => {
    const messages: Record<string, unknown>[] = []
    const timeout = setTimeout(() => {
      ws.removeEventListener("message", onMessage)
      reject(new Error(`Timed out after ${messages.length} websocket messages`))
    }, timeoutMs)
    const onMessage = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as Record<string, unknown>
      messages.push(message)
      if (!done(message)) return
      clearTimeout(timeout)
      ws.removeEventListener("message", onMessage)
      resolvePromise(messages)
    }
    ws.addEventListener("message", onMessage)
  })
}

/**
 * Run records are sent as they are appended, and the socket answers messages in order, so a
 * record pushed before this call arrives ahead of the reply to the message sent here.
 */
async function expectNothingSent(ws: WebSocket): Promise<void> {
  ws.send("not json")
  expect(await nextWsMessage(ws)).toEqual({
    type: "error",
    message: "Message must be a JSON object.",
  })
}

async function expectWebSocketRejected(url: string): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const ws = new WebSocket(url)
    const timeout = setTimeout(() => {
      cleanup()
      ws.close()
      reject(new Error("Timed out waiting for websocket rejection"))
    }, 3000)

    const onMessage = (event: MessageEvent) => {
      cleanup()
      ws.close()
      reject(new Error(`Unexpected websocket message: ${String(event.data)}`))
    }
    const onOpen = () => {
      // A denied upgrade may still emit close after open depending on the runtime.
    }
    const onClose = () => {
      cleanup()
      resolvePromise()
    }
    const onError = () => {
      cleanup()
      resolvePromise()
    }
    const cleanup = () => {
      clearTimeout(timeout)
      ws.removeEventListener("message", onMessage)
      ws.removeEventListener("open", onOpen)
      ws.removeEventListener("close", onClose)
      ws.removeEventListener("error", onError)
    }

    ws.addEventListener("message", onMessage)
    ws.addEventListener("open", onOpen)
    ws.addEventListener("close", onClose)
    ws.addEventListener("error", onError)
  })
}

function authz(principal: Principal, canRunAgent = false): AuthorizationContext {
  return {
    principal,
    groupIds: [],
    roleIds: [],
    grants: { ...emptyGrantIndex(), "run:agent": canRunAgent },
  }
}

function agentStorage(sixb: SixbHost): AgentStorage {
  if (!sixb.storage.agents) {
    throw new Error("Expected test Sixb instance to include agent storage")
  }

  return sixb.storage.agents
}
