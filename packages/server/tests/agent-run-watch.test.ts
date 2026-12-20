import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { AgentRunWatch } from "../src/routes/ws/agent-run-watch"

type Run = Parameters<AgentRunWatch["start"]>[0]

const runOf = (status: Run["status"], attempt = 1): Run => ({
  id: "run_1",
  projectId: "project",
  kind: "conversation",
  threadId: "thread_1",
  triggerMessageId: "message_1",
  status,
  attempt,
  streamId: "run_1",
  createdAt: "2026-06-27T16:00:00.000Z",
})

describe("AgentRunWatch", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  // Reproduce: send every row read, or keep reading after an end: either list grows.
  test("says each change once, and stops reading once the run ended", async () => {
    let row = runOf("queued")
    let reads = 0
    const changes: string[] = []
    const watch = new AgentRunWatch({
      read: async () => {
        reads += 1
        return row
      },
      onChange: (run) => changes.push(run.status),
    })

    watch.start(row)
    await pass(2_000)
    expect(changes).toEqual([])

    row = runOf("running")
    await pass(2_000)
    await pass(2_000)
    expect(changes).toEqual(["running"])

    row = runOf("succeeded")
    await pass(2_000)
    const readsAtEnd = reads
    await pass(60_000)
    expect(changes).toEqual(["running", "succeeded"])
    expect(reads).toBe(readsAtEnd)
  })

  // Reproduce: ignore `heardStream` in `look`; a turn that streams costs a read every two seconds.
  test("reads nothing while the stream speaks, and again once it falls silent", async () => {
    let reads = 0
    const watch = new AgentRunWatch({
      read: async () => {
        reads += 1
        return runOf("running")
      },
      onChange: () => undefined,
    })

    watch.start(runOf("running"))
    for (let chunk = 0; chunk < 5; chunk += 1) {
      watch.heard()
      await pass(2_000)
    }
    expect(reads).toBe(0)

    await pass(2_000)
    expect(reads).toBe(1)
    watch.stop()
  })

  // Reproduce: leave `schedule` out of the failure; one failed read ends the watch for good.
  test("keeps watching after a failed read", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined)
    let failing = true
    const changes: string[] = []
    const watch = new AgentRunWatch({
      read: async () => {
        if (failing) throw new Error("storage away")
        return runOf("succeeded")
      },
      onChange: (run) => changes.push(run.status),
    })

    watch.start(runOf("running"))
    await pass(2_000)
    failing = false
    await pass(2_000)
    expect(changes).toEqual(["succeeded"])
    expect(errors).toHaveBeenCalledTimes(1)
    errors.mockRestore()
  })
})

/** Lets time pass, then the read it started. */
async function pass(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms)
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
}
