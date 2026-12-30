import { describe, expect, spyOn, test } from "bun:test"
import type { AgentRunSession } from "@sixb/core/internal/agents"
import type { AppendAgentMessageInput } from "@sixb/core/storage"
import { RunWork } from "../src/run-work"

const said = (text: string): readonly AppendAgentMessageInput[] => [
  {
    id: text,
    projectId: "project",
    threadId: "thread",
    runId: "run",
    role: "assistant",
    parts: [{ type: "text", text }],
  },
]

/** A session whose saves each end when the test says so. */
function slowSession() {
  const saves: { readonly steps: string[]; end(error?: Error): Promise<void> }[] = []
  const session = {
    run: { id: "run" },
    cancelled: new AbortController().signal,
    saveWork: (steps: Parameters<AgentRunSession["saveWork"]>[0]) =>
      new Promise<void>((resolve, reject) => {
        saves.push({
          steps: steps.map(({ step, messages }) => `${step}: ${messages[0]?.id}`),
          async end(error) {
            if (error) reject(error)
            else resolve()
            await new Promise((next) => setImmediate(next))
          },
        })
      }),
  } as unknown as AgentRunSession
  return { work: new RunWork(session), saves, sent: () => saves.map((save) => save.steps) }
}

describe("a run's work, kept as it goes", () => {
  // Guard proof: save every step as it is kept; on a slow connection saves pile up, and one that
  // arrives late puts an older version of a step over the newer.
  test("saves each step once, one request at a time", async () => {
    const { work, saves, sent } = slowSession()
    work.keep(0, said("asked"))
    work.keep(0, said("answered"))
    work.keep(1, said("next"))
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

  // Guard proof: drop a failed save's steps in RunWork; the step it held is missing from what the
  // run is ended with. Put them over the steps kept since; a call that answered reads unanswered.
  test("sends the steps of a save that failed with the next", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { work, saves, sent } = slowSession()
      work.keep(0, said("first"))
      await saves[0]?.end(new Error("Storage is away."))
      expect(warn).toHaveBeenCalledTimes(1)
      expect(saves).toHaveLength(1)

      work.keep(1, said("asked"))
      work.keep(1, said("answered"))
      await saves[1]?.end(new Error("Storage is still away."))
      expect(sent().slice(1)).toEqual([
        ["0: first", "1: asked"],
        ["0: first", "1: answered"],
      ])
    } finally {
      warn.mockRestore()
    }
  })
})
