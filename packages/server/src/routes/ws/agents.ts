import { principalsEqual, type SixbHostView } from "@sixb/core"
import type { AgentRunStepsEvent } from "@sixb/core/agents/streams"
import {
  AGENT_ACTIVITY_STREAM_ID,
  type AgentActivityEvent,
  isAgentActivityEvent,
} from "@sixb/core/agents/streams"
import { BrokerCursorExpiredError, type BrokerRecord } from "@sixb/core/broker"
import { readTurnArtifacts } from "@sixb/core/internal/agents"
import {
  agentActivityStreamDefinition,
  agentRunStreamDefinition,
  agentRunStreamId,
  coveredBySteps,
  readAgentRunSteps,
} from "@sixb/core/internal/agents/streams"
import type { Sixb } from "@sixb/core/internal/request-execution"
import type { Principal } from "@sixb/core/storage"
import type { Elysia } from "elysia"
import { z } from "zod"
import { requestActor } from "../../auth/scope"
import type { SixbServer } from "../../server"
import { decodeWsMessage, safeSend, wsRequestSixb, wsStateKey } from "../../utils/ws"
import { serializeAgentRun } from "../agents"
import { AgentRunWatch } from "./agent-run-watch"

interface AgentStreamSubscriptionState {
  channel: "run" | "activity" | null
  runId: string | null
  unsubscribe: (() => void) | null
}

/**
 * How often an open socket says it is alive, whatever else it sends: a client reconnects one that
 * went silent, such as after its computer slept.
 */
const HEARTBEAT_MS = 15_000

/**
 * Heartbeats a client may leave unanswered before its socket is closed: about two minutes, as long
 * as Bun keeps an idle one, which a socket with heartbeats never is.
 */
const UNANSWERED_HEARTBEATS = 8

interface Heartbeat {
  readonly timer: ReturnType<typeof setInterval>
  unanswered: number
}

const SubscribeSchema = z.object({
  type: z.literal("subscribe"),
  runId: z.string().min(1),
  afterCursor: z.string().min(1).optional(),
})

const SubscribeActivitySchema = z.object({
  type: z.literal("subscribe.activity"),
})

const ReplaySchema = z.object({
  type: z.literal("replay"),
  runId: z.string().min(1),
  afterCursor: z.string().min(1).optional(),
  limit: z.number().int().positive().max(500).optional(),
})

const UnsubscribeSchema = z.object({
  type: z.literal("unsubscribe"),
  runId: z.string().min(1).optional(),
})

const AgentStreamMessageSchema = z.union([
  SubscribeSchema,
  SubscribeActivitySchema,
  ReplaySchema,
  UnsubscribeSchema,
])

type SubscribeMessage = z.infer<typeof SubscribeSchema>
type ReplayMessage = z.infer<typeof ReplaySchema>
type UnsubscribeMessage = z.infer<typeof UnsubscribeSchema>

export function parseAgentStreamMessage(payload: unknown):
  | {
      ok: true
      data: z.infer<typeof AgentStreamMessageSchema>
    }
  | {
      ok: false
      error: string
    } {
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "Message must be a JSON object." }
  }

  const parsed = AgentStreamMessageSchema.safeParse(payload)
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid websocket message.",
    }
  }

  return { ok: true, data: parsed.data }
}

/**
 * A run's stream reaches whoever reads its thread: a turn's conversation, or a sub-agent's, which
 * is read through its conversation. Either starts with the run's snapshot.
 */
export async function canAccessAgentRunStream(
  sixb: Sixb,
  runId: string
): Promise<{ ok: true } | { ok: false; message: string }> {
  const run = await sixb.agent.runs.getById(runId)
  if (!run) {
    return { ok: false, message: "Agent run not found." }
  }
  return { ok: true }
}

/**
 * A run's or an approval's activity reaches whoever reads the turn it belongs to; a computer
 * session's, or a thread's move, its owner alone.
 */
export async function canAccessAgentThreadActivity(
  sixb: Sixb,
  event: AgentActivityEvent
): Promise<boolean> {
  if (event.type === "agent.computer.activity" || event.type === "agent.thread.moved") {
    return principalsEqual(event.ownerPrincipal as Principal, requestActor(sixb))
  }
  const run = await sixb.agent.runs.getById(event.runId)
  return run?.projectId === event.projectId && run.threadId === event.threadId
}

export function registerAgentStreamRoutes(app: Elysia, server: SixbServer) {
  const states = new WeakMap<object, AgentStreamSubscriptionState>()
  const heartbeats = new WeakMap<object, Heartbeat>()

  return app.ws("/ws/agents", {
    open(ws) {
      states.set(wsStateKey(ws), { channel: null, runId: null, unsubscribe: null })
      safeSend(ws, { type: "connected", channel: "agents", heartbeatMs: HEARTBEAT_MS })
      const beat = () => {
        if (heartbeat.unanswered === UNANSWERED_HEARTBEATS) return ws.terminate()

        heartbeat.unanswered += 1
        safeSend(ws, { type: "heartbeat" })
        // Only a ping is answered by every client, whatever its version.
        ws.ping()
      }
      const heartbeat: Heartbeat = { timer: setInterval(beat, HEARTBEAT_MS), unanswered: 0 }
      heartbeats.set(wsStateKey(ws), heartbeat)
    },

    pong(ws) {
      const heartbeat = heartbeats.get(wsStateKey(ws))
      if (heartbeat) heartbeat.unanswered = 0
    },

    async message(ws, message) {
      const decoded = await decodeWsMessage(message)
      const parsed = parseAgentStreamMessage(decoded)
      if (!parsed.ok) {
        safeSend(ws, { type: "error", message: parsed.error })
        return
      }

      if (parsed.data.type === "unsubscribe") {
        unsubscribeAgentStream(states, ws, parsed.data)
        return
      }

      if (parsed.data.type === "replay") {
        await replayAgentStream(server, ws, parsed.data)
        return
      }

      if (parsed.data.type === "subscribe.activity") {
        await subscribeAgentActivity(states, server, ws)
        return
      }

      await subscribeAgentStream(states, server, ws, parsed.data)
    },

    close(ws) {
      clearInterval(heartbeats.get(wsStateKey(ws))?.timer)
      heartbeats.delete(wsStateKey(ws))
      stopSubscription(states.get(wsStateKey(ws)))
      states.delete(wsStateKey(ws))
    },
  })
}

async function subscribeAgentStream(
  states: WeakMap<object, AgentStreamSubscriptionState>,
  server: SixbServer,
  ws: { send: (message: string) => void },
  message: SubscribeMessage
): Promise<void> {
  const host = server.getHost()
  const sixb = wsRequestSixb(ws)
  if (!sixb) {
    safeSend(ws, { type: "error", message: "Execution scope is not available." })
    return
  }
  const access = await canAccessAgentRunStream(sixb, message.runId)
  if (!access.ok) {
    safeSend(ws, { type: "error", message: access.message })
    return
  }

  const state = states.get(wsStateKey(ws)) ?? {
    channel: null,
    runId: null,
    unsubscribe: null,
  }
  stopSubscription(state)
  states.set(wsStateKey(ws), state)

  const buffered: BrokerRecord[] = []
  let live = false
  // The finished steps sent first, whose live chunks this reader then skips.
  let steps: AgentRunStepsEvent | null = null
  const send = (records: readonly BrokerRecord[]): void => {
    const current = steps
    sendRecords(
      ws,
      current ? records.filter((record) => !coveredBySteps(current, record.payload)) : records
    )
  }
  const watch = new AgentRunWatch({
    read: async () => {
      const run = await sixb.agent.runs.getById(message.runId)
      return run ? serializeAgentRun(run) : null
    },
    onChange: (run) => safeSend(ws, { type: "run.snapshot", run }),
  })
  const receive = (records: readonly BrokerRecord[]): void => {
    watch.heard()
    if (!live) {
      buffered.push(...records)
      return
    }
    send(records)
  }

  const followed = await followRunStream(host, message, receive)
  const { resumedFromEarliest } = followed
  state.unsubscribe = () => {
    followed.unsubscribe()
    watch.stop()
  }
  // The socket closed meanwhile: nothing else will end the subscription.
  if (states.get(wsStateKey(ws)) !== state) {
    stopSubscription(state)
    return
  }

  state.channel = "run"
  state.runId = message.runId

  safeSend(ws, {
    type: "subscribed",
    runId: message.runId,
    afterCursor: resumedFromEarliest ? null : (message.afterCursor ?? null),
  })
  // A reader without its place in the stream, opening the turn or back after its place was
  // dropped, reads the finished steps first: the live stream keeps only its newest records, and a
  // long turn outgrows it.
  if (message.afterCursor === undefined || resumedFromEarliest) {
    steps = await readRunSteps(server, sixb, message.runId)
    if (steps) safeSend(ws, { type: "run.steps", event: steps })
  }
  send(buffered.splice(0))
  const run = await sendRunSnapshot(sixb, ws, message.runId)
  if (!run) {
    stopSubscription(state)
    return
  }
  live = true
  send(buffered.splice(0))
  watch.start(run)
}

interface FollowedRunStream {
  readonly unsubscribe: () => void
  /** The reader's place in the stream is gone: it starts again from what is retained. */
  readonly resumedFromEarliest: boolean
}

/** Follows the run's live stream. Without a broker to follow it on, the run's row tells the rest. */
async function followRunStream(
  host: SixbHostView,
  message: SubscribeMessage,
  receive: (records: readonly BrokerRecord[]) => void
): Promise<FollowedRunStream> {
  const { afterCursor, runId } = message
  const stream = { projectId: host.id, streamId: agentRunStreamId(runId) }
  const fromEarliest = () => host.broker.subscribe({ ...stream, from: "earliest" }, receive)

  try {
    await host.broker.ensureStream({ projectId: host.id, stream: agentRunStreamDefinition(runId) })
    if (afterCursor === undefined) {
      return { unsubscribe: await fromEarliest(), resumedFromEarliest: false }
    }

    try {
      const unsubscribe = await host.broker.subscribe({ ...stream, afterCursor }, receive)
      return { unsubscribe, resumedFromEarliest: false }
    } catch (error) {
      // Retention can outrun a paused tab: a run's stream keeps 5000 records, and a streamed turn
      // writes one per chunk. Replaying everything still retained beats a cursor the broker will
      // reject forever.
      if (!(error instanceof BrokerCursorExpiredError)) throw error
      return { unsubscribe: await fromEarliest(), resumedFromEarliest: true }
    }
  } catch (error) {
    console.error(`[SixbServer] Agent run '${runId}' cannot be followed live:`, error)
    return { unsubscribe: () => undefined, resumedFromEarliest: false }
  }
}

/**
 * The run's finished steps for its current attempt, with what it published so far, or null: without
 * them it streams as before.
 */
async function readRunSteps(
  server: SixbServer,
  sixb: Sixb,
  runId: string
): Promise<AgentRunStepsEvent | null> {
  try {
    const run = await sixb.agent.runs.getById(runId)
    if (!run || (run.status !== "queued" && run.status !== "running")) return null
    const host = server.getHost()
    const projectId = host.id
    const steps = await readAgentRunSteps(host.broker, { projectId, runId, attempt: run.attempt })
    if (!steps || !host.storage.artifacts) return steps

    const turn = { projectId, turnRunId: runId }
    const artifacts = await readTurnArtifacts(host.storage.artifacts, turn)
    return artifacts.length === 0 ? steps : { ...steps, artifacts }
  } catch (error) {
    console.error(`[SixbServer] Agent run '${runId}' finished steps could not be read:`, error)
    return null
  }
}

async function subscribeAgentActivity(
  states: WeakMap<object, AgentStreamSubscriptionState>,
  server: SixbServer,
  ws: { send: (message: string) => void }
): Promise<void> {
  const host = server.getHost()
  const sixb = wsRequestSixb(ws)
  if (!sixb) {
    safeSend(ws, { type: "error", message: "Execution scope is not available." })
    return
  }

  const state = states.get(wsStateKey(ws)) ?? {
    channel: null,
    runId: null,
    unsubscribe: null,
  }
  stopSubscription(state)
  states.set(wsStateKey(ws), state)

  let partial = server.hasUnheardProcesses()
  try {
    await host.broker.ensureStream({
      projectId: host.id,
      stream: agentActivityStreamDefinition(),
    })
    state.unsubscribe = await host.broker.subscribe(
      {
        projectId: host.id,
        streamId: AGENT_ACTIVITY_STREAM_ID,
        from: "latest",
      },
      (records) => {
        void sendVisibleActivityRecords(sixb, ws, records).catch((error) => {
          console.error("[SixbServer] Agent activity visibility check failed:", error)
          safeSend(ws, {
            type: "error",
            message: "Could not verify agent activity visibility.",
          })
        })
      }
    )
  } catch (error) {
    console.error("[SixbServer] Agent activity cannot be followed live:", error)
    partial = true
  }
  state.channel = "activity"

  // The client reconciles its durable thread query on every subscription, closing the race between
  // the initial HTTP snapshot and this live subscription and recovering changes missed offline. Of a
  // partial feed it reads them again from time to time.
  safeSend(ws, { type: "subscribed.activity", ...(partial ? { partial } : {}) })
}

async function sendVisibleActivityRecords(
  sixb: Sixb,
  ws: { send: (message: string) => void },
  records: readonly BrokerRecord[]
): Promise<void> {
  const events: AgentActivityEvent[] = []
  for (const record of records) {
    if (isAgentActivityEvent(record.payload)) events.push(record.payload)
  }
  const visible = await Promise.all(
    events.map((event) => canAccessAgentThreadActivity(sixb, event))
  )
  for (const [index, event] of events.entries()) {
    if (visible[index]) safeSend(ws, { type: "activity", event: serializeStreamPayload(event) })
  }
}

async function replayAgentStream(
  server: SixbServer,
  ws: { send: (message: string) => void },
  message: ReplayMessage
): Promise<void> {
  const host = server.getHost()
  const sixb = wsRequestSixb(ws)
  if (!sixb) {
    safeSend(ws, { type: "error", message: "Execution scope is not available." })
    return
  }
  const access = await canAccessAgentRunStream(sixb, message.runId)
  if (!access.ok) {
    safeSend(ws, { type: "error", message: access.message })
    return
  }

  const streamId = agentRunStreamId(message.runId)
  try {
    await host.broker.ensureStream({
      projectId: host.id,
      stream: agentRunStreamDefinition(message.runId),
    })
    const page = await host.broker.read({
      projectId: host.id,
      streamId,
      afterCursor: message.afterCursor,
      limit: message.limit,
    })
    sendRecords(ws, page.records)
    safeSend(ws, {
      type: "replayed",
      runId: message.runId,
      afterCursor: page.cursor ?? message.afterCursor ?? null,
      count: page.records.length,
    })
    await sendRunSnapshot(sixb, ws, message.runId)
  } catch (error) {
    safeSend(ws, { type: "error", message: errorMessage(error) })
  }
}

function unsubscribeAgentStream(
  states: WeakMap<object, AgentStreamSubscriptionState>,
  ws: { send: (message: string) => void },
  message: UnsubscribeMessage
): void {
  const state = states.get(wsStateKey(ws))
  const previousRunId = state?.runId ?? null
  const previousChannel = state?.channel ?? null

  if (!message.runId || previousRunId === null || message.runId === previousRunId) {
    stopSubscription(state)
  }

  safeSend(
    ws,
    previousChannel === "activity"
      ? { type: "unsubscribed.activity" }
      : { type: "unsubscribed", runId: message.runId ?? previousRunId }
  )
}

function stopSubscription(state: AgentStreamSubscriptionState | undefined): void {
  if (!state) {
    return
  }
  state.unsubscribe?.()
  state.unsubscribe = null
  state.channel = null
  state.runId = null
}

async function sendRunSnapshot(
  sixb: Sixb,
  ws: { send: (message: string) => void },
  runId: string
): Promise<ReturnType<typeof serializeAgentRun> | null> {
  try {
    const run = await sixb.agent.runs.getById(runId)
    if (!run) {
      safeSend(ws, { type: "error", message: "Agent run not found." })
      return null
    }
    const snapshot = serializeAgentRun(run)
    safeSend(ws, { type: "run.snapshot", run: snapshot })
    return snapshot
  } catch (error) {
    safeSend(ws, { type: "error", message: errorMessage(error) })
    return null
  }
}

function sendRecords(
  ws: { send: (message: string) => void },
  records: readonly BrokerRecord[]
): void {
  for (const record of records) {
    safeSend(ws, {
      type: "record",
      record: { ...record, payload: serializeStreamPayload(record.payload) },
    })
  }
}

/** Stored records may predate the public contract; do not re-expose their retired selector. */
function serializeStreamPayload(payload: unknown): unknown {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return payload
  if (!("agentId" in payload)) return payload
  const { agentId: _agentId, ...event } = payload
  return event
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
