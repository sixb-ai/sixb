import { describe, expect, test } from "bun:test"
import { claimNextAgentRun } from "../src/agents"
import type { InMemoryStorage } from "../src/storage"
import { createTestAgentExecution } from "../src/testing"
import { seedAgentRun } from "./agent-run-session-contract"

const LEASE = "2099-01-01T00:00:00.000Z"

/** When a turn was asked for: minutes into a fixed day, so their order is the one each test sets. */
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute))

/** Another queued turn of the seeded project, in a thread of its own. */
async function queueTurn(
  storage: InMemoryStorage,
  projectId: string,
  id: string,
  createdAt: Date,
  options: { readonly onComputer?: boolean } = {}
) {
  await storage.agents.threads.create({
    id: `thread-${id}`,
    projectId,
    ownerPrincipal: { type: "system", id: "system" },
    ...(options.onComputer
      ? { runsOn: "computer", computer: { id: "laptop", name: "Laptop", folder: "/work" } }
      : {}),
  })
  return storage.agents.runs.create({
    id,
    projectId,
    executionId: await createTestAgentExecution(storage, { projectId, runId: id }),
    threadId: `thread-${id}`,
    triggerMessageId: `message-${id}`,
    spec: {
      model: { provider: "test", modelId: "test-model" },
      ...(options.onComputer ? { runsOn: "computer" as const } : {}),
    },
    createdAt,
  })
}

describe("claimNextAgentRun", () => {
  test("starts the oldest queued turn, under the claim's lease", async () => {
    // Seeded now, so after every turn queued at a fixed time.
    const { host, storage, run } = await seedAgentRun("newer")
    await queueTurn(storage, run.projectId, "older", at(1))

    const session = await claimNextAgentRun(host, { leaseExpiresAt: LEASE })
    session?.close()

    expect(session?.run).toMatchObject({ id: "older", status: "running", attempt: 1 })
    expect(session?.run.execution?.queueLeaseExpiresAt).toEqual(new Date(LEASE))
    await expect(
      storage.agents.runs.getById({ projectId: run.projectId, id: "newer" })
    ).resolves.toMatchObject({ status: "queued" })
  })

  // Reproduce: drop `excludeComputerTurns` from the claim's read; the turns waiting for a computer
  // fill it, and the cloud turn behind them is never claimed.
  test("finds a cloud turn however many older turns wait for a computer", async () => {
    const { host, storage, run } = await seedAgentRun("computer-0")
    await storage.agents.runs.finishQueued({
      projectId: run.projectId,
      id: run.id,
      status: "cancelled",
    })
    for (let index = 1; index <= 8; index += 1) {
      await queueTurn(storage, run.projectId, `computer-${index}`, at(index), { onComputer: true })
    }
    await queueTurn(storage, run.projectId, "cloud", at(9))

    const session = await claimNextAgentRun(host, { leaseExpiresAt: LEASE })
    session?.close()

    expect(session?.run.id).toBe("cloud")
  })

  // Reproduce: return null when a candidate's claim does; the second claim comes back empty.
  test("passes over a turn another claim started since it was read", async () => {
    const { host, storage, run } = await seedAgentRun("first")
    await queueTurn(storage, run.projectId, "second", at(1))

    // Both read the same two turns before either starts one.
    const sessions = await Promise.all([
      claimNextAgentRun(host, { leaseExpiresAt: LEASE }),
      claimNextAgentRun(host, { leaseExpiresAt: LEASE }),
    ])
    for (const session of sessions) session?.close()

    expect(sessions.map((session) => session?.run.id).sort()).toEqual(["first", "second"])
  })

  test("claims nothing once no turn is queued", async () => {
    const { host, run } = await seedAgentRun()
    const first = await claimNextAgentRun(host, { leaseExpiresAt: LEASE })
    first?.close()

    expect(first?.run.id).toBe(run.id)
    expect(await claimNextAgentRun(host, { leaseExpiresAt: LEASE })).toBeNull()
  })
})
