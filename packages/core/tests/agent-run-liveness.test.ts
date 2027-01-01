import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { InMemoryBroker, InMemoryStorage, type SecurityDefinitionCatalog } from "../src"
import {
  type AgentRunPlanDefinitions,
  createAgentRunExecutionToken,
  endLapsedAgentRuns,
  SILENT_STREAM_SINK,
} from "../src/agents"
import type { AgentRunRecord } from "../src/storage/agents"
import { createTestAgentExecution } from "../src/testing"
import { underFakeTime } from "./helpers/fake-time"

const PROJECT_ID = "agent-run-liveness-tests"
const LEASE_MS = 60_000
const AVA = { type: "user", id: "ava" } as const

function setup() {
  const storage = new InMemoryStorage()
  const finished: AgentRunRecord[] = []
  const host = {
    projectId: PROJECT_ID,
    storage,
    broker: new InMemoryBroker(),
    events: {
      ...SILENT_STREAM_SINK,
      async publishRunFinished(run: AgentRunRecord) {
        finished.push(run)
      },
    },
    security: { groups: [], roles: [] } as unknown as SecurityDefinitionCatalog,
    // Ending a run binds no SDK, reads no plan, and writes no artifact.
    sdk: {
      id: PROJECT_ID,
      withScope: () => {
        throw new Error("Ending a lapsed run reaches no project SDK.")
      },
    },
    definitions: {} as AgentRunPlanDefinitions,
  }

  /** A turn some runner started, holding it until `leaseExpiresAt`; or still queued. */
  const turn = async (id: string, leaseExpiresAt?: Date) => {
    await storage.agents.threads.create({
      id: `thread-${id}`,
      projectId: PROJECT_ID,
      ownerPrincipal: { type: "system", id: "system" },
    })
    const executionId = await createTestAgentExecution(storage, {
      projectId: PROJECT_ID,
      runId: id,
    })
    const run = await storage.agents.runs.create({
      id,
      projectId: PROJECT_ID,
      executionId,
      threadId: `thread-${id}`,
      triggerMessageId: `message-${id}`,
      spec: { model: { provider: "test", modelId: "test-model" } },
    })
    if (!leaseExpiresAt) return run
    return storage.agents.runs.start({
      projectId: PROJECT_ID,
      id,
      execution: { token: createAgentRunExecutionToken(), leaseExpiresAt },
    })
  }
  const read = async (id: string) => {
    const run = await storage.agents.runs.getById({ projectId: PROJECT_ID, id })
    if (!run) throw new Error(`Expected run '${id}'.`)
    return run
  }
  return { storage, host, finished, turn, read }
}

describe("endLapsedAgentRuns", () => {
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  // Guard proof: drop "conversation" from the kinds it lists, and the lapsed turn stays running.
  test("ends a running turn whose lease lapsed, and leaves held and queued ones", async () => {
    const { host, finished, turn, read, storage } = setup()
    const lapsed = await turn("run-lapsed", new Date(Date.now() - 1))
    await turn("run-held", new Date(Date.now() + LEASE_MS))
    await turn("run-queued")

    expect(await endLapsedAgentRuns(host, { leaseMs: LEASE_MS })).toBe(1)

    expect(await read("run-lapsed")).toMatchObject({
      status: "cancelled",
      finishReason: "interrupted",
      attempt: 2,
      error: { code: "runtime.cancelled" },
    })
    expect((await read("run-held")).status).toBe("running")
    expect((await read("run-queued")).status).toBe("queued")
    expect(finished.map((run) => run.id)).toEqual(["run-lapsed"])
    // The claim rotated the token first: the runner that held the turn can write nothing.
    const stale = await storage.agents.runs
      .finish({
        projectId: PROJECT_ID,
        id: lapsed.id,
        executionToken: lapsed.execution?.token ?? "",
        status: "succeeded",
      })
      .catch((error: unknown) => error)
    expect(stale).toBeInstanceOf(Error)
  })

  // Guard proof: return after the first page, and the lapsed turn past it is never ended.
  test("reads past a page of runs that are still held", async () => {
    const { host, turn, read } = setup()
    for (let index = 0; index < 100; index += 1) {
      await turn(`run-held-${String(index).padStart(3, "0")}`, new Date(Date.now() + LEASE_MS))
    }
    await turn("run-lapsed", new Date(Date.now() - 1))

    expect(await endLapsedAgentRuns(host, { leaseMs: LEASE_MS })).toBe(1)
    expect((await read("run-lapsed")).status).toBe("cancelled")
  })

  /** A lapsed turn that read one message sent to it, after its first step. */
  const lapsedWithWork = async (steerId: string) => {
    const seeded = setup()
    const { storage, turn } = seeded
    const run = await turn("run-lapsed", new Date(Date.now() - 1))
    if (run.kind !== "conversation") throw new Error("Expected a turn.")
    const executionToken = run.execution?.token ?? ""
    const { threadId } = run
    await storage.agents.inbox.enqueue({
      id: "inbox-1",
      projectId: PROJECT_ID,
      threadId,
      messageId: "message-steer",
      authorPrincipal: AVA,
      mode: "steer",
      parts: [{ type: "text", text: "Only the west." }],
    })
    await storage.agents.inbox.takeSteers({
      projectId: PROJECT_ID,
      threadId,
      runId: run.id,
      authorPrincipal: AVA,
      executionToken,
      stepIndex: 1,
    })
    const said = (id: string, role: "user" | "assistant", text: string) => ({
      id,
      projectId: PROJECT_ID,
      threadId,
      runId: role === "assistant" ? run.id : null,
      role,
      parts: [{ type: "text" as const, text }],
    })
    await storage.agents.runs.saveWork({
      projectId: PROJECT_ID,
      id: run.id,
      executionToken,
      steps: [
        { step: 0, ended: true, messages: [said("step-1", "assistant", "Looking.")] },
        {
          step: 1,
          ended: true,
          messages: [
            said(steerId, "user", "Only the west."),
            said("step-2", "assistant", "The west"),
          ],
        },
        { step: 2, ended: true, messages: [said("step-3", "assistant", " is up.")] },
      ],
    })
    const thread = async () =>
      (await storage.agents.messages.list({ projectId: PROJECT_ID, threadId })).messages.map(
        ({ id, parts }) =>
          `${id}: ${parts.map((part) => part.type === "text" && part.text).join("")}`
      )
    return { ...seeded, thread }
  }

  // Guard proof: finish without getWork in endInterruptedAgentRun; a turn whose computer slept
  // loses every step it had done, and the message it read waits to be answered again.
  test("keeps the work the turn saved, with the messages it read", async () => {
    const { host, read, storage, thread } = await lapsedWithWork("message-steer")

    expect(await endLapsedAgentRuns(host, { leaseMs: LEASE_MS })).toBe(1)

    expect((await read("run-lapsed")).status).toBe("cancelled")
    expect(await thread()).toEqual([
      "step-1: Looking.",
      "message-steer: Only the west.",
      "step-2: The west is up.",
    ])
    expect(
      await storage.agents.inbox.list({ projectId: PROJECT_ID, threadId: "thread-run-lapsed" })
    ).toEqual([])
  })

  /** Runs the sweep as the orchestrator does, past the lease each pass that failed left. */
  const sweeps = async (host: Parameters<typeof endLapsedAgentRuns>[0], passes: number) => {
    let ended = 0
    for (let pass = 0; pass < passes; pass += 1) {
      const sweep = endLapsedAgentRuns(host, { leaseMs: LEASE_MS })
      ended += await underFakeTime(sweep, 50)
      jest.setSystemTime(Date.now() + LEASE_MS + 1_000)
    }
    return ended
  }

  // Guard proof: drop the attempts check from finishWithSavedWork; one second without storage, back
  // just in time to end the turn alone, deletes everything it did.
  test("keeps the saved work while storage fails, and ends the turn with it at the next pass", async () => {
    jest.useFakeTimers()
    spyOn(console, "error").mockImplementation(() => {})
    const { host, read, storage, thread } = await lapsedWithWork("message-steer")
    const transaction = spyOn(storage, "transaction")
    // As many as one attempt at ending the run makes.
    for (let failure = 0; failure < 4; failure += 1) {
      transaction.mockRejectedValueOnce(new Error("Connection ended."))
    }

    expect(await sweeps(host, 1)).toBe(0)
    expect((await read("run-lapsed")).status).toBe("running")

    expect(await sweeps(host, 1)).toBe(1)
    expect((await read("run-lapsed")).status).toBe("cancelled")
    expect(await thread()).toEqual([
      "step-1: Looking.",
      "message-steer: Only the west.",
      "step-2: The west is up.",
    ])
  })

  // Guard proof: drop SAVED_WORK_ATTEMPTS from finishWithSavedWork; work that storage fails on each
  // time keeps the turn running, and its conversation blocked, forever.
  test("ends the turn without its work once every attempt with it failed", async () => {
    jest.useFakeTimers()
    spyOn(console, "error").mockImplementation(() => {})
    const { host, read, storage, thread } = await lapsedWithWork("message-steer")
    // Ending the run works, keeping what it said does not.
    const transaction = storage.transaction.bind(storage)
    const failing: typeof storage.transaction = (run, options) =>
      transaction((tx) => {
        if (tx.agents) tx.agents.messages.append = () => Promise.reject(new Error("Too large."))
        return run(tx)
      }, options)
    spyOn(storage, "transaction").mockImplementation(failing as never)

    expect(await sweeps(host, 4)).toBe(0)
    expect((await read("run-lapsed")).status).toBe("running")

    expect(await sweeps(host, 1)).toBe(1)
    expect((await read("run-lapsed")).status).toBe("cancelled")
    expect(await thread()).toEqual([])
  })

  // Guard proof: rethrow whatever finishing with the work throws; the turn runs forever, and
  // nothing more is answered in its conversation.
  test("ends the turn without work that cannot be kept", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const { host, read, thread } = await lapsedWithWork("message-nobody-sent")

      expect(await endLapsedAgentRuns(host, { leaseMs: LEASE_MS })).toBe(1)
      expect((await read("run-lapsed")).status).toBe("cancelled")
      expect(await thread()).toEqual([])
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      logged.mockRestore()
    }
  })
})
