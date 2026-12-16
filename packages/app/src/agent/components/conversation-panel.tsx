import { Button, Spinner } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { Plus } from "lucide-react"
import { memo, type ReactNode } from "react"
import type { ConversationComposerProps } from "../hooks/use-agent-conversation"
import { useAgentMessages } from "../i18n"
import { QuestionComposer, type QuestionComposerProps } from "../questions/question-composer"
import type { Agent, AgentContextInput, AgentThread } from "../types"
import { Composer, type ComposerProps } from "./composer"
import { PendingMessages, type PendingMessagesProps } from "./pending-messages"
import { ThreadsButton } from "./threads-button"
import { Transcript, type TranscriptProps } from "./transcript"

const EMPTY_AMBIENT_CONTEXT: readonly AgentContextInput[] = []

export interface ConversationPanelProps {
  readonly sandboxRecovery?: ReactNode
  /** A line above the composer, such as whose shared conversation this is. */
  readonly composerNotice?: ReactNode
  /** The reader follows the conversation without writing in it: no composer, the notice alone. */
  readonly readOnly?: boolean
  readonly agent: Agent | undefined
  readonly transcript: TranscriptProps
  /** The conversation's composer, and the page's choices for a conversation not created yet. */
  readonly composer: ConversationComposerProps & Pick<ComposerProps, "newThreadControls">
  /** The Agent's question, which takes the composer's place while set. */
  readonly question?: QuestionComposerProps | null
  /** What waits beside the running turn, above the composer. */
  readonly pending?: PendingMessagesProps
  readonly messagesLoading: boolean
  readonly messagesError: string | null
  /** The selected durable thread, or null while composing a new one. */
  readonly currentThread: AgentThread | null
  /** Runs active across the threads visible to this agent surface. */
  readonly runningThreadCount: number
  /** The threads where a call waits for the reader's approval. */
  readonly waitingThreadIds?: ReadonlySet<string>
  readonly onNewChat: () => void
  /** Open the page of every conversation; without it, the header offers no way there. */
  readonly onOpenThreads?: () => void
  readonly composerPlaceholder?: string
  readonly ambientContext?: readonly AgentContextInput[]
  readonly compact?: boolean
  /** Centered content for an empty conversation. Omit for the agent identity; null hides it. */
  readonly welcomeContent?: ReactNode
  readonly headerActions?: ReactNode
}

export function ConversationPanel({
  agent,
  transcript,
  composer,
  question = null,
  pending,
  messagesLoading,
  messagesError,
  currentThread,
  runningThreadCount,
  waitingThreadIds,
  onNewChat,
  onOpenThreads,
  composerPlaceholder,
  ambientContext = EMPTY_AMBIENT_CONTEXT,
  compact = false,
  welcomeContent,
  headerActions,
  sandboxRecovery,
  composerNotice,
  readOnly = false,
}: ConversationPanelProps) {
  const labels = useAgentMessages()
  // Optimistic activity (a just-sent message or a live run) takes over the pane immediately, so the
  // brief durable-message load never flashes a centered "Loading…".
  const hasActivity =
    transcript.turn.kind === "responding" ||
    transcript.messages.some((message) => message.id === null)
  const showWelcome =
    !messagesLoading && !messagesError && !hasActivity && transcript.messages.length === 0
  // What a new conversation starts in is settled once its first message is sent. The row under the
  // composer goes with the welcome, or the composer would drop by its height when the page opens.
  const { newThreadControls, newThreadPlace, ...conversationComposer } = composer
  const composerProps = showWelcome ? composer : conversationComposer
  // A reader who cannot write here cannot answer: the reply shows the question as waiting.
  const asking = readOnly ? null : question
  const renderComposer = (wideClassName?: string) => (
    <>
      {readOnly ? (
        // Where the composer would end, so the notice keeps its place at the foot of the pane.
        <div aria-hidden className={compact ? "pb-4" : "pb-3"} />
      ) : null}
      {asking ? (
        <QuestionComposer
          // The question is the conversation's last message: a new one starts over.
          key={transcript.messages.at(-1)?.key}
          {...asking}
          className={compact ? "px-4 pt-2 pb-4" : wideClassName}
        />
      ) : null}
      {/* Kept while the question asks, or while the reader can only follow, as when its owner moves
          the conversation to their computer: a draft written before is still there after. */}
      <div className="contents" hidden={asking !== null || readOnly}>
        {readOnly ? null : (
          <PendingMessages
            threadId={currentThread?.id ?? null}
            {...pending}
            className={compact ? "px-4 pb-2" : cn("pb-2", wideClassName)}
          />
        )}
        <Composer
          {...composerProps}
          // Hidden, it keeps its draft and takes nothing more: not even a file dropped on the page.
          disabled={composer.disabled || readOnly}
          placeholder={composerPlaceholder}
          className={compact ? "px-4 pt-2 pb-4" : wideClassName}
          ambientContext={ambientContext}
          compact={compact}
        />
      </div>
    </>
  )

  return (
    <div className="relative flex h-full min-h-0 flex-col" data-thread-id={currentThread?.id}>
      <ConversationHeader
        compact={compact}
        currentThreadId={currentThread?.id ?? null}
        runningThreadCount={runningThreadCount}
        waitingThreadIds={waitingThreadIds}
        headerActions={headerActions}
        onOpenThreads={onOpenThreads}
        onNewChat={onNewChat}
      />

      {showWelcome ? (
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            !compact && "md:justify-center md:px-8 md:pb-[25vh] lg:pb-[27vh]"
          )}
        >
          <Welcome agent={agent} compact={compact} content={welcomeContent} />
          <div className="shrink-0">
            {sandboxRecovery}
            {composerNotice}
            {renderComposer("md:bg-transparent md:px-0 md:pt-0 md:pb-0")}
          </div>
        </div>
      ) : (
        <>
          <div className="relative flex min-h-0 flex-1 flex-col">
            {/* Scrolled content fades under the header instead of being cut at its edge. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 z-10 h-6 bg-gradient-to-b from-background to-transparent"
            />
            {messagesLoading && !hasActivity ? (
              <div className="flex flex-1 items-center justify-center">
                <LoadingInline label={labels.chat.loadingConversation} />
              </div>
            ) : messagesError && !hasActivity ? (
              <div className="flex flex-1 items-center justify-center px-6 text-center">
                <p className="max-w-md text-sm text-destructive">{messagesError}</p>
              </div>
            ) : (
              <Transcript onNewThread={onNewChat} {...transcript} onAnswer={asking?.onAnswer} />
            )}
          </div>

          <div className="shrink-0">
            {sandboxRecovery}
            {composerNotice}
            {renderComposer()}
          </div>
        </>
      )}
    </div>
  )
}

function Welcome({
  agent,
  compact,
  content,
}: {
  agent: Agent | undefined
  compact: boolean
  content?: ReactNode
}) {
  const name = agent?.name ?? "Agent"

  if (content !== undefined) {
    return (
      <div
        className={cn(
          "flex min-h-0 flex-1 items-center justify-center px-4 text-center",
          compact ? "-translate-y-3" : "md:flex-none md:px-0 md:pb-8"
        )}
      >
        {content}
      </div>
    )
  }

  if (!compact) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center md:flex-none md:px-0 md:pb-8">
        <div className="inline-flex max-w-full items-center justify-center gap-1.5 md:gap-3">
          <p className="min-w-0 truncate text-2xl font-semibold tracking-tight text-foreground md:text-3xl">
            {name}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 -translate-y-3 items-center justify-center px-4 text-center">
      <div className="inline-flex max-w-full items-center justify-center gap-3">
        <p
          className={cn(
            "min-w-0 truncate font-semibold tracking-tight text-foreground",
            "text-xl md:text-2xl"
          )}
        >
          {name}
        </p>
      </div>
    </div>
  )
}

function LoadingInline({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-muted-foreground">
      <Spinner className="size-4" />
      <span className="text-sm">{label}</span>
    </div>
  )
}

const ConversationHeader = memo(function ConversationHeader({
  compact,
  currentThreadId,
  runningThreadCount,
  waitingThreadIds,
  headerActions,
  onOpenThreads,
  onNewChat,
}: {
  readonly compact: boolean
  readonly currentThreadId: string | null
  readonly runningThreadCount: number
  readonly waitingThreadIds?: ReadonlySet<string>
  readonly headerActions?: ReactNode
  readonly onOpenThreads?: () => void
  readonly onNewChat: () => void
}) {
  const labels = useAgentMessages()
  return (
    <header
      data-agent-conversation-header=""
      className={cn("flex shrink-0 items-center gap-1 px-2.5 py-2.5", compact && "h-11 py-1.5")}
    >
      <div className="ml-auto flex items-center gap-1">
        {headerActions}
        {onOpenThreads ? (
          <ThreadsButton
            currentThreadId={currentThreadId}
            runningThreadCount={runningThreadCount}
            waitingThreadIds={waitingThreadIds}
            onOpen={onOpenThreads}
          />
        ) : null}
        <Button
          variant="ghost"
          size="icon-lg"
          onClick={onNewChat}
          aria-label={labels.threads.new}
          className="[&_svg]:size-5"
        >
          <Plus />
        </Button>
      </div>
    </header>
  )
})
