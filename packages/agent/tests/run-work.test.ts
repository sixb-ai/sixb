import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { AgentExecutionLostError, type AgentRunSession } from "@sixb/core/internal/agents"
import type { SaveAgentRunStepWork } from "@sixb/core/storage"
import { RunWork } from "../src/run-work"

const step = (index: number, text: string): SaveAgentRunStepWork => ({
  step: index,
  ended: true,
  messages: [
    {
      id: text,
      projectId: "project",
      threadId: "thread",
      runId: "run",
      role: "assistant",
      parts: [{ type: "text", text }],
    },
  ],
})

/** A session whose saves each end when the test says so. */
function slowSession() {
  const saves: { readonly steps: string[]; end(error?: Error): Promise<void> }[] = []
  const session = {
    run: { id: "run" },
    cancelled: new AbortController().signal,
    saveWork: (steps: readonly SaveAgentRunStepWork[]) =>
      new Promise<void>((resolve, reject) => {
        saves.push({
          steps: steps.map(({ step, messages }) => `${step}: ${messages[0]?.id}`),
          async end(error) {
            if (error) reject(error)
            else resolve()
            await settled()
          },
        })
      }),
  } as unknown as AgentRunSession
  return { work: new RunWork(session), saves, sent: () => saves.map((save) => save.steps) }
}

/** What follows a promise that settled, without a timer: these tests hold them. */
async function settled() {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
}

afterEach(() => {
  jest.useRealTimers()
})

describe("a run's work, kept as it goes", () => {
  // Guard proof: save every step as it is kept; on a slow connection saves pile up.
  test("saves each step once, one request at a time", async () => {
    const { work, saves, sent } = slowSession()
    work.keep(step(0, "asked"))
    work.keep(step(0, "answered"))
    work.keep(step(1, "next"))
    expect(sent()).toEqual([["0: asked"]])

    await saves[0]?.end()
    expect(sent()).toEqual([["0: asked"], ["0: answered", "1: next"]])
    await saves[1]?.end()
    expect(saves).toHaveLength(2)
    expect(work.messages.flatMap((message) => message.parts)).toEqual([
      { type: "text", text: "answered" },
      { type: "text", text: "next" },
    ])
  })

  // Guard proof: wait for the next step to make up for a failed save in RunWork; a call whose save
  // failed runs unrecorded for as long as its tool does. Put the failed steps over those kept since;
  // a call that answered reads unanswered.
  test("makes a save that failed again, with the steps kept since", async () => {
    jest.useFakeTimers()
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { work, saves, sent } = slowSession()
      work.keep(step(0, "first"))
      work.keep(step(1, "asked"))
      await saves[0]?.end(new Error("Storage is away."))
      expect(warn).toHaveBeenCalledTimes(1)

      work.keep(step(1, "answered"))
      expect(saves).toHaveLength(1)
      jest.advanceTimersByTime(500)
      await settled()
      expect(sent().slice(1)).toEqual([["0: first", "1: answered"]])

      // Again, further apart.
      await saves[1]?.end(new Error("Storage is still away."))
      jest.advanceTimersByTime(999)
      await settled()
      expect(saves).toHaveLength(2)
      jest.advanceTimersByTime(1)
      await settled()
      expect(sent()[2]).toEqual(["0: first", "1: answered"])
      await saves[2]?.end()
    } finally {
      warn.mockRestore()
    }
  })

  // Guard proof: drop close() from RunWork, or from where its run was lost; a run that ended is
  // still being saved.
  test("saves nothing once the run is over, or another runner's", async () => {
    jest.useFakeTimers()
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const over = slowSession()
      over.work.keep(step(0, "first"))
      await over.saves[0]?.end(new Error("Storage is away."))
      over.work.close()

      const lost = slowSession()
      lost.work.keep(step(0, "first"))
      await lost.saves[0]?.end(new AgentExecutionLostError("run"))
      expect(warn).toHaveBeenCalledTimes(1)

      for (const { work, saves } of [over, lost]) {
        work.keep(step(1, "next"))
        jest.advanceTimersByTime(60_000)
        await settled()
        expect(saves).toHaveLength(1)
        expect(work.messages).toHaveLength(1)
      }
    } finally {
      warn.mockRestore()
    }
  })
})
