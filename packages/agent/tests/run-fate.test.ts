import { describe, expect, spyOn, test } from "bun:test"
import type { AgentRunSession } from "@sixb/core/internal/agents"
import { workKeeper } from "../src/run-fate"

type Work = Parameters<AgentRunSession["saveWork"]>[0]

const work = (steps: number): Work => [
  {
    id: `work-${steps}`,
    projectId: "project",
    threadId: "thread",
    runId: "run",
    role: "assistant",
    parts: [],
  },
]

/** A session whose saves each end when the test says so. */
function slowSession() {
  const saves: { readonly id: string; end(error?: Error): Promise<void> }[] = []
  const session = {
    run: { id: "run" },
    cancelled: new AbortController().signal,
    saveWork: (messages: Work) =>
      new Promise<void>((resolve, reject) => {
        saves.push({
          id: messages[0]?.id ?? "",
          async end(error) {
            if (error) reject(error)
            else resolve()
            await new Promise((next) => setImmediate(next))
          },
        })
      }),
  } as unknown as AgentRunSession
  return { keep: workKeeper(session), saves, ids: () => saves.map((save) => save.id) }
}

describe("a run's work, kept as it goes", () => {
  // Guard proof: save every step as it ends; on a slow connection saves pile up, and one that
  // arrives late puts older work over newer.
  test("is saved one at a time, the latest next", async () => {
    const { keep, saves, ids } = slowSession()
    keep(work(1))
    keep(work(2))
    keep(work(3))
    expect(ids()).toEqual(["work-1"])

    await saves[0]?.end()
    expect(ids()).toEqual(["work-1", "work-3"])
    await saves[1]?.end()
    expect(ids()).toEqual(["work-1", "work-3"])
  })

  test("is saved again after a save that failed", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { keep, saves, ids } = slowSession()
      keep(work(1))
      await saves[0]?.end(new Error("Storage is away."))
      expect(warn).toHaveBeenCalledTimes(1)

      keep(work(2))
      expect(ids()).toEqual(["work-1", "work-2"])
    } finally {
      warn.mockRestore()
    }
  })
})
