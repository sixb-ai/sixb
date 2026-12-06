import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@sixb/ui/components"
import {
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  ApprovalCardsContext,
  type HeldCall,
  heldCallIdsInMessages,
  heldCallOf,
  type ReportedApprovalOutcome,
  type TranscriptApprovals,
} from "../approvals"
import { BackgroundCardsContext, type TranscriptBackground } from "../background/context"
import { BACKGROUND_TOOLS, readThreadBackground } from "../background/interpret"
import type { AgentConversationMessage, AgentConversationTurn } from "../conversation"
import { DelegationCardsContext, type TranscriptDelegation } from "../delegation/context"
import {
  type DelegationTurn,
  delegationTurnEntry,
  readThreadDelegation,
  type ThreadDelegation,
} from "../delegation/interpret"
import { heldInCard } from "../delegation/model"
import type { AgentMessageEditDraft } from "../hooks/use-agent-conversation"
import { useAgentMessages } from "../i18n"
import { principalKey } from "../message-authors"
import type { TranscriptMove } from "../moves"
import { openQuestion } from "../questions/interpret"
import { type QuestionTurn, QuestionTurnContext } from "../questions/question-card"
import { CONTEXT_LIMIT_EXCEEDED } from "../run-presentation"
import type { AgentContextEntryInput, AgentFileRef } from "../types"
import { ApprovalCards } from "./approval-card"
import {
  CompactionMarker,
  MessageView,
  MovedMarker,
  ReconnectingMarker,
  RunCancelledMarker,
  RunErrorMarker,
  RunFailureMarker,
  RunInterruptedMarker,
  RunTimeoutMarker,
  ThinkingMarker,
} from "./message-view"

export interface TranscriptProps {
  readonly threadId: string | null
  /** The conversation, as `useAgentConversation` merges it. */
  readonly messages: readonly AgentConversationMessage[]
  /** The newest turn, which the markers below the messages tell. */
  readonly turn: AgentConversationTurn
  /** This client started the current turn, so keep the user prompt anchored while it streams. */
  readonly anchorCurrentTurn?: boolean
  readonly onRetry?: () => void
  readonly onContinue?: () => void
  /** Saved user message ids the reader may edit in place. */
  readonly editableMessageIds?: ReadonlySet<string>
  /** Controlled inline-edit draft, when managed by `useAgentConversation`. */
  readonly editingMessage?: AgentMessageEditDraft | null
  readonly onStartEditMessage?: (messageId: string) => void
  readonly onCancelEditMessage?: () => void
  readonly onSubmitEditMessage?: (
    messageId: string,
    text: string,
    attachments: readonly AgentFileRef[],
    context: readonly AgentContextEntryInput[]
  ) => void
  /** Start a new thread: the way on from a conversation too long for its model. */
  readonly onNewThread?: () => void
  /**
   * The thread's calls held for approval. Each shows as a card under the work that made it, which
   * its requester answers; without them, as for an observer, the cards show only what the messages
   * report of how each ended.
   */
  readonly approvals?: TranscriptApprovals
  /** How each held call ended, as the messages that resumed or followed its turn told the agent. */
  readonly approvalOutcomes?: ReadonlyMap<string, ReportedApprovalOutcome>
  /**
   * What the reader may do with the sub-agents the agent delegated to, each a card under the work
   * that spawned it. Without it, as for an observer, the cards only read.
   */
  readonly delegation?: TranscriptDelegation
  /** Where the conversation moved, after which saved message: the files from before stayed. */
  readonly moved?: {
    readonly afterMessageId: string
    readonly label: string
    readonly place?: "cloud" | "computer"
  } | null
  /** Every workspace transition across the conversation, keyed by the message before the move. */
  readonly moves?: ReadonlyMap<string, TranscriptMove>
  /**
   * Where its background commands run and what is known of them now, each a card under the work
   * that started it. Without it, a command its turn no longer runs reads as last seen running.
   */
  readonly background?: TranscriptBackground
  /**
   * Given by a chat that shows `QuestionComposer`, from its `onAnswer`: the reply then leaves the
   * question to it. Without it, the question reads in the reply as waiting.
   */
  readonly onAnswer?: (text: string) => void
}

const NO_OUTCOMES: ReadonlyMap<string, ReportedApprovalOutcome> = new Map()

/** A reply whose questions the conversation has moved past. */
const CLOSED_QUESTION: QuestionTurn = { open: false }
const OPEN_ANSWERING_QUESTION: QuestionTurn = { open: true, answering: true }
const OPEN_WAITING_QUESTION: QuestionTurn = { open: true, answering: false }

const backgroundSigEntries = new WeakMap<AgentConversationMessage, string>()

function messageBackgroundSignature(message: AgentConversationMessage): string {
  const cached = backgroundSigEntries.get(message)
  if (cached !== undefined) return cached
  let sig = ""
  for (const part of message.parts) {
    if (part.type === "tool" && BACKGROUND_TOOLS.has(part.toolName)) {
      sig += `${part.toolCallId ?? ""}@${part.state};`
    }
  }
  backgroundSigEntries.set(message, sig)
  return sig
}

/** Nothing said of where the commands run: no card claims how one ended that nobody saw. */
const UNKNOWN_BACKGROUND: TranscriptBackground = {
  source: { onComputer: true, live: null, online: false },
}

export function Transcript(props: TranscriptProps) {
  const { approvals, approvalOutcomes, messages, turn, threadId, delegation: actions } = props
  const cards = useMemo(
    () => ({ approvals: approvals ?? null, outcomes: approvalOutcomes ?? NO_OUTCOMES }),
    [approvals, approvalOutcomes]
  )

  // The reply streaming now changes with every chunk; its delegation calls far less often.
  // Each saved message caches its delegation & background signature by object identity.
  const turns: DelegationTurn[] = []
  let signature = ""
  let backgroundSignature = ""
  for (const message of messages) {
    const entry = delegationTurnEntry(message)
    if (entry) {
      turns.push(entry.turn)
      signature += `${entry.signature}|`
    }
    const bgSig = messageBackgroundSignature(message)
    if (bgSig) backgroundSignature += `${bgSig}|`
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands for the turns
  const delegation = useMemo(() => readThreadDelegation(turns), [signature])
  const liveRunId = turn.kind === "responding" ? turn.runId : null
  const children = useMemo(
    () => ({ threadId, delegation, liveRunId, actions }),
    [threadId, delegation, liveRunId, actions]
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands for the calls
  const thread = useMemo(() => readThreadBackground(messages), [backgroundSignature])
  const { background = UNKNOWN_BACKGROUND } = props
  const backgroundCards = useMemo(
    () => ({ ...background, thread, liveRunId }),
    [background, thread, liveRunId]
  )

  return (
    <ApprovalCardsContext.Provider value={cards}>
      <DelegationCardsContext.Provider value={children}>
        <BackgroundCardsContext.Provider value={backgroundCards}>
          <TranscriptView {...props} threadDelegation={delegation} />
        </BackgroundCardsContext.Provider>
      </DelegationCardsContext.Provider>
    </ApprovalCardsContext.Provider>
  )
}

function TranscriptView({
  threadId,
  threadDelegation,
  messages,
  turn,
  anchorCurrentTurn,
  onRetry,
  onContinue,
  editableMessageIds,
  editingMessage,
  onStartEditMessage,
  onCancelEditMessage,
  onSubmitEditMessage,
  onNewThread,
  approvals,
  moved,
  moves,
  onAnswer,
}: TranscriptProps & { readonly threadDelegation: ThreadDelegation }) {
  const [uncontrolledEdit, setUncontrolledEdit] = useState<AgentMessageEditDraft | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset uncontrolled inline edit when switching threads
  useEffect(() => {
    setUncontrolledEdit(null)
  }, [threadId])

  const controlledEditing = editingMessage !== undefined
  const activeEdit = controlledEditing ? editingMessage : uncontrolledEdit

  // Read at click time: the handler stays the same while a reply streams, so the memoized
  // messages keep their props.
  const messagesRef = useRef(messages)
  messagesRef.current = messages

  const handleStartEdit = useCallback(
    (messageId: string) => {
      if (onStartEditMessage) {
        onStartEditMessage(messageId)
        return
      }
      const target = messagesRef.current.find(
        (entry) => entry.id === messageId && entry.role === "user"
      )
      if (!target) return
      const text = target.parts
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("")
        .trim()
      const attachments = target.parts.flatMap((part) =>
        part.type === "file" ? [part.fileRef] : []
      )
      setUncontrolledEdit({ messageId, text, attachments, context: target.context, nonce: 1 })
    },
    [onStartEditMessage]
  )

  const handleCancelEdit = useCallback(() => {
    if (onCancelEditMessage) onCancelEditMessage()
    else setUncontrolledEdit(null)
  }, [onCancelEditMessage])

  const handleSubmitEdit = useCallback(
    (
      messageId: string,
      text: string,
      attachments: readonly AgentFileRef[],
      context: readonly AgentContextEntryInput[]
    ) => {
      if (!controlledEditing) setUncontrolledEdit(null)
      onSubmitEditMessage?.(messageId, text, attachments, context)
    },
    [controlledEditing, onSubmitEditMessage]
  )

  // Messages one person sends in a row name them once; an answer in between names them again.
  const continuedKeys = useMemo(() => continuedUserMessages(messages), [messages])

  // The reply still streaming, or one whose run ended before it was saved: always the last one.
  const last = messages.at(-1)
  const liveReply = last?.role === "assistant" && last.id === null ? last : undefined

  // Bridge the gap between sending and the reply's first content with a thinking shimmer, and
  // between a message the turn just read and the reply to it.
  const justRead = last?.role === "user" && last.status === "streaming"
  const showThinking =
    turn.kind === "responding" &&
    !liveReply &&
    (justRead ||
      turn.runId === null ||
      !messages.some((message) => message.role === "assistant" && message.runId === turn.runId))

  // A saved thread should open at the newest content, not at the first or last user turn. Only mark
  // a row as a scroll anchor while the current UI-initiated turn is in flight: the pending row
  // anchors, and keeps its place once its saved copy replaces it.
  const pending = messages.some((message) => message.status === "pending")
  const shouldAnchorCurrentTurn = Boolean(
    anchorCurrentTurn && (pending || liveReply || turn.kind !== "idle")
  )
  const anchoredKey = shouldAnchorCurrentTurn
    ? currentTurnAnchor(messages, turn.kind === "responding" ? turn.runId : liveReply?.runId)
    : lastKey(messages, (message) => message.status === "pending")
  const newestSavedKey = lastKey(messages, (message) => message.id !== null)
  const onContinueRef = useRef(onContinue)
  onContinueRef.current = onContinue
  const stableOnContinue = useCallback(() => onContinueRef.current?.(), [])
  const hasOnContinue = onContinue !== undefined

  // The reply whose questions are the conversation's last word, which its cards answer.
  const openQuestionKey = openQuestion(messages, turn)?.messageKey ?? null
  const asking = onAnswer !== undefined ? OPEN_ANSWERING_QUESTION : OPEN_WAITING_QUESTION

  // A call is answered on the card under the work that made it. One whose command output does not
  // name it, such as output sent elsewhere, still gets a card, after its turn's saved answer, and
  // keeps it once decided. One whose turn has no saved answer yet goes after the saved messages.
  const unshown = useMemo(() => {
    const byRun = new Map<string, HeldCall[]>()
    const all = approvals?.approvals ?? []
    if (all.length === 0) return { byRun, trailing: [] as HeldCall[] }

    const shown = heldCallIdsInMessages(messages)
    const answered = new Set(
      messages.flatMap((message) => (message.id !== null && message.runId ? [message.runId] : []))
    )
    const trailing: HeldCall[] = []
    for (const approval of all) {
      if (shown.has(approval.id)) continue
      // A sub-agent's call shows in its card when the turn that spawned it holds it.
      if (heldInCard(approval, threadDelegation)) continue
      if (!answered.has(approval.runId)) {
        trailing.push(heldCallOf(approval))
        continue
      }
      byRun.set(approval.runId, [...(byRun.get(approval.runId) ?? []), heldCallOf(approval)])
    }
    return { byRun, trailing }
  }, [approvals, messages, threadDelegation])
  // The last saved message of each turn, where its unshown calls go.
  const lastOfRun = useMemo(() => {
    const last = new Map<string, string>()
    for (const message of messages) {
      if (message.id !== null && message.runId) last.set(message.runId, message.key)
    }
    return last
  }, [messages])
  // The messages not saved yet, the one just sent and the reply streaming, always come last.
  const firstUnsaved = messages.findIndex((message) => message.id === null)
  const trailingAt = firstUnsaved === -1 ? messages.length : firstUnsaved
  const trailingCards =
    unshown.trailing.length > 0 ? (
      <MessageScrollerItem messageId="approvals">
        <ApprovalCards calls={unshown.trailing} />
      </MessageScrollerItem>
    ) : null

  return (
    // Let the message-scroller own the complete chat contract: open saved threads at the latest
    // content, anchor a newly submitted prompt while the response fills the viewport, follow the
    // live edge once appropriate, and release immediately on human scroll intent. The jump button
    // explicitly resumes following after that override.
    <MessageScrollerProvider key={threadId ?? "draft"} autoScroll defaultScrollPosition="end">
      <MessageScroller className="flex-1">
        {/* Run sounds look for the conversation on screen by its thread. */}
        <MessageScrollerViewport data-agent-thread={threadId ?? undefined}>
          <MessageScrollerContent
            aria-busy={turn.kind === "responding"}
            className="mx-auto w-full max-w-3xl px-4 pt-12 pb-6"
          >
            {messages.map((message, index) => {
              const calls =
                message.runId && lastOfRun.get(message.runId) === message.key
                  ? unshown.byRun.get(message.runId)
                  : undefined
              // Where the conversation moved after this message: the files it worked on stayed.
              const move =
                (message.id ? moves?.get(message.id) : undefined) ??
                (moved && message.id === moved.afterMessageId ? moved : undefined)
              return (
                <Fragment key={message.key}>
                  {index === trailingAt ? trailingCards : null}
                  <QuestionTurnContext.Provider
                    value={message.key === openQuestionKey ? asking : CLOSED_QUESTION}
                  >
                    <TranscriptMessage
                      message={message}
                      continued={continuedKeys.has(message.key)}
                      scrollAnchor={message.key === anchoredKey}
                      canEdit={
                        onSubmitEditMessage !== undefined &&
                        message.id !== null &&
                        (editableMessageIds === undefined || editableMessageIds.has(message.id))
                      }
                      editing={
                        activeEdit !== null && message.id === activeEdit.messageId
                          ? activeEdit
                          : null
                      }
                      {...(onSubmitEditMessage
                        ? {
                            onStartEdit: handleStartEdit,
                            onCancelEdit: handleCancelEdit,
                            onSubmitEdit: handleSubmitEdit,
                          }
                        : {})}
                      // Only the newest answer can be continued; older ones keep their notice alone.
                      {...(message.key === newestSavedKey && hasOnContinue
                        ? { onContinue: stableOnContinue, continuing: turn.continuing }
                        : {})}
                      {...(message === liveReply
                        ? {
                            after: (
                              <TurnEnd
                                turn={turn}
                                message={message}
                                onRetry={onRetry}
                                onContinue={onContinue}
                              />
                            ),
                          }
                        : {})}
                    />
                  </QuestionTurnContext.Provider>
                  {calls ? (
                    <MessageScrollerItem messageId={`approvals:${message.key}`}>
                      <ApprovalCards calls={calls} />
                    </MessageScrollerItem>
                  ) : null}
                  {move ? (
                    <MessageScrollerItem messageId={`moved:${message.id ?? message.key}`}>
                      <MovedMarker label={move.label} place={move.place} />
                    </MessageScrollerItem>
                  ) : null}
                </Fragment>
              )
            })}
            {trailingAt === messages.length ? trailingCards : null}
            {liveReply ? (
              // A turn that compacts from within says so under what it has streamed.
              turn.kind === "responding" && turn.compacting ? (
                <MessageScrollerItem messageId="compacting">
                  <CompactionMarker contextFull={turn.contextFull} />
                </MessageScrollerItem>
              ) : null
            ) : showThinking && turn.kind === "responding" ? (
              <MessageScrollerItem messageId="thinking" scrollAnchor={anchoredKey === THINKING}>
                {turn.compacting ? (
                  <CompactionMarker contextFull={turn.contextFull} />
                ) : (
                  <ThinkingMarker takingLonger={turn.waitingLonger} waitingFor={turn.waitingFor} />
                )}
              </MessageScrollerItem>
            ) : turn.kind === "timeout" ? (
              <MessageScrollerItem messageId="run-timeout">
                <RunTimeoutMarker
                  hasProgress={turn.hasProgress}
                  timeoutMs={turn.timeoutMs}
                  onRetry={onRetry}
                  onContinue={onContinue}
                  retrying={turn.retrying}
                  continuing={turn.continuing}
                />
              </MessageScrollerItem>
            ) : turn.kind === "interrupted" ? (
              <MessageScrollerItem messageId="run-interrupted">
                <RunInterruptedMarker
                  hasProgress={turn.hasProgress}
                  onRetry={onRetry}
                  onContinue={onContinue}
                  retrying={turn.retrying}
                  continuing={turn.continuing}
                />
              </MessageScrollerItem>
            ) : turn.kind === "failed" ? (
              <MessageScrollerItem messageId="run-failed">
                <RunFailureMarker
                  onRetry={onRetry}
                  retrying={turn.retrying}
                  contextFull={turn.errorCode === CONTEXT_LIMIT_EXCEEDED}
                  {...(onNewThread ? { onNewThread } : {})}
                />
              </MessageScrollerItem>
            ) : turn.kind === "cancelled" ? (
              <MessageScrollerItem messageId="run-cancelled">
                <RunCancelledMarker />
              </MessageScrollerItem>
            ) : null}
            {turn.kind === "responding" && turn.reconnecting ? (
              <MessageScrollerItem messageId="reconnecting">
                <ReconnectingMarker />
              </MessageScrollerItem>
            ) : null}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton />
      </MessageScroller>
    </MessageScrollerProvider>
  )
}

/** A saved reply whose run failed or was stopped before it finished; the newest can go on. */
function UnfinishedMarker({
  unfinished,
  onContinue,
  continuing = false,
}: {
  readonly unfinished: "failed" | "cancelled"
  readonly onContinue?: () => void
  readonly continuing?: boolean
}) {
  const labels = useAgentMessages().transcript
  return unfinished === "failed" ? (
    <RunErrorMarker message={labels.notFinished} onContinue={onContinue} continuing={continuing} />
  ) : (
    <RunCancelledMarker />
  )
}

/** How the turn of a reply that was never saved ended, below what it streamed. */
function TurnEnd({
  turn,
  message,
  onRetry,
  onContinue,
}: {
  readonly turn: AgentConversationTurn
  readonly message: AgentConversationMessage
  readonly onRetry?: () => void
  readonly onContinue?: () => void
}) {
  const labels = useAgentMessages().transcript

  if (turn.kind === "timeout") {
    return (
      <RunTimeoutMarker
        hasProgress={turn.hasProgress}
        timeoutMs={turn.timeoutMs}
        onRetry={onRetry}
        onContinue={onContinue}
        retrying={turn.retrying}
        continuing={turn.continuing}
      />
    )
  }
  if (turn.kind === "interrupted") {
    return (
      <RunInterruptedMarker
        hasProgress={turn.hasProgress}
        onRetry={onRetry}
        onContinue={onContinue}
        retrying={turn.retrying}
        continuing={turn.continuing}
      />
    )
  }
  if (message.unfinished === "failed") return <RunErrorMarker message={labels.notFinished} />
  if (message.unfinished === "cancelled") return <RunCancelledMarker />

  return null
}

// A live chunk should only reconcile the transient assistant row. Completed rows can contain
// substantial Markdown, tables, and file previews, so keep their scroller wrappers stable too.
const TranscriptMessage = memo(function TranscriptMessage({
  message,
  continued,
  scrollAnchor,
  canEdit = false,
  editing = null,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onContinue,
  continuing,
  after,
}: {
  readonly message: AgentConversationMessage
  readonly continued: boolean
  readonly scrollAnchor: boolean
  readonly canEdit?: boolean
  readonly editing?: AgentMessageEditDraft | null
  readonly onStartEdit?: (messageId: string) => void
  readonly onCancelEdit?: () => void
  readonly onSubmitEdit?: (
    messageId: string,
    text: string,
    attachments: readonly AgentFileRef[],
    context: readonly AgentContextEntryInput[]
  ) => void
  readonly onContinue?: () => void
  readonly continuing?: boolean
  readonly after?: ReactNode
}) {
  const trailing =
    after ??
    (message.unfinished ? (
      <UnfinishedMarker
        unfinished={message.unfinished}
        {...(onContinue ? { onContinue, continuing } : {})}
      />
    ) : undefined)

  return (
    <MessageScrollerItem messageId={message.key} scrollAnchor={scrollAnchor}>
      <MessageView
        message={message}
        continued={continued}
        canEdit={canEdit}
        editing={editing}
        onStartEdit={onStartEdit}
        onCancelEdit={onCancelEdit}
        onSubmitEdit={onSubmitEdit}
        onContinue={onContinue}
        continuing={continuing}
        after={trailing}
      />
    </MessageScrollerItem>
  )
})

/**
 * The user messages that directly follow another from the same author. An answer between two
 * messages starts a new run.
 */
function continuedUserMessages(messages: readonly AgentConversationMessage[]): Set<string> {
  const continued = new Set<string>()
  let lastUserAuthor: string | null = null

  for (const message of messages) {
    if (message.role === "assistant") {
      lastUserAuthor = null
      continue
    }

    const key = message.author ? principalKey(message.author) : null
    if (key !== null && key === lastUserAuthor) continued.add(message.key)
    lastUserAuthor = key
  }

  return continued
}

const THINKING = "thinking"

/**
 * The row the current turn anchors: the question it answers. A turn Continue started answers none
 * of the reader's messages, as an answer of an earlier turn follows the last one: it anchors its
 * own reply instead, or the thinking row until that reply streams.
 */
function currentTurnAnchor(
  messages: readonly AgentConversationMessage[],
  turnRunId: string | null | undefined
): string | undefined {
  // A message the turn read as it answered comes after its first reply: the turn still answers the
  // one before, and the view stays where it is.
  const firstReply = messages.findIndex(
    (message) => message.role === "assistant" && message.runId === (turnRunId ?? null)
  )
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message) continue
    if (message.role === "user" && firstReply !== -1 && index > firstReply) continue
    if (message.role === "user") return message.key

    const earlierAnswer = message.id !== null && message.runId !== (turnRunId ?? null)
    if (earlierAnswer) {
      const reply = messages.at(-1)
      return reply?.role === "assistant" && reply.runId === turnRunId ? reply.key : THINKING
    }
  }

  return undefined
}

function lastKey(
  messages: readonly AgentConversationMessage[],
  matches: (message: AgentConversationMessage) => boolean
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message && matches(message)) return message.key
  }
  return undefined
}
