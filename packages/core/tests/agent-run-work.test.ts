import { describe, expect, test } from "bun:test"
import type { AgentMessagePart } from "../src/agents/message"
import { joinRunWork } from "../src/agents/run-work"
import type { AppendAgentMessageInput } from "../src/storage"

const START: AgentMessagePart = { type: "step-start" }
const text = (said: string): AgentMessagePart => ({ type: "text", text: said })

const message = (
  id: string,
  role: "user" | "assistant",
  parts: readonly AgentMessagePart[]
): AppendAgentMessageInput => ({
  id,
  projectId: "project",
  threadId: "thread",
  runId: "run",
  role,
  parts,
})

describe("a run's steps, joined", () => {
  // Guard proof: push every message as it is in joinRunWork; one answer reads as a message a step.
  test("are one answer up to each message read on the way", () => {
    const steps = [
      { messages: [message("a", "assistant", [START, text("Looking.")])] },
      { messages: [message("b", "assistant", [START, text("Found it.")])] },
      {
        messages: [
          message("steer", "user", [text("Only the west.")]),
          message("c", "assistant", [START, text("The west is up.")]),
        ],
      },
    ]
    const before = structuredClone(steps)

    expect(joinRunWork(steps)).toEqual([
      message("a", "assistant", [START, text("Looking."), START, text("Found it.")]),
      message("steer", "user", [text("Only the west.")]),
      message("c", "assistant", [START, text("The west is up.")]),
    ])
    // The next save, or the end, joins the same steps again.
    expect(steps).toEqual(before)
  })

  // Guard proof: drop the filter from joinRunWork; a step the model said nothing in is an empty
  // message. Filter each step instead of the joined answer; the steps after it are counted wrong.
  test("leave out an answer that holds nothing, not the step", () => {
    const nothing = (id: string) => ({ messages: [message(id, "assistant", [START])] })
    expect(joinRunWork([nothing("a")])).toEqual([])
    expect(
      joinRunWork([nothing("a"), { messages: [message("b", "assistant", [START, text("Hi.")])] }])
    ).toEqual([message("a", "assistant", [START, START, text("Hi.")])])
  })
})
