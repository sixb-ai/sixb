import type { Principal, UserPrincipal } from "../auth/types"
import { isPlainRecord } from "../json"
import type {
  AgentContextCheckpointRecord,
  AgentMessageRecord,
  AgentRunRecord,
  AgentThreadParticipantRecord,
  AgentThreadRecord,
  ConversationAgentRunRecord,
  SubagentRunRecord,
} from "../storage/agents"
import { runPlaceKey } from "../storage/agents/provider"
import type { AiModelCallUsageRecord } from "../storage/ai-usage"
import type { ExecutionRecord } from "../storage/executions/types"
import { isPausedSubagentRun } from "./approvals"
import { userCanRunAgent } from "./authority"
import type { AgentRunSessionHost } from "./run-session"
import { listSubagentThreadRuns } from "./subagent-runs"
import { conversationThreadId } from "./thread-access"

// What a run reads to prepare, read in one go when it starts. Plain data: a runner in the worker
// gets it in process, and a runner over HTTP gets the same thing as one answer.

/** What a run starts from: a conversation turn's, or a child's. */
export type AgentRunContext = AgentTurnContext | AgentChildContext

export interface AgentTurnContext {
  readonly kind: "conversation"
  readonly thread: AgentThreadRecord | null
  readonly execution: ExecutionRecord | null
  /** Everyone added to the thread, even someone who cannot read it now. */
  readonly participants: readonly AgentThreadParticipantRecord[]
  /** The participants who can read the thread now: active users the project lets use the Agent. */
  readonly readers: readonly UserPrincipal[]
  /**
   * Display names of the people the turn names, by `type:id`: its requester, the thread's owner,
   * its readers and who wrote its retained messages. Someone without one is absent.
   */
  readonly names: Readonly<Record<string, string>>
  readonly history: AgentTurnHistory
}

/** A conversation's history as a turn reads it: the latest checkpoint and what follows it. */
export interface AgentTurnHistory {
  readonly checkpoint: AgentContextCheckpointRecord | null
  /** The messages after the checkpoint, oldest first. */
  readonly messages: readonly AgentMessageRecord[]
  /** The time zone of the run that answered each retained user message, by message id. */
  readonly sentTimeZones: Readonly<Record<string, string>>
  /**
   * The locale of the run that answered each retained user message, by message id. Absent from a
   * project that predates it.
   */
  readonly sentLocales?: Readonly<Record<string, string>>
  /**
   * Retained user messages where the conversation changed workspace (between the cloud, computers
   * or folders) since the message before. Stored run history decides it, so the system prompt
   * carries no move timestamp and cached prefixes hold across round-trip moves.
   */
  readonly movedMessageIds?: readonly string[]
  /**
   * The model call that ended the latest assistant message after the checkpoint: what a token
   * estimate anchors on, as the provider counted it. None when that message's run compacted the
   * thread and did not succeed.
   */
  readonly usageAnchor?: {
    readonly messageId: string
    readonly modelCall: AiModelCallUsageRecord
  }
}

export interface AgentChildContext {
  readonly kind: "subagent"
  /** The turn that spawned the child, as it is now. */
  readonly parent: AgentRunRecord | null
  readonly execution: ExecutionRecord | null
  /** The child's own thread. */
  readonly thread: AgentThreadRecord | null
  /** The thread of the conversation the child works for. */
  readonly conversation: AgentThreadRecord | null
  /** The child's thread as a run reads it: its latest checkpoint and what follows it. */
  readonly history: AgentTurnHistory
  /**
   * The message that started the thread, its task, when a checkpoint summarized it: a child's
   * requests keep it as it is, ahead of the summary.
   */
  readonly task?: AgentMessageRecord
  /** The run of the thread that paused on its held calls, when this run continues it. */
  readonly paused?: SubagentRunRecord
  /** The display name of whoever asked for the parent turn, by `type:id`, when they have one. */
  readonly names: Readonly<Record<string, string>>
}

/** Read what a run starts from. */
export async function readAgentRunContext(
  host: AgentRunSessionHost,
  run: AgentRunRecord
): Promise<AgentRunContext> {
  const execution = await host.storage.executions.getById({
    projectId: host.projectId,
    id: run.executionId,
  })
  return run.kind === "conversation"
    ? readTurnContext(host, run, execution)
    : readChildContext(host, run, execution)
}

/** What reading a thread's history needs: its messages, checkpoints, runs and calls. */
export interface AgentTurnHistoryHost {
  readonly projectId: string
  readonly storage: Pick<AgentRunSessionHost["storage"], "agents" | "aiUsage">
}

/** A conversation's history: its latest checkpoint and the messages after it. */
export async function readAgentTurnHistory(
  host: AgentTurnHistoryHost,
  threadId: string,
  options?: { readonly thread?: AgentThreadRecord | null }
): Promise<AgentTurnHistory> {
  const [{ checkpoint, messages }, thread] = await Promise.all([
    readRetainedHistory(host, threadId),
    options && "thread" in options
      ? Promise.resolve(options.thread ?? null)
      : host.storage.agents.threads.getById({ projectId: host.projectId, id: threadId }),
  ])
  const [sent, usageAnchor] = await Promise.all([
    readSentSettings(host, threadId, messages, checkpoint, thread),
    readUsageAnchor(host, messages, checkpoint),
  ])
  return { checkpoint, messages, ...sent, ...(usageAnchor ? { usageAnchor } : {}) }
}

/**
 * What a turn reads of a thread's history, without the settings each message was sent with: its
 * latest checkpoint, the messages after it, and the call they end with.
 */
export async function readAgentThreadHistory(
  host: AgentTurnHistoryHost,
  threadId: string
): Promise<Pick<AgentTurnHistory, "checkpoint" | "messages" | "usageAnchor">> {
  const { checkpoint, messages } = await readRetainedHistory(host, threadId)
  const usageAnchor = await readUsageAnchor(host, messages, checkpoint)
  return { checkpoint, messages, ...(usageAnchor ? { usageAnchor } : {}) }
}

async function readRetainedHistory(host: AgentTurnHistoryHost, threadId: string) {
  const { projectId } = host
  const agents = host.storage.agents
  const checkpoint = await agents.checkpoints.getLatest({ projectId, threadId })
  const { messages } = await agents.messages.list({
    projectId,
    threadId,
    ...(checkpoint ? { afterSeq: checkpoint.summarizedThroughSeq } : {}),
    order: "asc",
  })
  return { checkpoint, messages }
}

async function readTurnContext(
  host: AgentRunSessionHost,
  run: AgentRunRecord & { readonly kind: "conversation" },
  execution: ExecutionRecord | null
): Promise<AgentTurnContext> {
  const { projectId } = host
  const thread = await host.storage.agents.threads.getById({ projectId, id: run.threadId })
  const [participants, history] = await Promise.all([
    host.storage.agents.threads.listParticipants({ projectId, threadIds: [run.threadId] }),
    readAgentTurnHistory(host, run.threadId, { thread }),
  ])
  const readers = await readReaders(host, participants)
  const named: Principal[] = [
    ...(execution?.requestedBy?.type === "user" ? [execution.requestedBy] : []),
    ...(thread ? [thread.ownerPrincipal] : []),
    ...readers,
    ...history.messages.flatMap((message) =>
      message.role === "user" && message.authorPrincipal ? [message.authorPrincipal] : []
    ),
  ]
  return {
    kind: "conversation",
    thread,
    execution,
    participants,
    readers,
    names: await readNames(host, named),
    history,
  }
}

/**
 * The latest of a child thread's runs that succeeded and is still in its thread. An attempt a
 * retry cleared away succeeded too, under the turn that failed, and left the thread with its
 * trigger.
 */
async function latestKeptSuccess(
  host: AgentRunSessionHost,
  runs: readonly SubagentRunRecord[]
): Promise<SubagentRunRecord | undefined> {
  for (const run of [...runs].reverse()) {
    if (run.status !== "succeeded") continue
    const trigger = await host.storage.agents.messages.getById({
      projectId: host.projectId,
      id: run.triggerMessageId,
    })
    if (trigger) return run
  }
  return undefined
}

async function readChildContext(
  host: AgentRunSessionHost,
  run: SubagentRunRecord,
  execution: ExecutionRecord | null
): Promise<AgentChildContext> {
  const { projectId } = host
  const agents = host.storage.agents
  const thread = await agents.threads.getById({ projectId, id: run.threadId })
  const [parent, history, runs] = await Promise.all([
    agents.runs.getById({ projectId, id: run.parentRunId }),
    readAgentTurnHistory(host, run.threadId, { thread }),
    listSubagentThreadRuns(agents, { projectId, threadId: run.threadId }),
  ])
  const [conversation, task] = await Promise.all([
    thread ? agents.threads.getById({ projectId, id: conversationThreadId(thread) }) : null,
    history.checkpoint
      ? agents.messages
          .list({ projectId, threadId: run.threadId, order: "asc", limit: 1 })
          .then(({ messages }) => messages[0])
      : undefined,
  ])
  // A continuation goes on from the latest run that succeeded: only a child paused on its calls
  // succeeds without ending its thread.
  const previous = await latestKeptSuccess(host, runs)
  const paused = previous && isPausedSubagentRun(previous) ? previous : undefined
  return {
    kind: "subagent",
    parent,
    execution,
    thread,
    conversation,
    history,
    ...(task ? { task } : {}),
    ...(paused ? { paused } : {}),
    names: await readNames(host, execution?.requestedBy ? [execution.requestedBy] : []),
  }
}

/**
 * The participants who can read the thread now: active users the project's roles let use the
 * Agent. Someone added before losing access is not named to the model as taking part.
 */
async function readReaders(
  host: AgentRunSessionHost,
  participants: readonly AgentThreadParticipantRecord[]
): Promise<readonly UserPrincipal[]> {
  const readers = await Promise.all(
    participants.map(async ({ principal }) => {
      const user = await readUser(host, principal.id)
      if (user?.status !== "active") return null
      const allowed = await userCanRunAgent({
        auth: host.storage.auth,
        projectId: host.projectId,
        userId: principal.id,
        security: host.security,
      })
      return allowed ? principal : null
    })
  )
  return readers.filter((reader) => reader !== null)
}

async function readNames(
  host: AgentRunSessionHost,
  principals: readonly Principal[]
): Promise<Readonly<Record<string, string>>> {
  const users = [
    ...new Set(
      principals.flatMap((principal) => (principal.type === "user" ? [principal.id] : []))
    ),
  ]
  const names: Record<string, string> = {}
  await Promise.all(
    users.map(async (id) => {
      const name = (await readUser(host, id))?.displayName
      if (name) names[`user:${id}`] = name
    })
  )
  return names
}

function readUser(host: AgentRunSessionHost, id: string) {
  return host.storage.auth.users.getById({ projectId: host.projectId, id })
}

/**
 * The time zone, locale and workspace transitions of each retained user message: read from the
 * runs that answered them, so every later turn replays the exact same bytes.
 */
async function readSentSettings(
  host: AgentTurnHistoryHost,
  threadId: string,
  messages: readonly AgentMessageRecord[],
  checkpoint: AgentContextCheckpointRecord | null,
  thread: AgentThreadRecord | null
): Promise<Pick<AgentTurnHistory, "sentTimeZones" | "sentLocales" | "movedMessageIds">> {
  const userMessages = messages.filter((message) => message.role === "user")
  const oldest = userMessages[0]
  if (!oldest || thread?.kind === "subagent") return { sentTimeZones: {}, sentLocales: {} }

  // A run starts after its trigger message, so this window holds every run that answered one;
  // after a compaction, also check the latest summarized turn to catch a move right across it.
  const [{ runs }, earlier] = await Promise.all([
    host.storage.agents.runs.list({
      projectId: host.projectId,
      threadId,
      kinds: ["conversation"],
      startedAfter: new Date(oldest.createdAt.getTime() - 1),
    }),
    checkpoint
      ? host.storage.agents.runs.list({
          projectId: host.projectId,
          threadId,
          kinds: ["conversation"],
          startedBefore: new Date(oldest.createdAt.getTime()),
          order: "desc",
          limit: 5,
        })
      : Promise.resolve({ runs: [] }),
  ])
  const retained = new Set(userMessages.map((message) => message.id))
  const zones: Record<string, string> = {}
  const locales: Record<string, string> = {}
  const places: Record<string, string> = {}
  for (const message of userMessages) {
    // A message a turn read mid-run keeps the settings it was rendered with, so a later turn closes
    // it with the same `<sixb_current_time>`.
    const metadata = isPlainRecord(message.metadata) ? message.metadata : undefined
    if (typeof metadata?.timeZone === "string") zones[message.id] = metadata.timeZone
    if (typeof metadata?.locale === "string") locales[message.id] = metadata.locale
  }
  // Oldest first so a retried turn's latest run records where the message ultimately ran.
  for (const run of [...runs].reverse()) {
    if (run.kind !== "conversation" || !retained.has(run.triggerMessageId)) continue

    if (run.spec?.timeZone) zones[run.triggerMessageId] = run.spec.timeZone
    if (run.spec?.locale) locales[run.triggerMessageId] = run.spec.locale
    places[run.triggerMessageId] = runPlaceKey(run.spec)
  }

  // The latest turn the summary holds. It may have started after the oldest message kept, one sent
  // while it waited: look for it in both lists.
  const priorRun = await latestSummarizedRun(host, [...runs, ...earlier.runs], retained)
  const movedMessageIds = detectMovedMessages({
    userMessages,
    checkpoint,
    places,
    priorPlace: priorRun ? runPlaceKey(priorRun.spec) : undefined,
  })
  return {
    sentTimeZones: zones,
    sentLocales: locales,
    ...(movedMessageIds.length > 0 ? { movedMessageIds } : {}),
  }
}

/**
 * The newest turn whose trigger message the summary holds. A turn whose message isn't kept is
 * either summarized, its message still stored, or rewound by an edit, its message deleted: only the
 * first tells where the conversation ran before its oldest kept message.
 */
async function latestSummarizedRun(
  host: AgentTurnHistoryHost,
  runs: readonly AgentRunRecord[],
  retained: ReadonlySet<string>
): Promise<ConversationAgentRunRecord | undefined> {
  const candidates = runs
    .filter(
      (run): run is ConversationAgentRunRecord =>
        run.kind === "conversation" && !retained.has(run.triggerMessageId)
    )
    .sort((left, right) => startOf(right) - startOf(left))

  const rewound = new Set<string>()
  for (const run of candidates) {
    if (rewound.has(run.triggerMessageId)) continue

    const trigger = await host.storage.agents.messages.getById({
      projectId: host.projectId,
      id: run.triggerMessageId,
    })
    if (trigger) return run
    rewound.add(run.triggerMessageId)
  }
  return undefined
}

/** When a run started, or was admitted when it never did: the order the run lists sort by. */
function startOf(run: AgentRunRecord): number {
  return (run.startedAt ?? run.createdAt).getTime()
}

/**
 * The user messages that ran in another workspace than the one before them. Only runs decide it,
 * never the thread's latest move, so a message keeps its note, or its lack of one, at every later
 * turn: a round trip with no turn in between changes nothing, and the workspace it comes back to
 * reads its cached prefix again.
 */
function detectMovedMessages(input: {
  readonly userMessages: readonly AgentMessageRecord[]
  readonly checkpoint: AgentContextCheckpointRecord | null
  readonly places: Readonly<Record<string, string>>
  readonly priorPlace: string | undefined
}): readonly string[] {
  const moved: string[] = []
  let previous = input.priorPlace

  // A message with no run of its own, such as one sent into a turn that runs, decides nothing.
  // Before any run of the thread, though, such messages are a fork's copies, answered in its
  // source's workspace, as is a summary with no run before it: the fork's first turn starts
  // elsewhere.
  let inherited = previous === undefined && input.checkpoint !== null

  for (const message of input.userMessages) {
    const place = input.places[message.id]
    if (place === undefined) {
      inherited = true
      continue
    }

    const crossed = previous === undefined ? inherited : previous !== place
    if (crossed) moved.push(message.id)
    previous = place
  }
  return moved
}

/**
 * The history's anchoring call, when its counts say what the next request to `model` weighs: the
 * call is that model's, counted both input and output, and read its stored steps whole. A call
 * whose request the turn reduced read less than those steps replay, so it says nothing of what
 * the next request weighs, nor of the thread's own rate. `index` is its message's in `messages`.
 */
export function matchingAgentUsageAnchor(
  history: Pick<AgentTurnHistory, "usageAnchor" | "messages">,
  model: { readonly providerId: string; readonly modelId: string }
):
  | { readonly index: number; readonly inputTokens: number; readonly outputTokens: number }
  | undefined {
  const anchor = history.usageAnchor
  const index = anchor
    ? history.messages.findIndex((message) => message.id === anchor.messageId)
    : -1
  const call = anchor?.modelCall
  const inputTokens = call?.usage.inputTokens
  const outputTokens = call?.usage.outputTokens

  const lastStep = [...(history.messages[index]?.parts ?? [])]
    .reverse()
    .find((part) => part.type === "step-start")
  if (lastStep?.type === "step-start" && lastStep.reducedRequest) return undefined
  if (
    index < 0 ||
    call?.providerId !== model.providerId ||
    call.requestedModelId !== model.modelId ||
    inputTokens === undefined ||
    inputTokens <= 0 ||
    outputTokens === undefined ||
    outputTokens <= 0
  ) {
    return undefined
  }
  return { index, inputTokens, outputTokens }
}

async function readUsageAnchor(
  host: AgentTurnHistoryHost,
  messages: readonly AgentMessageRecord[],
  checkpoint: AgentContextCheckpointRecord | null
): Promise<AgentTurnHistory["usageAnchor"]> {
  const afterSeq = checkpoint?.observedHeadSeq ?? 0
  const anchor = [...messages]
    .reverse()
    .find((message) => message.role === "assistant" && message.seq > afterSeq && message.runId)
  if (!anchor?.runId) return undefined
  const run = await host.storage.agents.runs.getById({
    projectId: host.projectId,
    id: anchor.runId,
  })
  if (!run) return undefined

  // A run that compacted the thread and did not finish may have ended on its summary's call, which
  // read the history the summary replaced: it anchors nothing.
  if (run.id === checkpoint?.createdByRunId && run.status !== "succeeded") return undefined

  const modelCall = await host.storage.aiUsage.getLatestForExecution({
    projectId: host.projectId,
    executionId: run.executionId,
  })
  return modelCall ? { messageId: anchor.id, modelCall } : undefined
}
