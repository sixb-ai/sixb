import type { AgentMessagePart, AgentStepRequestSize } from "@sixb/core"
import {
  AGENT_MESSAGE_CONTENT_VERSION,
  type AgentChildQuestionsPart,
  type AgentKeyedChildQuestion,
  type AgentRunSession,
  createAgentMessageId,
  toModelMessages,
} from "@sixb/core/internal/agents"
import { isJsonObject, type ModelAssistantPart, type ModelMessage } from "@sixb/core/models"
import type {
  AgentInboxItemRecord,
  AgentMessageRecord,
  AppendAgentMessageInput,
  ConversationAgentRunRecord,
  Principal,
} from "@sixb/core/storage"
import { renderCurrentTime, type SentSettings } from "./agent-prompt"
import { conversationAuthors, type ConversationReaders } from "./message-authors"
import { type AgentToolOutputFileOf, agentTraceFromStepContent } from "./model-adapters"
import type { TurnChildren } from "./run-agent-turn"

/** What the turn read at one of its step boundaries: which step, and what it read, in order. */
export interface TurnInboxDelivery {
  /** The step the messages came after: its own count of the steps the turn completed. */
  readonly afterSteps: number
  /** The steers. */
  readonly items: readonly AgentInboxItemRecord[]
  /** Then the questions of its sub-agents. */
  readonly questions: readonly AgentChildQuestionsPart[]
}

/** What the turn's inbox reads from: the thread as the turn started, who reads it, its children. */
interface TurnInboxContext {
  readonly retainedMessages: readonly AgentMessageRecord[]
  readonly conversation?: ConversationReaders
  readonly children?: Pick<TurnChildren, "waiting" | "unread">
  readonly project: SentSettings
}

/**
 * What reaches a turn while it runs, read at its step boundaries: mid-run steers, drained from its
 * session's inbox, and its sub-agents' questions.
 *
 * Every steer a turn reads is claimed by its run and its step, so a step that reads twice reads
 * once, and a turn that never writes one releases it (see AgentRunSession.finish). The messages
 * here are what the model read, projected the way the next turn's replay of `agent_messages`
 * projects it, so both send the same bytes.
 */
export class TurnInbox {
  readonly #deliveries: TurnInboxDelivery[] = []
  #read: AgentInboxItemRecord[] = []
  readonly #context: TurnInboxContext
  /**
   * The question the conversation already says each sub-agent is paused on, by its key: the next
   * read tells of the others. Undefined once it did, until the turn compacts.
   */
  #told: ReadonlyMap<string, string> | undefined

  constructor(
    private readonly session: AgentRunSession,
    context: TurnInboxContext
  ) {
    this.#context = context
    this.#told = pausedQuestions(context.retainedMessages.flatMap((message) => message.parts))
  }

  /** What the turn read, in order. */
  get deliveries(): readonly TurnInboxDelivery[] {
    return this.#deliveries
  }

  /**
   * The turn compacted what came before it, a sub-agent's question perhaps with it: the next read
   * tells of those still paused again.
   */
  compacted(): void {
    this.#told = pausedQuestions(this.#deliveries.flatMap((delivery) => delivery.questions))
  }

  /**
   * The messages the model reads after `afterSteps` steps; none when nothing waits. `afterAnswer`
   * marks a read that came as the model answered, which the next request follows with one more
   * step: it alone reads the questions no `wait` returned.
   */
  async take(
    afterSteps: number,
    options: { readonly afterAnswer?: boolean } = {}
  ): Promise<readonly ModelMessage[]> {
    const [items, questions] = await Promise.all([
      this.session.inbox.takeSteers({
        stepIndex: afterSteps,
        ...(options.afterAnswer ? { afterAnswer: true } : {}),
      }),
      options.afterAnswer ? this.#unread() : this.#paused(),
    ])
    return this.#deliver(afterSteps, items, questions)
  }

  /**
   * What a step asked again reads on top of what `take` gave it, as the provider refused its first
   * request: the paused sub-agents compacting that request left out.
   */
  async takeAgain(afterSteps: number): Promise<readonly ModelMessage[]> {
    return this.#deliver(afterSteps, [], await this.#paused())
  }

  #deliver(
    afterSteps: number,
    items: readonly AgentInboxItemRecord[],
    questions: readonly AgentChildQuestionsPart[]
  ): readonly ModelMessage[] {
    if (items.length === 0 && questions.length === 0) return []

    this.#deliveries.push({ afterSteps, items, questions })
    this.#read = [...this.#read, ...items]
    return [
      ...steerModelMessages(items, this.#context, this.#read),
      ...toModelMessages([{ role: "assistant", parts: questions }]),
    ]
  }

  async #unread(): Promise<readonly AgentChildQuestionsPart[]> {
    const questions = (await this.#context.children?.unread()) ?? []
    return questions.length === 0
      ? []
      : [{ type: "child-questions", questions: questions.map(keyedQuestion) }]
  }

  async #paused(): Promise<readonly AgentChildQuestionsPart[]> {
    const told = this.#told
    if (!told) return []

    this.#told = undefined
    const waiting = (await this.#context.children?.waiting()) ?? []
    const questions = waiting.filter((question) => told.get(question.key) !== question.id)
    return questions.length === 0
      ? []
      : [{ type: "child-questions", waiting: true, questions: questions.map(keyedQuestion) }]
  }
}

/**
 * The question each sub-agent is paused on, by its key, as these parts tell it. A message the Agent
 * sent it since settles that: if it is still paused, the run that took the answer failed, and the
 * Agent is told again.
 */
function pausedQuestions(parts: readonly AgentMessagePart[]): ReadonlyMap<string, string> {
  const paused = new Map<string, string>()
  for (const part of parts) {
    if (part.type === "child-questions" && part.waiting) {
      for (const question of part.questions) paused.set(question.key, question.id)
    }
    const messaged = messagedChildKey(part)
    if (messaged !== undefined) paused.delete(messaged)
  }
  return paused
}

/** The sub-agent this call reached, when it is a `message_agent` that did. */
function messagedChildKey(part: AgentMessagePart): string | undefined {
  if (part.type !== "tool-call" || part.toolName !== "message_agent") return undefined
  if (part.state !== "output-available" || !isJsonObject(part.input)) return undefined

  const { key } = part.input
  // As the tool reads it.
  return typeof key === "string" ? key.trim() : undefined
}

/** What the thread keeps of a question. */
function keyedQuestion({ id, key, text }: AgentKeyedChildQuestion): AgentKeyedChildQuestion {
  return { id, key, text }
}

/**
 * A steer's parts as one user message, projected as a later turn replays it. A steer carries text
 * and context only: storage refuses a file, whose text a later turn derives from the attachments it
 * prepares, so the bytes could not be the same.
 */
function steerModelMessages(
  items: readonly AgentInboxItemRecord[],
  context: TurnInboxContext,
  read: readonly AgentInboxItemRecord[]
): readonly ModelMessage[] {
  if (items.length === 0) return []

  // Who wrote them, as the thread reads once they are saved: the turn appends each steer to the
  // conversation a later turn replays, so the same authors close the same messages.
  const authors = context.conversation
    ? conversationAuthors({
        conversation: context.conversation,
        messages: [...context.retainedMessages, ...read.map(savedRecord)],
      }).byMessageId
    : undefined

  const closing = new Map<string, string>()
  for (const item of items) {
    const sent = renderCurrentTime(item.createdAt, {
      timeZone: item.timeZone ?? context.project.timeZone,
      locale: item.locale ?? context.project.locale,
    })
    closing.set(item.messageId, [sent, authors?.get(item.messageId)].filter(Boolean).join("\n"))
  }

  return toModelMessages(
    items.map((item) => ({ id: item.messageId, role: "user" as const, parts: item.parts })),
    { userMessageSuffix: (message) => (message.id ? closing.get(message.id) : undefined) }
  )
}

/** A steer as the conversation holds it once the turn appends it: what its authors read from. */
function savedRecord(item: AgentInboxItemRecord): AgentMessageRecord {
  return {
    id: item.messageId,
    projectId: item.projectId,
    threadId: item.threadId,
    runId: null,
    role: "user",
    authorPrincipal: item.authorPrincipal,
    seq: 0,
    parts: item.parts,
    contentVersion: AGENT_MESSAGE_CONTENT_VERSION,
    createdAt: item.createdAt,
  }
}

/**
 * What one step of a turn adds to its conversation, as `agent_messages` rows: the steers read right
 * before it, each as its own user message, then the step, after its sub-agents' questions read
 * there. RunWork joins the steps between two steers into one assistant message.
 *
 * What no step followed is in none: finishing without a steer's message releases it back to the
 * thread's inbox, and the next turn reads a question again.
 */
export function turnStepMessages(input: {
  readonly stepIndex: number
  /** All the step produced, or what it got to. */
  readonly content: readonly ModelAssistantPart[]
  /** What its calls without a result say. */
  readonly missingToolResultText?: string
  readonly run: ConversationAgentRunRecord
  readonly deliveries: readonly TurnInboxDelivery[]
  /** The first step whose request the context guard reduced: it and those after it are marked. */
  readonly reducedFromStep?: number
  /** What its request carried. */
  readonly request?: AgentStepRequestSize
  readonly outputFileOf?: AgentToolOutputFileOf
  readonly authorPrincipal?: Principal
}): readonly AppendAgentMessageInput[] {
  const { stepIndex, run, outputFileOf, missingToolResultText } = input
  const messages: AppendAgentMessageInput[] = []
  let reply: AgentMessagePart[] = []
  const pushReply = () => {
    if (reply.length === 0) return

    messages.push({
      id: createAgentMessageId(),
      projectId: run.projectId,
      threadId: run.threadId,
      runId: run.id,
      role: "assistant",
      parts: reply,
      ...(input.authorPrincipal === undefined ? {} : { authorPrincipal: input.authorPrincipal }),
    })
    reply = []
  }

  for (const { afterSteps, items, questions } of input.deliveries) {
    if (afterSteps !== stepIndex) continue

    if (items.length > 0) {
      pushReply()
      messages.push(...items.map(savedSteer))
    }
    reply.push(...questions)
  }

  const trace = agentTraceFromStepContent(input.content, {
    errorDetails: { threadId: run.threadId, runId: run.id },
    outputFileOf,
    missingToolResultText,
  })
  reply.push(
    ...markStepRequest(trace, {
      reduced: input.reducedFromStep !== undefined && stepIndex >= input.reducedFromStep,
      size: input.request,
    })
  )
  pushReply()
  return messages
}

/**
 * A steer as the thread keeps it: a user message of no run, authored by whoever sent it, with the
 * time zone and locale its `<sixb_current_time>` was rendered in.
 */
function savedSteer(item: AgentInboxItemRecord): AppendAgentMessageInput {
  const metadata =
    item.timeZone === undefined && item.locale === undefined
      ? undefined
      : {
          ...(item.timeZone === undefined ? {} : { timeZone: item.timeZone }),
          ...(item.locale === undefined ? {} : { locale: item.locale }),
        }
  return {
    id: item.messageId,
    projectId: item.projectId,
    threadId: item.threadId,
    runId: null,
    role: "user",
    parts: item.parts,
    authorPrincipal: item.authorPrincipal,
    createdAt: item.createdAt,
    ...(metadata === undefined ? {} : { metadata }),
  }
}

/**
 * Record on a step's start what the next turn reads of its request: that the turn reduced it, for
 * an estimate not to go by what that call read, and what it carried, for the context meter to read
 * the system prompt and tools the latest one sent.
 */
export function markStepRequest(
  step: readonly AgentMessagePart[],
  request: { readonly reduced: boolean; readonly size?: AgentStepRequestSize }
): readonly AgentMessagePart[] {
  return step.map((part) =>
    part.type === "step-start"
      ? {
          type: "step-start",
          ...(request.reduced ? { reducedRequest: true } : {}),
          ...(request.size ? { request: request.size } : {}),
        }
      : part
  )
}
