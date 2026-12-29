import type { AgentPublishedArtifact } from "@sixb/client"
import { type FileSource, messageFileSource } from "../artifacts/file-source"
import { isApprovalOutcomeMessage } from "./approvals"
import type { LiveInboxRead, LiveRunState } from "./live-run"
import { knownName, type MessageAuthor, principalKey } from "./message-authors"
import {
  type NormalizedFile,
  type NormalizedPart,
  type NormalizedTool,
  toolResultFiles,
} from "./parts"
import type { ActiveTurnPresentation } from "./run-presentation"
import { type AgentToolViewProps, toolViewProps } from "./tool-views/define"
import type {
  AgentContextEntryInput,
  AgentContextInput,
  AgentFileRef,
  AgentMessage,
  AgentRun,
  AgentThread,
} from "./types"

// The conversation as one list: saved messages, the message the reader just sent, and the reply
// streaming in, each with a key that survives the handoff to its saved copy. `useAgentConversation`
// and the observer view build it with `conversationMessages`, and `Transcript` draws it.

/** Reads a saved file of a message: its URLs, or `load()` for its bytes with the reader's rights. */
export type AgentFileSource = FileSource

/** A file in a message. Its source exists once the message is saved. */
export interface AgentConversationFile {
  readonly fileRef: AgentFileRef
  readonly source?: AgentFileSource
}

/**
 * One tool call of a reply, as it streams or as it was saved. Its `state` says which of the call's
 * input, output and error it holds, as for a tool's view; no tool types them here.
 */
export type AgentConversationToolPart = {
  readonly type: "tool"
  readonly toolName: string
  readonly toolCallId?: string
  /** Files in a saved rich result, such as the image `view_file` prepared for the model. */
  readonly files?: readonly AgentConversationFile[]
  /** The whole output, saved as a file when it was too large for the model's context. */
  readonly outputFile?: AgentConversationFile
} & AgentToolViewProps

/**
 * What a message says, in order. Two text parts in a row are two steps of the reply; the built-in
 * chat shows them as separate paragraphs.
 */
export type AgentConversationPart =
  | { readonly type: "text"; readonly text: string; readonly streaming: boolean }
  | { readonly type: "reasoning"; readonly text: string; readonly streaming: boolean }
  | ({ readonly type: "file" } & AgentConversationFile)
  | AgentConversationToolPart

type AgentPrincipalType = NonNullable<AgentMessage["authorPrincipal"]>["type"]

/** Who wrote a user message. */
export interface AgentConversationAuthor {
  readonly type: AgentPrincipalType
  readonly id: string
  /** Their account's name, when it has one. */
  readonly displayName?: string
  /** The person reading the conversation wrote it. */
  readonly isReader: boolean
}

/** Why a reply stopped short of finishing, such as `output_limit_reached`. */
export type AgentConversationDiagnostic = AgentMessage["annotations"][number]

/** A message of the conversation: saved, just sent, or streaming in. */
export interface AgentConversationMessage {
  /** Stable from the message the reader sends to its saved copy, and from a reply's stream to its. */
  readonly key: string
  /** The saved message's id, once the conversation holds it. */
  readonly id: string | null
  readonly role: "user" | "assistant"
  /**
   * `pending`: sent, not saved yet. `streaming`: from the run's live stream until its saved copy
   * replaces it: the reply, and a message the run read while answering, where it read it.
   * `complete`: everything else.
   */
  readonly status: "pending" | "streaming" | "complete"
  /** The run that wrote a reply. */
  readonly runId: string | null
  /** Who wrote a user message, when known. */
  readonly author?: AgentConversationAuthor
  readonly parts: readonly AgentConversationPart[]
  /** What a user message pointed the agent at: objects and app state, shown as chips. */
  readonly context: readonly AgentContextEntryInput[]
  /** Why a saved reply stopped short of finishing; `conversation.continue()` can finish it. */
  readonly diagnostics: readonly AgentConversationDiagnostic[]
  /** Earlier turns were condensed before this reply: the summary the agent read instead. */
  readonly compaction?: NonNullable<AgentMessage["compaction"]>
  /**
   * What a reply's turn published, its sub-agents included: as each is stored while the reply
   * streams, then as its last saved reply holds them.
   */
  readonly artifacts: readonly AgentPublishedArtifact[]
  /** When the saved message was created (ISO 8601). */
  readonly createdAt?: string
  /**
   * A reply whose run ended before finishing it: it failed, or someone stopped it. The turn tells
   * only of a turn that ended without any answer.
   */
  readonly unfinished?: "failed" | "cancelled"
}

/** What the reader sent, shown until the conversation holds the saved message. */
export interface PendingUserMessage {
  readonly key: string
  /** Null while the conversation it starts is created; then that conversation's. */
  readonly threadId: string | null
  readonly text: string
  readonly attachments: readonly AgentFileRef[]
  readonly context: readonly AgentContextEntryInput[]
  /** The saved message's id, once the API accepted it. */
  readonly messageId: string | null
  /** When editing an earlier message, the id of the saved message this replaces. */
  readonly replacesMessageId?: string
}

export interface ConversationMessagesInput {
  /** The saved messages, oldest first. */
  readonly messages: readonly AgentMessage[]
  /** The message page's authors, with their names. */
  readonly authors?: readonly MessageAuthor[]
  /** The conversation, whose people's names win over the authors'. */
  readonly thread?: AgentThread | null
  /** Who reads it: their messages say so, and a pending message is theirs. */
  readonly reader?: {
    readonly type: AgentPrincipalType
    readonly id: string
    readonly displayName?: string
  }
  /** Read through the observer's routes: the conversation is someone else's. */
  readonly observed?: boolean
  readonly pending?: PendingUserMessage | null
  /** The key each message the reader sent had while pending, by its saved id. */
  readonly sentKeys?: ReadonlyMap<string, string>
  /** The conversation's runs: a saved reply whose run failed or was stopped says it did not finish. */
  readonly runs?: readonly AgentRun[]
  /** The run followed live; an observer follows none. */
  readonly live?: LiveRunState | null
  readonly presentation: ActiveTurnPresentation
}

/**
 * The conversation as one list. A pending message gives way to its saved copy, and the live reply
 * to its own, keeping their keys; until the copy is there, the pending or live one stands for it.
 * An interrupted turn that saved nothing drops what it streamed, and the message Continue writes for
 * the model is not shown.
 */
export function conversationMessages(input: ConversationMessagesInput): AgentConversationMessage[] {
  const result: AgentConversationMessage[] = []
  const keys = new Set<string>()
  const savedIds = new Set<string>()
  const answeredRuns = new Set<string>()
  const ended = new Map<string, "failed" | "cancelled">()
  for (const run of input.runs ?? []) {
    if (run.status === "failed" || run.status === "cancelled") ended.set(run.id, run.status)
  }
  // A turn that read messages as it answered holds a reply on each side of them: only its last one
  // says how the turn ended, as its live copy did.
  const lastReplyOfRun = new Map<string, string>()
  for (const message of input.messages) {
    if (message.role === "assistant" && message.runId !== null) {
      lastReplyOfRun.set(message.runId, message.id)
    }
  }

  const replaceId = input.pending?.replacesMessageId
  const replaceAt =
    replaceId === undefined ? -1 : input.messages.findIndex((message) => message.id === replaceId)
  const sourceMessages = replaceAt === -1 ? input.messages : input.messages.slice(0, replaceAt)

  let lastUserMessageId: string | null = null
  for (const message of sourceMessages) {
    if (message.role === "system") continue

    savedIds.add(message.id)
    if (message.role === "assistant" && message.runId !== null) answeredRuns.add(message.runId)
    if (message.role === "user") lastUserMessageId = message.id

    // Continue writes the model a message the reader never wrote: nothing to draw. Neither is the
    // one a decision resumes a turn with: its calls' cards say how they ended, and the resumed
    // answer stays right under the one it continues.
    if (isContinuation(message) || isApprovalOutcomeMessage(message)) continue
    if (holdsOnlyChildQuestions(message)) continue

    // A run's reply after a message it read keeps the key its live copy had (see liveMessages).
    const preferred = savedKey(message, input.sentKeys)
    const after =
      message.role === "assistant" && lastUserMessageId !== null
        ? `${preferred}:after:${lastUserMessageId}`
        : null
    const key = !keys.has(preferred)
      ? preferred
      : after !== null && !keys.has(after)
        ? after
        : `message:${message.id}`
    keys.add(key)

    const saved = savedMessage(message, key, authorOf(message.authorPrincipal, input), input)
    const unfinished =
      message.role === "assistant" &&
      message.runId !== null &&
      lastReplyOfRun.get(message.runId) === message.id
        ? ended.get(message.runId)
        : undefined
    result.push(unfinished ? unfinishedMessage(saved, unfinished) : saved)
  }

  const pending = input.pending
  if (pending && !(pending.messageId !== null && savedIds.has(pending.messageId))) {
    result.push(pendingMessage(pending, input))
  }

  result.push(...liveMessages(input, savedIds, answeredRuns))

  return result
}

const unfinishedEntries = new WeakMap<AgentConversationMessage, AgentConversationMessage>()

/** The same saved reply, marked as one its run ended before finishing; kept stable across renders. */
function unfinishedMessage(
  message: AgentConversationMessage,
  unfinished: "failed" | "cancelled"
): AgentConversationMessage {
  const cached = unfinishedEntries.get(message)
  if (cached?.unfinished === unfinished) return cached
  const marked = { ...message, unfinished }
  unfinishedEntries.set(message, marked)
  return marked
}

/** A sub-agent's question the Agent read just before a message sent as it answered. */
function holdsOnlyChildQuestions(message: AgentMessage): boolean {
  return message.parts.length > 0 && message.parts.every((part) => part.type === "child-questions")
}

function isContinuation(message: AgentMessage): boolean {
  return message.role === "user" && message.parts.some((part) => part.type === "continuation")
}

function savedKey(message: AgentMessage, sentKeys: ReadonlyMap<string, string> | undefined) {
  if (message.role === "assistant" && message.runId !== null) return `run:${message.runId}`

  return sentKeys?.get(message.id) ?? `message:${message.id}`
}

function authorOf(
  principal: { readonly type: AgentPrincipalType; readonly id: string } | undefined,
  input: ConversationMessagesInput
): AgentConversationAuthor | undefined {
  if (!principal) return undefined

  const isReader = Boolean(input.reader && principalKey(input.reader) === principalKey(principal))
  const displayName =
    knownName(principal, input.thread ?? null, input.authors) ??
    (isReader ? input.reader?.displayName : undefined)

  return {
    type: principal.type,
    id: principal.id,
    ...(displayName === undefined ? {} : { displayName }),
    isReader,
  }
}

// Saved messages keep their identity while the live reply streams below them, so the rows that
// draw them are not drawn again on every chunk.
interface SavedEntry {
  readonly key: string
  readonly author: AgentConversationAuthor | undefined
  readonly observed: boolean
  readonly message: AgentConversationMessage
}

const savedEntries = new WeakMap<AgentMessage, readonly SavedEntry[]>()

function savedMessage(
  message: AgentMessage,
  key: string,
  author: AgentConversationAuthor | undefined,
  input: ConversationMessagesInput
): AgentConversationMessage {
  const observed = Boolean(input.observed)
  const existing = savedEntries.get(message)
  const hit = existing?.find(
    (entry) => entry.key === key && entry.observed === observed && sameAuthor(entry.author, author)
  )
  if (hit) return hit.message

  const fileSource = (fileRef: AgentFileRef, path: string) =>
    messageFileSource({
      threadId: message.threadId,
      messageId: message.id,
      path,
      fileRef,
      observed,
    })

  const converted: AgentConversationMessage = {
    key,
    id: message.id,
    role: message.role === "user" ? "user" : "assistant",
    status: "complete",
    runId: message.runId,
    ...(author ? { author } : {}),
    parts: savedParts(message.parts, fileSource),
    context: message.parts.flatMap((part) =>
      part.type === "context"
        ? [{ context: part.context as AgentContextInput, origin: part.origin }]
        : []
    ),
    diagnostics: message.annotations,
    ...(message.compaction ? { compaction: message.compaction } : {}),
    artifacts: message.parts.flatMap((part) => (part.type === "artifacts" ? part.artifacts : [])),
    createdAt: message.createdAt,
  }

  const nextEntry: SavedEntry = { key, author, observed, message: converted }
  savedEntries.set(message, existing ? [nextEntry, ...existing.slice(0, 1)] : [nextEntry])
  return converted
}

function sameAuthor(
  a: AgentConversationAuthor | undefined,
  b: AgentConversationAuthor | undefined
): boolean {
  if (!a || !b) return a === b

  return (
    a.type === b.type &&
    a.id === b.id &&
    a.displayName === b.displayName &&
    a.isReader === b.isReader
  )
}

/**
 * A saved message's parts. Text parts of one step join; a step boundary keeps them apart, as the
 * built-in chat draws them. Step boundaries, context and the model's own state are not parts.
 */
function savedParts(
  parts: AgentMessage["parts"],
  fileSource: (fileRef: AgentFileRef, path: string) => FileSource
): AgentConversationPart[] {
  const result: AgentConversationPart[] = []
  let joinsText = false

  parts.forEach((part, index) => {
    switch (part.type) {
      case "text": {
        const previous = result.at(-1)
        if (joinsText && previous?.type === "text") {
          result[result.length - 1] = { ...previous, text: previous.text + part.text }
        } else {
          result.push({ type: "text", text: part.text, streaming: false })
        }
        joinsText = true
        return
      }

      case "reasoning":
        result.push({ type: "reasoning", text: part.text, streaming: false })
        break

      case "tool-call": {
        const files = toolResultFiles(
          part.state === "output-available" ? part.output : undefined
        ).map(({ fileRef, contentIndex }) => ({
          fileRef,
          source: fileSource(fileRef, `/parts/${index}/output/content/${contentIndex}/fileRef`),
        }))
        const tool: NormalizedTool =
          part.state === "output-available"
            ? { toolName: part.toolName, state: part.state, input: part.input, output: part.output }
            : {
                toolName: part.toolName,
                state: part.state,
                input: part.input,
                errorText: part.errorText,
              }
        result.push({
          type: "tool",
          toolName: part.toolName,
          toolCallId: part.toolCallId,
          ...toolViewProps(tool),
          ...(files.length === 0 ? {} : { files }),
          ...(part.state === "output-available" && part.outputFile
            ? {
                outputFile: {
                  fileRef: part.outputFile.fileRef,
                  source: fileSource(part.outputFile.fileRef, `/parts/${index}/outputFile/fileRef`),
                },
              }
            : {}),
        })
        break
      }

      case "file":
        result.push({
          type: "file",
          fileRef: part.fileRef,
          source: fileSource(part.fileRef, `/parts/${index}/fileRef`),
        })
        break

      case "step-start":
        break

      case "context":
      case "continuation":
      case "approval-outcome":
      case "provider-state":
      // What the parent told a sub-agent: its card shows it, from the parent's own calls.
      case "mail":
      // What a sub-agent asked: its card shows it, from the sub-agent's own thread.
      case "child-questions":
      // What the turn published: the message's `artifacts`.
      case "artifacts":
        // Not drawn, and no boundary: text on either side reads as one.
        return

      default:
        // Compile error if the core message part union grows: handle the new kind above.
        part satisfies never
        return
    }

    joinsText = false
  })

  return result
}

function pendingMessage(
  pending: PendingUserMessage,
  input: ConversationMessagesInput
): AgentConversationMessage {
  const author = authorOf(input.reader, input)

  return {
    key: pending.key,
    id: null,
    role: "user",
    status: "pending",
    runId: null,
    ...(author ? { author } : {}),
    parts: [
      ...(pending.text ? [{ type: "text" as const, text: pending.text, streaming: false }] : []),
      ...pending.attachments.map((fileRef) => ({ type: "file" as const, fileRef })),
    ],
    context: pending.context,
    diagnostics: [],
    artifacts: [],
  }
}

/**
 * The reply streaming in, until its saved copies are in the conversation. A message the run read as
 * it answered sits where it read it, between the reply before and the reply after, as the thread
 * holds them once the turn ends; each keeps the key its saved copy will have.
 */
function liveMessages(
  input: ConversationMessagesInput,
  savedIds: ReadonlySet<string>,
  answeredRuns: ReadonlySet<string>
): AgentConversationMessage[] {
  // While an in-place edit is replacing an earlier turn and its new run has not been accepted yet,
  // suppress any live stream left over from the turn being rewound.
  if (input.pending?.replacesMessageId !== undefined && input.pending.messageId === null) {
    return []
  }
  const live = input.live
  if (!live || live.runId === null) return []
  if (live.parts.length === 0 && live.inboxReads.length === 0) return []
  if (live.finalizedMessageId !== null && savedIds.has(live.finalizedMessageId)) return []
  if (answeredRuns.has(live.runId)) return []

  // A worker that stopped mid-turn saved none of what it streamed.
  const presentation = input.presentation
  if (presentation.kind === "interrupted" && !presentation.hasProgress) return []

  const runId = live.runId
  const unfinished =
    live.finishStatus === "failed" || live.finishStatus === "cancelled"
      ? live.finishStatus
      : undefined
  // Saved but not read back yet: the reply keeps its live shape until the copy replaces it.
  const status = live.active || live.finalizedMessageId !== null ? "streaming" : "complete"

  const result: AgentConversationMessage[] = []
  let replied = false
  let lastRead: string | null = null
  const reply = (from: number, to: number, last: boolean) => {
    const parts = liveParts(live, from, to, last)
    if (parts.length === 0) return

    result.push({
      key: replied && lastRead !== null ? `run:${runId}:after:${lastRead}` : `run:${runId}`,
      id: null,
      role: "assistant",
      status,
      runId,
      parts,
      context: [],
      diagnostics: [],
      artifacts: [],
      ...(last && unfinished ? { unfinished } : {}),
    })
    replied = true
  }

  let from = 0
  for (const read of live.inboxReads) {
    reply(from, read.at, false)
    from = read.at

    for (const message of read.messages) {
      if (savedIds.has(message.id)) continue

      result.push(readMessage(message, input))
      lastRead = message.id
    }
  }
  reply(from, live.parts.length, true)

  // Its last reply holds what the turn published, as the saved one will.
  const at = result.map(({ role }) => role).lastIndexOf("assistant")
  return result.map((message, index) =>
    index === at ? { ...message, artifacts: live.artifacts } : message
  )
}

/** A message the run read as it answered, drawn as the thread will hold it. */
function readMessage(
  message: LiveInboxRead["messages"][number],
  input: ConversationMessagesInput
): AgentConversationMessage {
  const author = authorOf(message.authorPrincipal, input)

  return {
    key: `message:${message.id}`,
    id: null,
    role: "user",
    status: "streaming",
    runId: null,
    ...(author ? { author } : {}),
    parts: message.parts.flatMap((part) =>
      part.type === "text" ? [{ type: "text" as const, text: part.text, streaming: false }] : []
    ),
    context: message.parts.flatMap((part) =>
      part.type === "context"
        ? [{ context: part.context as AgentContextInput, origin: part.origin }]
        : []
    ),
    diagnostics: [],
    artifacts: [],
  }
}

const liveNonTextParts = new WeakMap<
  NormalizedPart,
  { readonly key: string | undefined; readonly part: AgentConversationPart }
>()
const liveSettledTextParts = new WeakMap<NormalizedPart, AgentConversationPart>()

/**
 * The live parts from `from` to `to`. Text streams in spans the built-in chat joins, so they join
 * here too; the model is still writing the text the `last` ones end on.
 */
function liveParts(
  live: LiveRunState,
  from: number,
  to: number,
  last: boolean
): AgentConversationPart[] {
  const result: AgentConversationPart[] = []

  live.parts.slice(from, to).forEach((part, offset) => {
    switch (part.kind) {
      case "text": {
        const previous = result.at(-1)
        if (previous?.type === "text") {
          result[result.length - 1] = { ...previous, text: previous.text + part.text }
        } else {
          const cached = liveSettledTextParts.get(part)
          if (cached) {
            result.push(cached)
          } else {
            const created: AgentConversationPart = {
              type: "text",
              text: part.text,
              streaming: false,
            }
            liveSettledTextParts.set(part, created)
            result.push(created)
          }
        }
        return
      }

      case "reasoning": {
        const cached = liveNonTextParts.get(part)
        if (cached) {
          result.push(cached.part)
          return
        }
        const created: AgentConversationPart = {
          type: "reasoning",
          text: part.text,
          streaming: part.streaming,
        }
        liveNonTextParts.set(part, { key: undefined, part: created })
        result.push(created)
        return
      }

      case "tool": {
        const key = live.partKeys[from + offset]
        const cached = liveNonTextParts.get(part)
        if (cached && cached.key === key) {
          result.push(cached.part)
          return
        }
        const toolCallId = key?.startsWith("tool#") ? key.slice("tool#".length) : undefined
        const created: AgentConversationPart = {
          type: "tool",
          toolName: part.tool.toolName,
          ...(toolCallId === undefined ? {} : { toolCallId }),
          ...toolViewProps(part.tool),
          ...(part.tool.files ? { files: part.tool.files.map(fileOf) } : {}),
        }
        liveNonTextParts.set(part, { key, part: created })
        result.push(created)
        return
      }

      case "file": {
        const cached = liveNonTextParts.get(part)
        if (cached) {
          result.push(cached.part)
          return
        }
        const created: AgentConversationPart = { type: "file", ...fileOf(part) }
        liveNonTextParts.set(part, { key: undefined, part: created })
        result.push(created)
        return
      }

      case "step-start":
        return

      default:
        part satisfies never
    }
  })

  const end = result.at(-1)
  if (last && live.active && end?.type === "text") {
    result[result.length - 1] = { ...end, streaming: true }
  }

  return result
}

function fileOf(file: NormalizedFile): AgentConversationFile {
  return file.source === undefined
    ? { fileRef: file.fileRef }
    : { fileRef: file.fileRef, source: file.source }
}

/**
 * The parts as the built-in chat draws them. Two text parts in a row were two steps, which the
 * chat keeps apart with the step boundary between them.
 */
const normalizedPartEntries = new WeakMap<AgentConversationPart, NormalizedPart>()
const normalizedToolEntries = new WeakMap<AgentConversationToolPart, NormalizedTool>()
const STEP_START_PART: NormalizedPart = { kind: "step-start" }

export function normalizedParts(parts: readonly AgentConversationPart[]): NormalizedPart[] {
  const result: NormalizedPart[] = []

  for (const part of parts) {
    if (part.type === "text" && result.at(-1)?.kind === "text") {
      result.push(STEP_START_PART)
    }

    const cached = normalizedPartEntries.get(part)
    if (cached) {
      result.push(cached)
      continue
    }

    let created: NormalizedPart
    switch (part.type) {
      case "text":
        created = { kind: "text", text: part.text }
        break

      case "reasoning":
        created = { kind: "reasoning", text: part.text, streaming: part.streaming }
        break

      case "tool":
        created = { kind: "tool", tool: normalizedTool(part) }
        break

      case "file":
        created = { kind: "file", ...fileOf(part) }
        break

      default:
        part satisfies never
        continue
    }

    normalizedPartEntries.set(part, created)
    result.push(created)
  }

  return result
}

/** A tool part as the built-in tool views read it. */
export function normalizedTool(part: AgentConversationToolPart): NormalizedTool {
  const cached = normalizedToolEntries.get(part)
  if (cached) return cached
  const { type: _type, toolCallId: _toolCallId, ...tool } = part
  normalizedToolEntries.set(part, tool)
  return tool
}

/** What the reader may do with the turn, and what of it is under way. */
interface AgentConversationTurnActions {
  /** `conversation.stop()` stops the answer in flight. */
  readonly canStop: boolean
  /** `conversation.retry()` runs again a turn that never answered. */
  readonly canRetry: boolean
  /** `conversation.continue()` finishes an answer cut short. */
  readonly canContinue: boolean
  readonly stopping: boolean
  readonly retrying: boolean
  readonly continuing: boolean
}

/**
 * The newest turn of the conversation: answering, or how it ended when it ended short. A chat draws
 * its markers from it, such as the thinking shimmer or the notice that an answer timed out.
 */
export type AgentConversationTurn = AgentConversationTurnActions &
  (
    | { readonly kind: "idle" }
    | {
        readonly kind: "responding"
        /**
         * The run answering. Its reply joins `messages` once it streams content. Null from the
         * moment the reader sends until the API accepts the message: the answer shows starting at
         * once.
         */
        readonly runId: string | null
        /** The answer has waited in the queue longer than usual. */
        readonly waitingLonger: boolean
        /** The computer the answer waits for, while it is offline. */
        readonly waitingFor: string | null
        /** Earlier turns are being condensed before the answer starts, or to let it go on. */
        readonly compacting: boolean
        /** The condensing follows a request the provider refused as too long. */
        readonly contextFull: boolean
        /** The answer's live stream dropped and is reconnecting. */
        readonly reconnecting: boolean
        /** Who asked for the answer, when it is someone other than the reader. */
        readonly answeringFor: AgentConversationAuthor | null
      }
    /**
     * The turn failed without an answer, and why, by the run's error code. One that failed
     * mid-answer says so on its reply.
     */
    | { readonly kind: "failed"; readonly errorCode?: string }
    /** The turn hit its time limit. With progress saved it can continue, else run again. */
    | { readonly kind: "timeout"; readonly hasProgress: boolean; readonly timeoutMs?: number }
    /** The worker running the turn stopped. With progress saved it can continue, else run again. */
    | { readonly kind: "interrupted"; readonly hasProgress: boolean }
    /** The turn was stopped without an answer. One stopped mid-answer says so on its reply. */
    | { readonly kind: "cancelled" }
  )

export interface ConversationTurnInput extends AgentConversationTurnActions {
  readonly presentation: ActiveTurnPresentation
  readonly activeRunId: string | null
  readonly waitingLonger: boolean
  /** The offline computer a conversation that runs on one waits for. */
  readonly waitingFor: string | null
  readonly compacting: boolean
  readonly contextFull: boolean
  readonly reconnecting: boolean
  readonly answeringFor: AgentConversationAuthor | null
}

export function conversationTurn(input: ConversationTurnInput): AgentConversationTurn {
  const { presentation } = input
  const actions: AgentConversationTurnActions = {
    canStop: input.canStop,
    canRetry: input.canRetry,
    canContinue: input.canContinue,
    stopping: input.stopping,
    retrying: input.retrying,
    continuing: input.continuing,
  }

  switch (presentation.kind) {
    case "responding":
      return {
        ...actions,
        kind: "responding",
        runId: input.activeRunId,
        // Set while the wait is the queue's, before the run starts.
        waitingLonger: presentation.queuedRun !== null && input.waitingLonger,
        waitingFor: presentation.queuedRun !== null ? input.waitingFor : null,
        compacting: input.compacting,
        contextFull: input.compacting && input.contextFull,
        reconnecting: input.reconnecting,
        answeringFor: input.answeringFor,
      }

    case "timeout":
      return {
        ...actions,
        kind: "timeout",
        hasProgress: presentation.hasProgress,
        ...(presentation.timeoutMs === undefined ? {} : { timeoutMs: presentation.timeoutMs }),
      }

    case "interrupted":
      return { ...actions, kind: "interrupted", hasProgress: presentation.hasProgress }

    case "failed":
      return {
        ...actions,
        kind: "failed",
        ...(presentation.run.error ? { errorCode: presentation.run.error.code } : {}),
      }

    case "cancelled":
    case "idle":
      return { ...actions, kind: presentation.kind }

    default:
      presentation satisfies never
      return { ...actions, kind: "idle" }
  }
}

/** A conversation read without acting on it, as an observer does. */
export const READ_ONLY_TURN = {
  canStop: false,
  canRetry: false,
  canContinue: false,
  stopping: false,
  retrying: false,
  continuing: false,
  waitingLonger: false,
  waitingFor: null,
  compacting: false,
  contextFull: false,
  reconnecting: false,
  answeringFor: null,
} as const satisfies Omit<ConversationTurnInput, "presentation" | "activeRunId">
