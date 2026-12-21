import { describe, expect, test } from "bun:test"
import { AgentExecutionLostError } from "@sixb/core/internal/agents"
import { holdChildLeases } from "../src/run-child"

interface FakeSession {
  renewLease(leaseExpiresAt: string): Promise<void>
}

const failingWith = (error: Error): FakeSession => ({
  renewLease: () => Promise.reject(error),
})

describe("a child's lease, held with its parent's", () => {
  test("is renewed with the parent's until released", async () => {
    const renewed: string[] = []
    const held = new Set<FakeSession>()
    const child: FakeSession = { renewLease: async (lease) => void renewed.push(lease) }

    const release = await holdChildLeases(
      held,
      () => "2026-01-01T00:01:00.000Z",
      () => {}
    )(child)

    expect(renewed).toEqual(["2026-01-01T00:01:00.000Z"])
    expect(held.has(child)).toBe(true)
    release()
    expect(held.has(child)).toBe(false)
  })

  // Red check: in holdChildLeases, refuse the child on any failed first renewal; a renewal that
  // gave up on its row's lock (55P03) then fails a child its runner still holds.
  test("keeps a child whose first renewal failed, for the next renewal to try again", async () => {
    const failures: unknown[] = []
    const held = new Set<FakeSession>()
    const blip = new Error("canceling statement due to lock timeout")
    const child = failingWith(blip)

    await holdChildLeases(
      held,
      () => "lease",
      (_, error) => failures.push(error)
    )(child)

    expect(held.has(child)).toBe(true)
    expect(failures).toEqual([blip])
  })

  test("refuses a child that is no longer this runner's", async () => {
    const held = new Set<FakeSession>()
    const child = failingWith(new AgentExecutionLostError("run-1"))

    const refused = await holdChildLeases(
      held,
      () => "lease",
      () => {}
    )(child).catch((error: unknown) => error)

    expect(refused).toBeInstanceOf(AgentExecutionLostError)
    expect(held.has(child)).toBe(false)
  })
})
