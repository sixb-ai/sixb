import type { AgentRunStepWork, AppendAgentMessageInput } from "../storage/agents/types"

/**
 * What a run did, as the messages its conversation keeps: its steps in order, neighboring answers
 * joined into one, up to each message it read on the way. An answer that holds nothing is left out.
 */
export function joinRunWork(
  steps: readonly Pick<AgentRunStepWork, "messages">[]
): readonly AppendAgentMessageInput[] {
  const joined: AppendAgentMessageInput[] = []
  for (const message of steps.flatMap((step) => step.messages)) {
    const last = joined.at(-1)
    if (message.role === "assistant" && last?.role === "assistant") {
      joined[joined.length - 1] = { ...last, parts: [...last.parts, ...message.parts] }
    } else {
      joined.push(message)
    }
  }
  return joined.filter(
    (message) =>
      message.role !== "assistant" || message.parts.some((part) => part.type !== "step-start")
  )
}
