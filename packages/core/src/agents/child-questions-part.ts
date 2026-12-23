import type { AgentChildQuestionsPart } from "./message"

/**
 * What the model reads for an {@link AgentChildQuestionsPart}. The live delivery and every later
 * turn's replay both project it here, so they send the same bytes. The sub-agents' text is escaped:
 * it must not close the block or pass for one of Sixb's own.
 */
export function childQuestionsInstruction(part: AgentChildQuestionsPart): string {
  const [tag, lead] = part.waiting
    ? [
        "sixb_waiting_children",
        "These sub-agents of earlier turns paused on a question. Once you have an answer, send it with message_agent and the key: the sub-agent continues where it stopped.",
      ]
    : [
        "sixb_child_questions",
        "Your sub-agents ask you, and wait for your answer. Answer each with message_agent and its key, from what you know or the project's data, or tell it to go on with its best assumption. Ask the user with ask only when only they can answer, once your other children finish.",
      ]
  const lines = part.questions.map(
    (question) => `- ${escapeText(question.key)} asks: ${escapeText(question.text)}`
  )
  return [`<${tag}>`, lead, ...lines, `</${tag}>`].join("\n")
}

function escapeText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}
