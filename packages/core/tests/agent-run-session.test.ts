import { afterEach, describe, expect, jest, test } from "bun:test"
import {
  AgentFinalizationError,
  AgentRunRefusedError,
  claimAgentRun,
  publishAgentRunCancel,
  requestAgentRunCancel,
} from "../src/agents"
import { InMemoryBroker } from "../src/broker"
import type { InMemoryStorage } from "../src/storage"
import { createTestAgentExecution } from "../src/testing"
import { describeAgentRunSessionContract, seedAgentRun } from "./agent-run-session-contract"

const LEASE = "2099-01-01T00:00:00.000Z"

afterEach(() => {
  jest.useRealTimers()
})

describeAgentRunSessionContract(claimAgentRun)

// How the in-process session uses storage itself: a session over HTTP retries on its own terms.
describe("an in-process run session", () => {
  // In process the broker carries a cancel at once; a runner over HTTP hears it at its renewal.
  test("is cancelled through the broker with its own run, and with a run named in cancelWith", async () => {
    const { host, broker, run } = await seedAgentRun()
    const session = await claimAgentRun(host, {
      run,
      leaseExpiresAt: LEASE,
      cancelWith: ["parent-run"],
    })
    if (!session) throw new Error("Expected the run to be claimed.")
    const cancelled = new Promise<void>((resolve) =>
      session.cancelled.addEventListener("abort", () => resolve(), { once: true })
    )

    await publishAgentRunCancel(broker, { projectId: run.projectId, runId: "parent-run" })

    await cancelled
    expect(session.cancelled.aborted).toBe(true)
    session.close()
  })

  // Reproduce: schedule no look in `watchAgentRunCancel`. The run goes on until its lease is renewed.
  test.each(["run-1", "parent-run"])(
    "is cancelled within two seconds by another process no broker is shared with, through %s",
    async (cancelledId) => {
      const { host, storage, run } = await seedAgentRun("run-1")
      const parent = await seedAgentRun("parent-run", storage)
      await claimAgentRun(parent.host, { run: parent.run, leaseExpiresAt: LEASE })

      jest.useFakeTimers()
      const session = await claimAgentRun(host, {
        run,
        leaseExpiresAt: LEASE,
        cancelWith: ["parent-run"],
      })
      if (!session) throw new Error("Expected the run to be claimed.")
      const elsewhere = { ...host, broker: new InMemoryBroker(), storage: storage.agents }
      await requestAgentRunCancel(elsewhere, cancelledId)
      expect(session.cancelled.aborted).toBe(false)

      const cancelled = new Promise<void>((resolve) =>
        session.cancelled.addEventListener("abort", () => resolve(), { once: true })
      )
      jest.advanceTimersByTime(2_000)
      await cancelled
      await session.close()
    }
  )

  test("retries a transient storage failure, and gives up after 850ms", async () => {
    const { host, storage, run } = await seedAgentRun()
    const session = await claimAgentRun(host, { run, leaseExpiresAt: LEASE })
    if (!session) throw new Error("Expected the run to be claimed.")
    // A finished turn settles its inbox, its messages and its end in one transaction, so the blip
    // that proves the retry is the transaction's: storage is unavailable for the whole of it.
    const transaction = storage.transaction.bind(storage)
    let failures = 1
    storage.transaction = async (run, options) => {
      if (failures-- > 0) throw new Error("storage blip")
      return transaction(run, options)
    }

    // One blip, absorbed.
    expect((await session.finish({ status: "succeeded" })).status).toBe("succeeded")

    const { host: downHost, storage: down, run: other } = await seedAgentRun("run-2")
    const stuck = await claimAgentRun(downHost, { run: other, leaseExpiresAt: LEASE })
    if (!stuck) throw new Error("Expected the run to be claimed.")
    let attempts = 0
    down.transaction = async () => {
      attempts += 1
      throw new Error("storage down")
    }
    jest.useFakeTimers()
    const start = Date.now()
    let outcome: unknown
    void stuck.finish({ status: "succeeded" }).catch((error: unknown) => {
      outcome = error
    })
    // Each step takes one real event-loop turn, then moves fake time on.
    for (let step = 0; step < 100 && outcome === undefined; step += 1) {
      await new Promise<void>((resolve) => {
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = () => {
          port1.close()
          port2.close()
          resolve()
        }
        port2.postMessage(null)
      })
      if (outcome === undefined) jest.advanceTimersByTime(50)
    }
    expect(outcome).toBeInstanceOf(AgentFinalizationError)
    expect(attempts).toBe(4)
    // The backoff is 50 + 200 + 600ms: shortened or stretched, this fails.
    expect(Date.now() - start).toBeGreaterThanOrEqual(850)
    expect(Date.now() - start).toBeLessThan(1_000)
    session.close()
    stuck.close()
  })

  // Guard proof: call withTurnArtifacts once, before finishWithRetries; the saved reply lists nothing.
  test("saves what a command left running publishes before the turn's end is stored", async () => {
    const { host, storage, run } = await seedAgentRun()
    const session = await claimAgentRun(host, { run, leaseExpiresAt: LEASE })
    if (!session) throw new Error("Expected the run to be claimed.")
    const owner = { type: "user", id: "user-1" } as const
    const transaction = storage.transaction.bind(storage)
    storage.transaction = async () => {
      storage.transaction = transaction
      await storage.artifacts.create({
        projectId: run.projectId,
        id: "art_late000001",
        kind: "document",
        owner,
        turnRunId: run.id,
        version: {
          title: "Q3 review",
          entry: "document.md",
          files: [],
          outline: { kind: "document", headings: [] },
          references: [],
          author: owner,
          origin: { threadId: run.threadId, runId: run.id },
          updatedAt: new Date("2026-12-29T09:00:00.000Z"),
        },
      })
      throw new Error("storage blip")
    }

    await session.finish({ status: "succeeded" }, [
      {
        id: "message-answer",
        projectId: run.projectId,
        threadId: run.threadId,
        runId: run.id,
        role: "assistant",
        parts: [{ type: "text", text: "Done." }],
      },
    ])
    const saved = await storage.agents.messages.getById({
      projectId: run.projectId,
      id: "message-answer",
    })
    expect(saved?.parts).toMatchObject([
      { type: "text" },
      { type: "artifacts", artifacts: [{ artifactId: "art_late000001" }] },
    ])
    session.close()
  })

  // The worker asks for its model inside its preparation, which retries a blip in place. Cache the
  // rejected read of the run's model-call accounting in the session; the second ask fails too.
  test("reads the run's model-call accounting on first use, again after a failed read", async () => {
    const { host, storage, run } = await seedAgentRun()
    const session = await claimAgentRun(host, { run, leaseExpiresAt: LEASE })
    if (!session) throw new Error("Expected the run to be claimed.")
    const getById = storage.executions.getById.bind(storage.executions)
    let failures = 1
    storage.executions.getById = async (input) => {
      if (failures-- > 0) throw new Error("storage blip")
      return getById(input)
    }

    const ref = { provider: "test", modelId: "test-model" }
    expect(await session.models.language(ref).catch((error: unknown) => error)).toBeInstanceOf(
      Error
    )
    expect((await session.models.language(ref)).modelId).toBe("test-model")
    session.close()
  })

  // Guard proof: drop the thread check from the session's workspace.transition; the run recreates
  // the other thread's workspace, which storage allows on any idle thread.
  test("moves only its own thread's workspace", async () => {
    const { host, storage, run } = await seedAgentRun()
    const otherThread = await workspaceToRecover(storage, run.projectId)
    const session = await claimAgentRun(host, { run, leaseExpiresAt: LEASE })
    if (!session) throw new Error("Expected the run to be claimed.")

    const refused = await session.workspace
      .transition({
        action: "recreate",
        id: otherThread,
        expectedSandboxName: "sixb-sb-other",
        name: "sixb-sb-taken",
      } as never)
      .catch((error: unknown) => error)

    expect(refused).toBeInstanceOf(AgentRunRefusedError)
    const thread = await storage.agents.threads.getById({
      projectId: run.projectId,
      id: otherThread,
    })
    expect(thread?.sandboxState).toMatchObject({ name: "sixb-sb-other", status: "busy" })
    session.close()
  })
})

/** Another thread whose workspace needs recovering: its run acquired it, then ended. */
async function workspaceToRecover(storage: InMemoryStorage, projectId: string): Promise<string> {
  const threadId = "thread-other"
  await storage.agents.threads.create({
    id: threadId,
    projectId,
    ownerPrincipal: { type: "system", id: "system" },
    sandboxParams: { clientId: "acme" },
  })
  const executionId = await createTestAgentExecution(storage, { projectId, runId: "run-other" })
  await storage.agents.runs.create({
    id: "run-other",
    projectId,
    executionId,
    threadId,
    triggerMessageId: "message-other",
    spec: { model: { provider: "test", modelId: "test-model" } },
  })
  const execution = { token: "other", leaseExpiresAt: new Date(LEASE) }
  await storage.agents.runs.start({ projectId, id: "run-other", execution })

  await storage.agents.threads.transitionSandbox({
    projectId,
    id: threadId,
    action: "acquire",
    runId: "run-other",
    executionToken: "other",
    name: "sixb-sb-other",
    sourceFingerprint: "a".repeat(64),
  })
  await storage.agents.runs.finish({
    projectId,
    id: "run-other",
    executionToken: "other",
    status: "failed",
  })
  return threadId
}
