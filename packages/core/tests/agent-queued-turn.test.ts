import { describe, expect, test } from "bun:test"
import { agent, can, defineGroup, defineRole, SixbHost } from "../src"
import {
  type AgentRunSessionHost,
  afterAgentRunFinished,
  claimAgentRun,
  claimNextAgentRun,
  NOOP_STREAM_SINK,
  repairAgentInboxes,
} from "../src/agents"
import { emptyGrantIndex } from "../src/authorization"
import { bindRequestExecution } from "../src/execution/request"
import type { AppendAgentMessageInput, ConversationAgentRunRecord } from "../src/storage/agents"
import type { AiLimitPolicyStatus } from "../src/storage/ai-limits/types"
import { createTestAgentExecution } from "../src/testing"
import { testLanguageModel } from "./helpers/language-model"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// A message queued while a turn runs starts when the turn ends, as the person who queued it: a
// message they sent now starts whatever ended the turn, and one queued for later only after the
// turn answered.

const users = defineGroup("agent-users")
const runner = defineRole("agent.runner", { grantedTo: [users], grants: [can.run(agent)] })

/** The project with sign-in, or, `signIn: false`, without it, as it runs in local development. */
function setup(options: { readonly signIn?: boolean } = {}) {
  const deps = createTestRuntimeDeps()
  const host = new SixbHost({
    id: "queued-turn-tests",
    ontology: [],
    models: { language: [testLanguageModel()] },
    ...(options.signIn === false ? {} : { groups: [users], roles: [runner] }),
    ...deps,
  })
  return { host, ...deps }
}

/** The session host the worker and the API open a run's session against: the project itself. */
function sessionHost(
  host: SixbHost,
  deps: ReturnType<typeof createTestRuntimeDeps>
): AgentRunSessionHost {
  return {
    projectId: host.id,
    storage: host.storage as AgentRunSessionHost["storage"],
    broker: deps.broker,
    recoverAiModelCall: async () => {},
    events: NOOP_STREAM_SINK,
    domainEvents: { emit: async () => {} },
    security: host.definitions.security,
    sdk: host,
    definitions: host.definitions,
  }
}

async function userScope(host: SixbHost, id: string) {
  await host.storage.auth!.users.create({ projectId: host.id, id, email: `${id}@example.com` })
  // The role that may run the Agent is granted to this group: a run started without a request
  // resolves the user's grants from their memberships, not from the request's.
  await host.storage.auth!.groupMemberships.upsert({
    projectId: host.id,
    userId: id,
    groupId: users.id,
    source: "manual",
  })
  const sessionId = `session-${id}`
  await host.storage.auth!.sessions.create({
    projectId: host.id,
    id: sessionId,
    userId: id,
    strategyId: "test",
    tokenHash: sessionId,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  })
  return bindRequestExecution(host, {
    request: new Request("http://localhost/test"),
    authorization: {
      type: "principal",
      credential: { type: "session", id: sessionId },
      context: {
        principal: { type: "user", id },
        sessionId,
        groupIds: [],
        roleIds: [],
        grants: { ...emptyGrantIndex(), "run:agent": true },
      },
    },
  })
}

/** A request with sign-in off: it names no one, and runs as the system. */
function systemScope(host: SixbHost) {
  return bindRequestExecution(host, {
    request: new Request("http://localhost/test"),
    authorization: { type: "disabled" },
  })
}

type Requester = Awaited<ReturnType<typeof userScope>>

interface TurnOutcome {
  readonly status: "succeeded" | "cancelled"
  readonly answer?: AppendAgentMessageInput["parts"]
}

/** A turn the requester asks for in the thread, `during` it, and the run as it ended. */
async function turn(
  host: SixbHost,
  deps: ReturnType<typeof createTestRuntimeDeps>,
  sixb: Requester,
  threadId: string,
  outcome: TurnOutcome,
  during: () => Promise<unknown> = async () => {}
) {
  const { run } = await sixb.agent.runs.request({ threadId, text: "Read the book." })
  const session = await claimAgentRun(sessionHost(host, deps), {
    run: run as ConversationAgentRunRecord,
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  })
  if (!session) throw new Error("Expected the turn to be claimed.")
  await during()

  const answer: AppendAgentMessageInput[] = []
  if (outcome.answer !== undefined) {
    answer.push({
      id: "msg_answer",
      projectId: host.id,
      threadId,
      runId: run.id,
      role: "assistant",
      parts: outcome.answer,
    })
  }
  const finished = await session.finish(
    {
      status: outcome.status,
      ...(outcome.status === "succeeded" ? { finishReason: "stop" as const } : {}),
    },
    answer
  )
  await session.close()
  return finished as ConversationAgentRunRecord
}

/** A thread with a turn that ran, the messages sent `during` it, and the run as it ended. */
async function finishedTurn(
  host: SixbHost,
  deps: ReturnType<typeof createTestRuntimeDeps>,
  sixb: Requester,
  outcome: TurnOutcome,
  during: (threadId: string) => Promise<unknown> = async () => {}
) {
  const thread = await sixb.agent.threads.create({ title: "Queued messages" })
  const run = await turn(host, deps, sixb, thread.id, outcome, () => during(thread.id))
  return { thread, run }
}

/** The thread's inbox, as the chat reads it: the messages that wait. */
async function inbox(host: SixbHost, threadId: string) {
  const items = await host.storage.agents!.inbox.list({ projectId: host.id, threadId })
  return items.map((item) => item.messageId)
}

/** The turns waiting to run, each with its trigger message. */
async function startedTurns(host: SixbHost, threadId: string) {
  const { runs } = await host.storage.agents!.runs.list({
    projectId: host.id,
    threadId,
    statuses: ["queued"],
  })
  return runs.map((run) => run.triggerMessageId)
}

/** A message the sender queues while a turn runs, or sends now. */
function queueMessage(
  sixb: Requester,
  threadId: string,
  input: { readonly id: string; readonly immediate?: boolean; readonly text?: string }
) {
  return sixb.agent.runs.send({
    threadId,
    text: input.text ?? "Then run the tests.",
    delivery: input.immediate ? "send_now" : "queue",
    messageId: `msg_${input.id}`,
    timeZone: "America/New_York",
    locale: "en-US",
  })
}

describe("what a finished turn starts", () => {
  test("reads the next message its requester queued for the thread", async () => {
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const { thread, run } = await finishedTurn(host, deps, sixb, { status: "succeeded" }, (id) =>
      queueMessage(sixb, id, { id: "inb_1" })
    )

    await afterAgentRunFinished(sessionHost(host, deps), run)

    const started = await host.storage.agents!.runs.list({
      projectId: host.id,
      threadId: thread.id,
      statuses: ["queued"],
    })
    expect(started.runs).toHaveLength(1)
    const next = started.runs[0]!
    expect(next.kind).toBe("conversation")
    // The queued message is the turn's own trigger, and the thread's next message.
    expect(next.triggerMessageId).toBe("msg_inb_1")
    expect(next.spec?.model).toEqual(run.spec?.model)
    expect(next.spec?.timeZone).toBe("America/New_York")

    const trigger = await host.storage.agents!.messages.getById({
      projectId: host.id,
      id: "msg_inb_1",
    })
    expect(trigger?.parts).toEqual([{ type: "text", text: "Then run the tests." }])
    expect(trigger?.authorPrincipal).toEqual({ type: "user", id: "owner" })
    expect(await inbox(host, thread.id)).toEqual([])
    // Queued for the cloud, so a worker's claim takes it.
    const claimed = await claimNextAgentRun(sessionHost(host, deps), {
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
    })
    await claimed?.close()
    expect(claimed?.run.id).toBe(next.id)
  })

  test("starts it where its thread runs now, down to the folder", async () => {
    // Proven by removal: record only `runsOn` in inPlace (request.ts), as before folders were
    // kept; the turn loses its folder, so the next turn reads a move that never happened.
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const { thread, run } = await finishedTurn(host, deps, sixb, { status: "succeeded" }, (id) =>
      queueMessage(sixb, id, { id: "inb_1" })
    )
    // Its owner takes it to their computer before the turn's end starts what waits.
    const laptop = { id: "cmp_laptop", name: "Ava's MacBook", folder: "/Users/ava/app" }
    await sixb.agent.threads.moveToComputer(thread.id, laptop)

    await afterAgentRunFinished(sessionHost(host, deps), run)

    const started = await host.storage.agents!.runs.list({
      projectId: host.id,
      threadId: thread.id,
      statuses: ["queued"],
    })
    expect(started.runs.map((next) => next.kind === "conversation" && next.spec)).toEqual([
      expect.objectContaining({
        runsOn: "computer",
        computer: { id: "cmp_laptop", folder: "/Users/ava/app" },
      }),
    ])
  })

  test("starts nothing after a turn that was stopped", async () => {
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const { thread, run } = await finishedTurn(host, deps, sixb, { status: "cancelled" }, (id) =>
      queueMessage(sixb, id, { id: "inb_1" })
    )

    await afterAgentRunFinished(sessionHost(host, deps), run)

    expect(await startedTurns(host, thread.id)).toEqual([])
    expect(await inbox(host, thread.id)).toEqual(["msg_inb_1"])
  })

  test("starts a message sent now even after a stop", async () => {
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const { thread, run } = await finishedTurn(host, deps, sixb, { status: "cancelled" }, (id) =>
      queueMessage(sixb, id, { id: "inb_now", immediate: true })
    )

    await afterAgentRunFinished(sessionHost(host, deps), run)

    expect(await startedTurns(host, thread.id)).toEqual(["msg_inb_now"])
    expect(await inbox(host, thread.id)).toEqual([])
  })

  test("waits when the turn asked its requester a question", async () => {
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const asked: TurnOutcome = {
      status: "succeeded",
      answer: [
        {
          type: "tool-call",
          toolCallId: "call_1",
          toolName: "ask",
          input: { questions: [] },
          state: "output-available",
          output: { status: "asked", note: "The user sees your questions." },
        },
      ],
    }
    const { thread, run } = await finishedTurn(host, deps, sixb, asked, (id) =>
      queueMessage(sixb, id, { id: "inb_1" })
    )

    await afterAgentRunFinished(sessionHost(host, deps), run)

    expect(await startedTurns(host, thread.id)).toEqual([])
    expect(await inbox(host, thread.id)).toEqual(["msg_inb_1"])
  })

  test("releases a steer the turn never wrote, whatever ended it", async () => {
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const { thread } = await finishedTurn(host, deps, sixb, { status: "cancelled" })
    await host.storage.agents!.inbox.enqueue({
      id: "inb_steer",
      projectId: host.id,
      threadId: thread.id,
      messageId: "msg_inb_steer",
      authorPrincipal: { type: "user", id: "owner" },
      mode: "steer",
      parts: [{ type: "text", text: "Check src/v2." }],
    })
    // A run that claimed it and ended without writing it: a repair pass, or a crash.
    const lostExecution = await createTestAgentExecution(host.storage, {
      projectId: host.id,
      runId: "run_lost",
    })
    await host.storage.agents!.runs.create({
      id: "run_lost",
      projectId: host.id,
      executionId: lostExecution,
      threadId: thread.id,
      triggerMessageId: "msg_inb_steer",
      spec: { model: { provider: "test", modelId: "test-model" } },
    })
    await host.storage.agents!.runs.start({
      projectId: host.id,
      id: "run_lost",
      execution: { token: "tok_lost", queueLeaseExpiresAt: new Date(Date.now() + 60_000) },
    })
    await host.storage.agents!.inbox.takeSteers({
      projectId: host.id,
      threadId: thread.id,
      runId: "run_lost",
      executionToken: "tok_lost",
      authorPrincipal: { type: "user", id: "owner" },
      stepIndex: 1,
    })

    const lost = await host.storage.agents!.runs.getById({ projectId: host.id, id: "run_lost" })
    await afterAgentRunFinished(sessionHost(host, deps), lost!)

    const pending = await host.storage.agents!.inbox.list({
      projectId: host.id,
      threadId: thread.id,
    })
    expect(pending.map((item) => ({ id: item.id, claimed: item.claimedBy !== undefined }))).toEqual(
      [{ id: "inb_steer", claimed: false }]
    )
  })
})

describe("what a finished turn starts in a shared thread", () => {
  /** Theo's thread, shared with Mina, who has never written in it. */
  async function sharedThread(host: SixbHost) {
    const owner = await userScope(host, "owner")
    const guest = await userScope(host, "guest")
    const thread = await owner.agent.threads.create({ title: "Shared" })
    await owner.agent.threads.participants.add(thread.id, [{ type: "user", id: "guest" }])
    return { owner, guest, threadId: thread.id }
  }

  /** Whom the thread's waiting turns run as. */
  async function startedAs(host: SixbHost, threadId: string) {
    const { runs } = await host.storage.agents!.runs.list({
      projectId: host.id,
      threadId,
      statuses: ["queued"],
    })
    return Promise.all(
      runs.map(
        async (run) =>
          (await host.storage.executions.getById({ projectId: host.id, id: run.executionId }))
            ?.requestedBy
      )
    )
  }

  // Guard proof: return after the requester's own messages in startNextQueuedMessage, or drop
  // `executionId` from the enqueue in sendAgentMessage; the guest's first message waits for good.
  test("starts a participant's first message as their own turn", async () => {
    const { host, ...deps } = setup()
    const { owner, guest, threadId } = await sharedThread(host)
    const run = await turn(host, deps, owner, threadId, { status: "succeeded" }, () =>
      queueMessage(guest, threadId, { id: "inb_guest", text: "And Halden." })
    )

    await afterAgentRunFinished(sessionHost(host, deps), run)

    expect(await startedTurns(host, threadId)).toEqual(["msg_inb_guest"])
    expect(await startedAs(host, threadId)).toEqual([{ type: "user", id: "guest" }])
  })

  test("starts the requester's own message first, however late it came", async () => {
    const { host, ...deps } = setup()
    const { owner, guest, threadId } = await sharedThread(host)
    const run = await turn(host, deps, owner, threadId, { status: "succeeded" }, async () => {
      await queueMessage(guest, threadId, { id: "inb_guest" })
      await queueMessage(owner, threadId, { id: "inb_owner" })
    })

    await afterAgentRunFinished(sessionHost(host, deps), run)

    expect(await startedTurns(host, threadId)).toEqual(["msg_inb_owner"])
    expect(await inbox(host, threadId)).toEqual(["msg_inb_guest"])
  })

  test("leaves it waiting once its sender can no longer run turns in the thread", async () => {
    const { host, ...deps } = setup()
    const { owner, guest, threadId } = await sharedThread(host)
    const run = await turn(host, deps, owner, threadId, { status: "succeeded" }, () =>
      queueMessage(guest, threadId, { id: "inb_guest" })
    )
    await owner.agent.threads.participants.remove(threadId, { type: "user", id: "guest" })

    await afterAgentRunFinished(sessionHost(host, deps), run)

    expect(await startedTurns(host, threadId)).toEqual([])
    expect(await inbox(host, threadId)).toEqual(["msg_inb_guest"])
  })

  // Guard proof: rethrow every error in boundSender; the ended session stops the whole start, and
  // the next sender's message waits too.
  test("passes over a message whose session ended, and starts the next sender's", async () => {
    const { host, ...deps } = setup()
    const { owner, guest, threadId } = await sharedThread(host)
    const ana = await userScope(host, "ana")
    await owner.agent.threads.participants.add(threadId, [{ type: "user", id: "ana" }])
    const run = await turn(host, deps, owner, threadId, { status: "succeeded" }, async () => {
      await queueMessage(guest, threadId, { id: "inb_guest" })
      await queueMessage(ana, threadId, { id: "inb_ana" })
    })
    await host.storage.auth!.sessions.revoke({
      projectId: host.id,
      id: "session-guest",
      revokedAt: new Date(),
    })

    await afterAgentRunFinished(sessionHost(host, deps), run)

    expect(await startedAs(host, threadId)).toEqual([{ type: "user", id: "ana" }])
    expect(await inbox(host, threadId)).toEqual(["msg_inb_guest"])
  })

  test("the repair pass starts it the same way", async () => {
    const { host, ...deps } = setup()
    const { owner, guest, threadId } = await sharedThread(host)
    // The owner's turn ended without starting it: its process stopped first.
    await turn(host, deps, owner, threadId, { status: "succeeded" }, () =>
      queueMessage(guest, threadId, { id: "inb_guest" })
    )

    await repairAgentInboxes(sessionHost(host, deps), { now: new Date(Date.now() + 60_000) })

    expect(await startedTurns(host, threadId)).toEqual(["msg_inb_guest"])
    expect(await startedAs(host, threadId)).toEqual([{ type: "user", id: "guest" }])
  })
})

// With sign-in off no request names who sent it: each runs as the system, which is then who asked
// for every turn and who sent every message. Guard proof: make `turnRequester` return only
// `execution.requestedBy`, and the turn reads no steer and its end starts nothing; or let
// `boundSender` bind only a request that names a person, and its end starts nothing.
describe("what a turn takes with sign-in off", () => {
  test("reads the steer sent to it", async () => {
    const { host, ...deps } = setup({ signIn: false })
    const thread = await systemScope(host).agent.threads.create({ title: "Local" })
    const { run } = await systemScope(host).agent.runs.request({
      threadId: thread.id,
      text: "Read the book.",
    })
    const session = await claimAgentRun(sessionHost(host, deps), {
      run: run as ConversationAgentRunRecord,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    if (!session) throw new Error("Expected the turn to be claimed.")

    await systemScope(host).agent.runs.send({
      threadId: thread.id,
      text: "Check src/v2 instead.",
      delivery: "steer",
      messageId: "msg_steer",
    })
    const read = await session.inbox.takeSteers({ stepIndex: 1 })
    await session.close()

    expect(read.map((item) => item.messageId)).toEqual(["msg_steer"])
  })

  test("its end starts the message that waited behind it", async () => {
    const { host, ...deps } = setup({ signIn: false })
    const { thread, run } = await finishedTurn(
      host,
      deps,
      systemScope(host),
      { status: "succeeded" },
      // Another request than the one that asked for the turn, as each message is in the app.
      (id) => queueMessage(systemScope(host), id, { id: "inb_1" })
    )

    await afterAgentRunFinished(sessionHost(host, deps), run)

    expect(await startedTurns(host, thread.id)).toEqual(["msg_inb_1"])
    expect(await inbox(host, thread.id)).toEqual([])
  })

  test("a message sent now starts after the turn it stopped", async () => {
    const { host, ...deps } = setup({ signIn: false })
    const { thread, run } = await finishedTurn(
      host,
      deps,
      systemScope(host),
      { status: "cancelled" },
      (id) => queueMessage(systemScope(host), id, { id: "inb_now", immediate: true })
    )

    await afterAgentRunFinished(sessionHost(host, deps), run)

    expect(await startedTurns(host, thread.id)).toEqual(["msg_inb_now"])
  })

  test("an edit stops it, and its end starts the edited message", async () => {
    const { host, ...deps } = setup({ signIn: false })
    const thread = await systemScope(host).agent.threads.create({ title: "Local" })
    const first = await turn(host, deps, systemScope(host), thread.id, { status: "succeeded" })

    const stopped = await turn(
      host,
      deps,
      systemScope(host),
      thread.id,
      { status: "cancelled" },
      () =>
        systemScope(host).agent.runs.editMessage({
          threadId: thread.id,
          messageId: first.triggerMessageId,
          text: "Read only the last chapter.",
          nextMessageId: "msg_edited",
        })
    )
    expect(await inbox(host, thread.id)).toEqual(["msg_edited"])

    await afterAgentRunFinished(sessionHost(host, deps), stopped)

    expect(await startedTurns(host, thread.id)).toEqual(["msg_edited"])
    expect(await inbox(host, thread.id)).toEqual([])
  })
})

describe("the inbox repair pass", () => {
  /** Past the grace a turn's own end has to start what waits. */
  const later = () => new Date(Date.now() + 60_000)

  // Guard proof: return before startNextQueuedMessage in repairThreadInbox; the message queued
  // behind a turn whose end never ran waits for good.
  test("starts what a turn's end never did, by the rules the end applies", async () => {
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    // Its process stopped before the turn's end read the inbox.
    const { thread } = await finishedTurn(host, deps, sixb, { status: "succeeded" }, (id) =>
      queueMessage(sixb, id, { id: "inb_1" })
    )

    await repairAgentInboxes(sessionHost(host, deps), { now: new Date() })
    expect(await inbox(host, thread.id)).toHaveLength(1)

    await repairAgentInboxes(sessionHost(host, deps), { now: later() })
    expect(await startedTurns(host, thread.id)).toEqual(["msg_inb_1"])
    expect(await inbox(host, thread.id)).toEqual([])
  })

  test("after a stop, starts only the message sent now, and leaves the queued one waiting", async () => {
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const { thread } = await finishedTurn(host, deps, sixb, { status: "cancelled" }, async (id) => {
      await queueMessage(sixb, id, { id: "inb_later" })
      await queueMessage(sixb, id, { id: "inb_now", immediate: true })
    })

    await repairAgentInboxes(sessionHost(host, deps), { now: later() })
    // A second pass finds a turn holding the thread, and starts nothing more.
    await repairAgentInboxes(sessionHost(host, deps), { now: later() })

    expect(await startedTurns(host, thread.id)).toEqual(["msg_inb_now"])
    expect(await inbox(host, thread.id)).toEqual(["msg_inb_later"])
  })
})

describe("an edit sent while a turn runs", () => {
  /** The thread's messages, oldest first, by id. */
  async function messageIds(host: SixbHost, threadId: string) {
    const { messages } = await host.storage.agents!.messages.list({
      projectId: host.id,
      threadId,
      order: "asc",
    })
    return messages.map((message) => message.id)
  }

  test("stops the turn, and the turn's end rewinds the thread to the edited message", async () => {
    // Guard proof: rewind and start the edit right away instead of in deferAgentMessageEdit's
    // inbox item; `runs.create` refuses it while the turn holds the thread, and the stopped
    // turn's reply would land after the edited message.
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const thread = await sixb.agent.threads.create({ title: "Release notes" })
    const first = await turn(host, deps, sixb, thread.id, { status: "succeeded" })

    let edit: Awaited<ReturnType<typeof sixb.agent.runs.editMessage>> | undefined
    const stopped = await turn(
      host,
      deps,
      sixb,
      thread.id,
      { status: "cancelled", answer: [{ type: "text", text: "Reading chapter one" }] },
      async () => {
        edit = await sixb.agent.runs.editMessage({
          threadId: thread.id,
          messageId: first.triggerMessageId,
          text: "Read only the last chapter.",
          nextMessageId: "msg_edited",
        })
      }
    )

    // The edit waits for the turn it stopped; nothing is rewound yet.
    expect(edit?.kind).toBe("inbox")
    const stopRequested = await host.storage.agents!.runs.getById({
      projectId: host.id,
      id: stopped.id,
    })
    expect(stopRequested?.cancelRequestedAt).toBeDefined()
    expect(await inbox(host, thread.id)).toEqual(["msg_edited"])
    expect(await messageIds(host, thread.id)).toEqual([
      first.triggerMessageId,
      stopped.triggerMessageId,
      "msg_answer",
    ])

    await afterAgentRunFinished(sessionHost(host, deps), stopped)

    // The stopped turn's reply went with the rest: the edited message alone starts the next turn.
    expect(await messageIds(host, thread.id)).toEqual(["msg_edited"])
    expect(await startedTurns(host, thread.id)).toEqual(["msg_edited"])
    expect(await inbox(host, thread.id)).toEqual([])
  })

  test("moves the editor's waiting steer to the next turn: it was written for the turn taken back", async () => {
    // Guard proof: drop both queueWaitingSteers calls (deferAgentMessageEdit, rewindAgentThread);
    // the steer stays one, and the edited turn reads it at its first step.
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const thread = await sixb.agent.threads.create({ title: "Release notes" })
    const first = await turn(host, deps, sixb, thread.id, { status: "succeeded" })

    const stopped = await turn(host, deps, sixb, thread.id, { status: "cancelled" }, async () => {
      await sixb.agent.runs.send({
        threadId: thread.id,
        text: "Use the March file.",
        delivery: "steer",
        messageId: "msg_steer",
      })
      await sixb.agent.runs.editMessage({
        threadId: thread.id,
        messageId: first.triggerMessageId,
        text: "Summarize the April file.",
        nextMessageId: "msg_edited",
      })
    })
    await afterAgentRunFinished(sessionHost(host, deps), stopped)

    expect(await startedTurns(host, thread.id)).toEqual(["msg_edited"])
    const waiting = await host.storage.agents!.inbox.list({
      projectId: host.id,
      threadId: thread.id,
    })
    expect(waiting.map((item) => [item.messageId, item.mode])).toEqual([["msg_steer", "queue"]])
  })

  test("keeps only the newest edit waiting, and drops one whose message is gone by then", async () => {
    // Guard proof: let rewindAgentThread's refusal throw out of startQueuedAgentTurnFromInbox; the
    // turn's end fails, and the edit waits for a repair pass that can never start it.
    const { host, ...deps } = setup()
    const sixb = await userScope(host, "owner")
    const thread = await sixb.agent.threads.create({ title: "Release notes" })
    const first = await turn(host, deps, sixb, thread.id, { status: "succeeded" })

    const stopped = await turn(host, deps, sixb, thread.id, { status: "cancelled" }, async () => {
      for (const text of ["Read chapter two.", "Read chapter three."]) {
        await sixb.agent.runs.editMessage({
          threadId: thread.id,
          messageId: first.triggerMessageId,
          text,
        })
      }
      expect(await inbox(host, thread.id)).toHaveLength(1)

      // Another tab's edit took the thread back past that message meanwhile.
      await host.storage.agents!.messages.deleteFromSeq({
        projectId: host.id,
        threadId: thread.id,
        fromSeq: 1,
      })
    })

    await afterAgentRunFinished(sessionHost(host, deps), stopped)

    expect(await startedTurns(host, thread.id)).toEqual([])
    expect(await inbox(host, thread.id)).toEqual([])
  })
})

describe("an edit that meets a turn ending", () => {
  /** A thread with one answered turn, and a second turn claimed by its runner: it runs. */
  async function answering(host: SixbHost, deps: ReturnType<typeof createTestRuntimeDeps>) {
    const sixb = await userScope(host, "owner")
    const thread = await sixb.agent.threads.create({ title: "Release notes" })
    const first = await turn(host, deps, sixb, thread.id, { status: "succeeded" })

    const { run } = await sixb.agent.runs.request({ threadId: thread.id, text: "Read the rest." })
    await claimAgentRun(sessionHost(host, deps), {
      run: run as ConversationAgentRunRecord,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    return { sixb, thread, first, running: run }
  }

  test("starts at once when the turn ended before the edit reached the inbox", async () => {
    // Guard proof: drop startIfThreadIdle from deferAgentMessageEdit; the turn's end read an
    // empty inbox, so the edit waits for the repair pass while the chat shows it answering.
    const { host, ...deps } = setup()
    const { sixb, thread, first, running } = await answering(host, deps)

    // The turn ends right as the edit is sent: its end reads the inbox before the edit is in it.
    const inbox = host.storage.agents!.inbox
    const enqueue = inbox.enqueue.bind(inbox)
    let ending = true
    inbox.enqueue = async (input) => {
      if (ending) {
        ending = false
        const current = await host.storage.agents!.runs.getById({
          projectId: host.id,
          id: running.id,
        })
        const ended = await host.storage.agents!.runs.finish({
          id: running.id,
          projectId: host.id,
          executionToken: current?.execution?.token ?? "",
          status: "succeeded",
          finishReason: "stop",
        })
        await afterAgentRunFinished(sessionHost(host, deps), ended)
      }
      return enqueue(input)
    }

    const edit = await sixb.agent.runs.editMessage({
      threadId: thread.id,
      messageId: first.triggerMessageId,
      text: "Read only the last chapter.",
      nextMessageId: "msg_edited",
    })

    expect(edit.kind).toBe("inbox")
    expect(await startedTurns(host, thread.id)).toEqual(["msg_edited"])
    expect(await inbox.list({ projectId: host.id, threadId: thread.id })).toEqual([])
  })

  test("is refused, and stops nothing, when the sender's AI budget is spent", async () => {
    // Guard proof: check the budget after deferAgentMessageEdit, as only an idle thread's edit
    // did; the turn stops, and the edit waits for a budget it cannot spend.
    const { host, ...deps } = setup()
    const { sixb, thread, first, running } = await answering(host, deps)
    // The running turn spent what was left of the sender's budget.
    host.storage.aiLimits!.listPolicyStatuses = async () => [
      {
        policy: { subject: { type: "user", id: "owner" } },
        period: { resetAt: new Date(Date.now() + 3_600_000) },
        exhausted: true,
        accountingStatus: "complete",
        orphaned: false,
      } as unknown as AiLimitPolicyStatus,
    ]

    const error = await sixb.agent.runs
      .editMessage({
        threadId: thread.id,
        messageId: first.triggerMessageId,
        text: "Only chapter 3.",
      })
      .catch((caught) => caught)

    expect(error).toBeInstanceOf(Error)
    const turnNow = await host.storage.agents!.runs.getById({ projectId: host.id, id: running.id })
    expect(turnNow?.cancelRequestedAt).toBeUndefined()
    expect(await inbox(host, thread.id)).toEqual([])
  })
})
