import { AGENT_MESSAGE_DELIVERIES, MAX_AGENT_CONTEXT_ENTRIES } from "@sixb/core"
import { MAX_AGENT_CONTEXT_LABEL_LENGTH } from "@sixb/core/agents/context"
import { ARTIFACT_KINDS } from "@sixb/core/artifacts"
import { CONTROL_CHARACTER } from "@sixb/core/internal/agent-run-storage-provider"
import { LANGUAGE_MODEL_TIERS } from "@sixb/core/models"
import {
  AGENT_RUN_DIAGNOSTIC_CODES,
  AGENT_RUN_FAILURE_CODES,
  AGENT_RUN_FINISH_REASONS,
  type AgentRunFailureCode,
  type SixbFailure,
} from "@sixb/core/storage"
import { z } from "zod"
import {
  AgentApprovalCallSummarySchema,
  AgentApprovalModeSchema,
  AgentApprovalModeSourceSchema,
  AgentApprovalOutcomeSchema,
  AgentApprovalSchema,
  AgentApprovalStatusSchema,
} from "./agent-approvals"
import { AiCostSummarySchema } from "./ai-accounting"
import { AiUsageSummarySchema } from "./ai-usage"
import { ErrorResponseSchema, JsonValueSchema, sixbFailureSchema } from "./common"
import { FileRefSchema } from "./files"
import { LanguageModelRefSchema, ModelReasoningSchema } from "./models"

export const AgentRunFailureSchema: z.ZodType<SixbFailure<AgentRunFailureCode>> =
  sixbFailureSchema(AGENT_RUN_FAILURE_CODES)

export const AgentThreadParamsSchema = z.object({
  threadId: z.string().min(1),
})

export const AgentRunParamsSchema = z.object({
  runId: z.string().min(1),
})

export const AgentMessageFileContentParamsSchema = AgentThreadParamsSchema.extend({
  messageId: z.string().min(1),
})

export const AgentPrincipalSchema = z.object({
  type: z.enum(["user", "serviceAccount", "system"]),
  id: z.string().min(1),
})

export const AgentAuthorizablePrincipalSchema = z.object({
  type: z.enum(["user", "serviceAccount"]),
  id: z.string().min(1),
})

/** How a message sent to a thread is delivered while a turn runs. */
export const AgentMessageDeliverySchema = z.enum(AGENT_MESSAGE_DELIVERIES)

export const AgentObjectContextSchema = z.object({
  kind: z.literal("object"),
  ref: z.object({
    objectTypeId: z.string().min(1),
    primaryId: z.string().min(1),
  }),
  label: z
    .string()
    .min(1)
    .max(MAX_AGENT_CONTEXT_LABEL_LENGTH)
    .optional()
    .describe("Shown in the chat instead of the object's title. Never sent to the model."),
})

export const AgentArtifactContextSchema = z.object({
  kind: z.literal("artifact"),
  id: z.string().min(1).describe("The artifact the person has open, such as art_k3m9q2x7tp"),
  label: z
    .string()
    .min(1)
    .max(MAX_AGENT_CONTEXT_LABEL_LENGTH)
    .optional()
    .describe("Shown in the chat instead of the artifact's title. Never sent to the model."),
})

export const AgentAppStateContextSchema = z.object({
  kind: z.literal("app-state"),
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  value: JsonValueSchema,
})

export const AgentContextInputSchema = z.discriminatedUnion("kind", [
  AgentObjectContextSchema,
  AgentArtifactContextSchema,
  AgentAppStateContextSchema,
])

export const AgentContextOriginSchema = z.enum(["ambient", "explicit"])

export const AgentContextEntryInputSchema = z.object({
  context: AgentContextInputSchema,
  origin: AgentContextOriginSchema,
})

export const AgentContextPartSchema = AgentContextEntryInputSchema.extend({
  type: z.literal("context"),
})

export const AgentDescriptorSchema = z.object({
  name: z.string(),
  model: LanguageModelRefSchema,
})

export const AgentThreadStatusSchema = z.enum(["active", "archived"])

export const AgentThreadListQuerySchema = z
  .object({
    status: AgentThreadStatusSchema.optional(),
    /** `true` lists the threads other users added the caller to, instead of the caller's own. */
    sharedWithMe: z.enum(["true", "false"]).optional(),
    limit: z.string().optional(),
    offset: z.string().optional(),
    order: z.enum(["asc", "desc"]).optional(),
  })
  .strict()

/** Shown back to its owner as written, so it holds no control character. */
const plainText = (schema: z.ZodString) =>
  schema.refine((text) => !CONTROL_CHARACTER.test(text), "has a control character")

/** Where on your computer a thread runs: the computer `sixb` is open on, and its folder there. */
export const AgentThreadComputerInputSchema = z
  .object({
    /** The id `sixb` keeps for the computer, beside its sign-in. */
    id: plainText(z.string().trim().min(1).max(200)),
    /** What you call the computer, such as "Anthony's MacBook Pro". */
    name: plainText(z.string().trim().min(1).max(120)),
    /** The absolute path its turns work in. */
    folder: plainText(z.string().min(1).max(4096)),
  })
  .strict()

/**
 * A background command `sixb` runs for one of your threads on your computer: it outlives the turn
 * that started it, until it exits, the agent or you stop it, or `sixb` closes.
 */
export const AgentBackgroundCommandSchema = z
  .object({
    threadId: z.string().min(1).max(200),
    /** `bg_<hex>`, as the agent's tools name it: with `startedAt`, it names the command. */
    id: z.string().min(1).max(200),
    /** Its first 1,000 characters. */
    command: z.string().max(1_000),
    status: z.enum(["running", "exited", "stopped"]),
    /** Once it ended: a stopped command's is its signal's, such as 143 for SIGTERM. */
    exitCode: z.number().int().optional(),
    startedAt: z.string().min(1).max(200),
    endedAt: z.string().max(200).optional(),
  })
  .strict()

export const CreateAgentThreadBodySchema = z
  .object({
    title: z.string().trim().min(1).optional(),
    threadId: z.string().trim().min(1).optional(),
    sandbox: z.record(z.string(), JsonValueSchema).optional(),
    /** Run its turns on your computer, which claims them, instead of in the cloud. */
    runsOn: z.literal("computer").optional(),
    /** The computer and folder its turns run in: required with `runsOn: "computer"`. */
    computer: AgentThreadComputerInputSchema.optional(),
  })
  .strict()

/** A user the thread's owner added: they read the whole conversation and talk in it. */
/** A principal with its account's display name, as message authors and thread people are named. */
export const AgentMessageAuthorSchema = AgentPrincipalSchema.extend({
  displayName: z.string().optional(),
})

export const AgentThreadParticipantSchema = z.object({
  principal: AgentMessageAuthorSchema.extend({ type: z.literal("user") }),
  addedAt: z.string(),
  addedBy: AgentPrincipalSchema,
})

export const AgentRunStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
])

export const AgentRunFinishReasonSchema = z.enum(AGENT_RUN_FINISH_REASONS)

/** Your place in a conversation: how far your reading reached, and what is new. */
export const AgentThreadReadSchema = z.object({
  threadId: z.string(),
  /** The seq of the last message your reading reached; 0 when it reached none. */
  throughSeq: z.number(),
  /** The thread's newest message seq. */
  headSeq: z.number(),
  /** Messages past your place that someone else wrote: not yours, nor approval outcomes alone. */
  unread: z.number(),
  /** When you last marked it read. */
  readAt: z.string().optional(),
})

/** The newest run of a thread, enough to offer Continue or Retry without reading it. */
export const AgentThreadLastRunSchema = z.object({
  id: z.string(),
  status: AgentRunStatusSchema,
  finishReason: AgentRunFinishReasonSchema.optional(),
  errorCode: z.enum(AGENT_RUN_FAILURE_CODES).optional(),
  completedAt: z.string().optional(),
  /** Who asked for it, when it ended short: only they can run it again. */
  requestedBy: AgentAuthorizablePrincipalSchema.optional(),
})

export const MarkAgentThreadReadBodySchema = z
  .object({ throughMessageId: z.string().trim().min(1).optional() })
  .strict()

export const MarkAgentThreadReadResponseSchema = z.object({ read: AgentThreadReadSchema })

export const AgentThreadSchema = z.object({
  sandboxState: z
    .object({
      name: z.string(),
      status: z.enum(["new", "busy", "ready", "blocked", "unavailable"]),
      initialized: z.boolean(),
    })
    .optional(),
  id: z.string(),
  projectId: z.string(),
  /** A conversation, or the thread a sub-agent works in: read through its conversation. */
  kind: z.enum(["conversation", "subagent"]),
  /** A sub-agent's thread: its conversation, the turn that spawned it, and its key there. */
  parent: z
    .object({
      threadId: z.string(),
      /** The turn that spawned it; its later runs work under the turns that go on with it. */
      spawnedBy: z.string(),
      key: z.string(),
    })
    .optional(),
  ownerPrincipal: AgentPrincipalSchema,
  /** The owner, named by their account. */
  owner: AgentMessageAuthorSchema,
  participants: z.array(AgentThreadParticipantSchema),
  title: z.string().optional(),
  sandboxParams: z.record(z.string(), JsonValueSchema).optional(),
  /** Its turns run on its owner's computer; absent, in the cloud. */
  runsOn: z.literal("computer").optional(),
  /**
   * Where on its owner's computer it runs, and whether `sixb` is open there now: shown to its owner
   * alone. Absent for a computer's thread from before folders were kept, until its owner moves it.
   */
  computer: z
    .object({
      id: z.string(),
      name: z.string(),
      folder: z.string(),
      online: z.boolean(),
    })
    .optional(),
  /**
   * Its background commands on its owner's computer, as `sixb` reported them while open: the
   * running ones, then the latest to end, wherever the thread runs now. `stopping` while a stop
   * you asked for is on its way. Shown to its owner alone.
   */
  backgroundCommands: z
    .array(AgentBackgroundCommandSchema.extend({ stopping: z.boolean().optional() }))
    .optional(),
  /** When its turns last moved to where they run now: the files earlier turns used are not here. */
  movedAt: z.string().optional(),
  status: AgentThreadStatusSchema,
  activeRunId: z.string().nullable(),
  lastMessageAt: z.string().optional(),
  messageCount: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Your place in it: absent for an observer, and for code that is not a person. */
  read: AgentThreadReadSchema.optional(),
  /** Its newest run, so a client can offer Continue or Retry without reading it. */
  lastRun: AgentThreadLastRunSchema.optional(),
  /** Your mode in this thread, when the thread is read alone. */
  approvalMode: AgentApprovalModeSchema.optional(),
  /**
   * Where your mode in this thread comes from, with `approvalMode`. `run`: a sub-agent's thread,
   * whose mode is its latest run's, copied from the turn it works under, for every reader.
   */
  approvalModeSource: AgentApprovalModeSourceSchema.optional(),
})

export const AgentThreadListResponseSchema = z.object({
  threads: z.array(AgentThreadSchema),
  hasMore: z.boolean(),
  total: z.number(),
})

export const CreateAgentThreadResponseSchema = z.object({
  thread: AgentThreadSchema,
})

/** The computer and folder a thread moves to, whether it runs in the cloud or elsewhere. */
export const MoveAgentThreadToComputerBodySchema = z
  .object({ computer: AgentThreadComputerInputSchema })
  .strict()

export const AgentComputerSessionParamsSchema = z.object({
  sessionId: z.string().trim().min(1).max(200),
})

export const HoldAgentComputerSessionBodySchema = z
  .object({
    computer: AgentThreadComputerInputSchema,
    /**
     * Your threads' background commands this `sixb` runs or ran: the running ones, then the latest
     * to end. Absent, none.
     */
    backgroundCommands: z.array(AgentBackgroundCommandSchema).max(64).optional(),
  })
  .strict()

/** A background command by its start, as its id comes again once `sixb` restarts. */
export const AgentBackgroundCommandRefSchema = z.object({
  threadId: z.string(),
  id: z.string(),
  startedAt: z.string(),
})

export const HoldAgentComputerSessionResponseSchema = z.object({
  /** Renew before then, or the session lapses and its threads read as offline. */
  expiresAt: z.string(),
  /** Queued turns of your threads on this computer, in this folder, for it to claim. */
  waiting: z.array(z.string()),
  /** Running background commands someone asked to stop from elsewhere, for it to stop. */
  stop: z.array(AgentBackgroundCommandRefSchema).optional(),
})

export const AgentBackgroundCommandParamsSchema = z.object({
  threadId: z.string().trim().min(1),
  commandId: z.string().trim().min(1).max(200),
})

export const StopAgentBackgroundCommandBodySchema = z
  .object({
    /** When it started, as reported: an id names another command once `sixb` restarts. */
    startedAt: z.string().trim().min(1).max(200),
  })
  .strict()

export const StopAgentBackgroundCommandResponseSchema = z.object({
  command: AgentBackgroundCommandSchema.extend({ stopping: z.boolean().optional() }),
})

/** One of your computers with `sixb` open on it now, and the folders it's open in. */
export const AgentComputerSchema = z.object({
  id: z.string(),
  name: z.string(),
  folders: z.array(z.string()),
})

export const AgentComputerListResponseSchema = z.object({
  computers: z.array(AgentComputerSchema),
})

export const AddAgentThreadParticipantsBodySchema = z
  .object({
    /**
     * Active users of the project, by id or by their account's email; someone already taking part
     * is left as they are.
     */
    users: z
      .array(
        z.union([
          z.object({ type: z.literal("user"), id: z.string().trim().min(1) }).strict(),
          z.object({ email: z.string().trim().min(1) }).strict(),
        ])
      )
      .min(1)
      .max(50),
  })
  .strict()

export const AgentThreadParticipantParamsSchema = AgentThreadParamsSchema.extend({
  userId: z.string().min(1),
})

export const AgentMessageRoleSchema = z.enum(["system", "user", "assistant"])

const AgentTextPartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
  providerMetadata: JsonValueSchema.optional(),
})

const AgentReasoningPartSchema = z.object({
  type: z.literal("reasoning"),
  text: z.string(),
  providerMetadata: JsonValueSchema.optional(),
})

const AgentStepStartPartSchema = z.object({
  type: z.literal("step-start"),
})

const AgentFilePartSchema = z.object({
  type: z.literal("file"),
  fileRef: FileRefSchema,
  providerMetadata: JsonValueSchema.optional(),
})

const AgentProviderStatePartSchema = z.object({
  type: z.literal("provider-state"),
  providerId: z.string(),
  data: JsonValueSchema,
})

const AgentToolCallBaseSchema = z.object({
  type: z.literal("tool-call"),
  toolCallId: z.string(),
  toolName: z.string(),
  dynamic: z.boolean().optional(),
  providerExecuted: z.boolean().optional(),
  input: JsonValueSchema,
  providerMetadata: JsonValueSchema.optional(),
})

const AgentToolCallOutputSchema = AgentToolCallBaseSchema.extend({
  state: z.literal("output-available"),
  output: JsonValueSchema,
  /**
   * The whole output, when it was too large for the model's context: `output` is then a bounded
   * copy. Its content is served at `/parts/<index>/outputFile/fileRef` of the message.
   */
  outputFile: z.object({ fileRef: FileRefSchema, path: z.string() }).optional(),
})

const AgentToolCallErrorSchema = AgentToolCallBaseSchema.extend({
  state: z.literal("output-error"),
  errorText: z.string(),
})

/** The user asked to continue an answer cut short; Sixb writes what the model reads. */
const AgentContinuationPartSchema = z.object({
  type: z.literal("continuation"),
})

/** How a call the Agent held ended; Sixb writes it at the start of the next message. */
const AgentApprovalOutcomePartSchema = z.object({
  type: z.literal("approval-outcome"),
  approvalId: z.string(),
  status: AgentApprovalStatusSchema.exclude(["pending"]),
  call: AgentApprovalCallSummarySchema,
  outcome: AgentApprovalOutcomeSchema.optional(),
  /** The turn's sub-agent that made the call, when the turn did not make it itself. */
  caller: z
    .object({
      runId: z.string(),
      key: z.string(),
      /** The message resumed the turn and the sub-agent, paused on its calls, went on. */
      continues: z.literal(true).optional(),
    })
    .optional(),
})

/**
 * A message a sub-agent's parent sent it, as it read it before a step: a steer, or the answer to
 * the question it asked (`inReplyTo`). Only a sub-agent's thread holds one.
 */
export const AgentMailPartSchema = z.object({
  type: z.literal("mail"),
  id: z.string(),
  from: z.literal("parent"),
  kind: z.enum(["message", "answer"]),
  inReplyTo: z.string().optional(),
  text: z.string(),
  /** It came as the sub-agent answered, so it wrote its result again. */
  afterAnswer: z.literal(true).optional(),
})

/** Questions of its sub-agents the Agent read between two steps of its reply. */
const AgentChildQuestionsPartSchema = z.object({
  type: z.literal("child-questions"),
  /** The sub-agents are of earlier turns, paused until they have their answer. */
  waiting: z.literal(true).optional(),
  questions: z.array(z.object({ id: z.string(), key: z.string(), text: z.string() })),
})

/** What the turn published, at the end of its last reply. */
const AgentArtifactsPartSchema = z.object({
  type: z.literal("artifacts"),
  artifacts: z.array(
    z.object({
      artifactId: z.string(),
      kind: z.enum(ARTIFACT_KINDS),
      title: z.string(),
      version: z.number(),
      revision: z.number(),
      /** The turn created it, rather than changed one that was there before. */
      created: z.boolean(),
    })
  ),
})

export const AgentMessagePartSchema = z.union([
  AgentTextPartSchema,
  AgentContinuationPartSchema,
  AgentApprovalOutcomePartSchema,
  AgentReasoningPartSchema,
  AgentStepStartPartSchema,
  AgentFilePartSchema,
  AgentProviderStatePartSchema,
  AgentContextPartSchema,
  AgentToolCallOutputSchema,
  AgentToolCallErrorSchema,
  AgentMailPartSchema,
  AgentChildQuestionsPartSchema,
  AgentArtifactsPartSchema,
])

export const AgentRunDiagnosticSchema = z.object({
  code: z.enum(AGENT_RUN_DIAGNOSTIC_CODES),
  severity: z.enum(["warning", "error"]),
  scope: z.enum(["run"]),
  message: z.string(),
})

const AgentContextCheckpointReasonSchema = z
  .enum(["threshold", "overflow"])
  .describe(
    "`threshold`: the conversation reached its model's limit, or came back large after its cache expired. `overflow`: the provider refused a request as too long, and the turn went on condensed."
  )

export const AgentMessageCompactionSchema = z.object({
  checkpointId: z.string(),
  reason: AgentContextCheckpointReasonSchema,
  summary: z.string(),
  createdAt: z.string(),
})

export const AgentMessageSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  threadId: z.string(),
  runId: z.string().nullable(),
  role: AgentMessageRoleSchema,
  authorPrincipal: AgentPrincipalSchema.optional(),
  seq: z.number(),
  parts: z.array(AgentMessagePartSchema),
  /** Platform-authored annotations associated with this message's run. */
  annotations: z.array(AgentRunDiagnosticSchema),
  /** A durable context summary created before this response's model call. */
  compaction: AgentMessageCompactionSchema.optional(),
  metadata: JsonValueSchema.optional(),
  contentVersion: z.number(),
  createdAt: z.string(),
  completedAt: z.string().optional(),
})

export const AgentMessagesQuerySchema = z.object({
  role: AgentMessageRoleSchema.optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
  order: z.enum(["asc", "desc"]).optional(),
})

export const AgentMessageListResponseSchema = z.object({
  messages: z.array(AgentMessageSchema),
  /** The page's distinct authors, to name each message's `authorPrincipal`. */
  authors: z.array(AgentMessageAuthorSchema),
  hasMore: z.boolean(),
  total: z.number(),
})

export const EditAgentMessageBodySchema = z
  .object({
    /** Required unless `attachments` are the whole message. */
    text: z.string().trim().min(1).optional(),
    model: LanguageModelRefSchema.optional(),
    reasoning: ModelReasoningSchema.optional(),
    /** IANA time zone of the person asking. The Agent presents dates and times in it. */
    timeZone: z.string().trim().min(1).max(100).optional(),
    /** BCP 47 language of the person asking. */
    locale: z.string().trim().min(1).max(100).optional(),
    /** What this turn may change without asking you. Omitted: your choice in the thread. */
    approvalMode: AgentApprovalModeSchema.optional(),
    attachments: z.array(FileRefSchema).optional(),
    context: z.array(AgentContextEntryInputSchema).max(MAX_AGENT_CONTEXT_ENTRIES).optional(),
    nextMessageId: z.string().trim().min(1).optional(),
  })
  .strict()

export const PostAgentMessageBodySchema = z
  .object({
    /** Required unless `continue` is set or `attachments` are the whole message. */
    text: z.string().trim().min(1).optional(),
    /** Continue the previous answer after it reached the turn limit, without text of its own. */
    continue: z.literal(true).optional(),
    model: LanguageModelRefSchema.optional(),
    reasoning: ModelReasoningSchema.optional(),
    /** IANA time zone of the person asking. The Agent presents dates and times in it. */
    timeZone: z.string().trim().min(1).max(100).optional(),
    /** BCP 47 language of the person asking. */
    locale: z.string().trim().min(1).max(100).optional(),
    /** What this turn may change without asking you. Omitted: your choice in the thread. */
    approvalMode: AgentApprovalModeSchema.optional(),
    attachments: z.array(FileRefSchema).optional(),
    context: z.array(AgentContextEntryInputSchema).max(MAX_AGENT_CONTEXT_ENTRIES).optional(),
    messageId: z.string().trim().min(1).optional(),
    /**
     * Where the message goes while a turn runs: `auto` starts a turn and refuses while one runs,
     * `steer` reaches it, `queue` waits for the next, and `send_now` stops it and goes.
     */
    delivery: AgentMessageDeliverySchema.optional(),
  })
  .strict()

/** What to look for in the caller's earlier conversations. */
export const SearchAgentThreadsBodySchema = z
  .object({
    /** In the person's words: at most 8,000 characters. */
    text: z.string().trim().min(1).max(8000),
    /** Only turns from this instant on. */
    since: z.string().datetime({ offset: true }).optional(),
    /** Only turns before this instant: a result's `searchedFrom` goes further back. */
    until: z.string().datetime({ offset: true }).optional(),
    /** At most this many conversations: 10 by default. */
    limit: z.number().int().min(1).max(25).optional(),
  })
  .strict()

export const AgentThreadSearchTurnSchema = z.object({
  /** The person's message that opens the turn. */
  messageId: z.string(),
  firstSeq: z.number().int(),
  lastSeq: z.number().int(),
  /** When that message was written. */
  at: z.string(),
  /** Cosine similarity to the search, from -1 to 1. */
  score: z.number(),
  /** The start of what was asked and answered. */
  excerpt: z.string(),
  /** What the turn published, under its title now. */
  artifacts: z.array(z.object({ id: z.string(), title: z.string() })),
})

export const SearchAgentThreadsResponseSchema = z.object({
  /** The best first. */
  conversations: z.array(
    z.object({
      thread: z.object({
        id: z.string(),
        title: z.string().optional(),
        createdAt: z.string(),
        lastMessageAt: z.string().optional(),
        /** Someone was added to it. */
        shared: z.boolean(),
      }),
      /** Its best turn's score. */
      score: z.number(),
      /** Its best turns, the best first. */
      turns: z.array(AgentThreadSearchTurnSchema),
    })
  ),
  /**
   * Set when there were more turns than one search reads: only those from this instant on were
   * searched. Search again with `until` set to it to go further back.
   */
  searchedFrom: z.string().optional(),
})

/** A refused message request, with the stable code of the reason, such as `invalid_locale`. */
export const AgentRequestErrorResponseSchema = ErrorResponseSchema.extend({
  code: z.string().optional(),
})

export const CancelAgentRunBodySchema = z.object({
  runId: z.string().trim().min(1),
})

export const AgentRunSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** A conversation's turn, or a sub-agent's run in its own thread. */
  kind: z.enum(["conversation", "subagent"]),
  threadId: z.string(),
  triggerMessageId: z.string(),
  /** A sub-agent's: the turn it works under, whose deadline, mode and stop it shares. */
  parentRunId: z.string().optional(),
  requestedBy: AgentAuthorizablePrincipalSchema.optional(),
  status: AgentRunStatusSchema,
  model: LanguageModelRefSchema.optional(),
  /** With tiers, the tier of the model the turn runs on. */
  tier: z.enum(LANGUAGE_MODEL_TIERS).optional(),
  reasoning: ModelReasoningSchema.optional(),
  /** What the turn could change without asking. Absent on turns from before approval modes. */
  approvalMode: AgentApprovalModeSchema.optional(),
  /** Its owner's computer claims it; absent, the cloud runs it. */
  runsOn: z.literal("computer").optional(),
  /**
   * The computer and folder it runs in, in the list of a thread's runs its owner reads: shown to
   * them alone, as the thread's `computer` is. A turn in another place than the one before it no
   * longer has the files that turn worked on.
   */
  computer: z.object({ id: z.string(), folder: z.string() }).optional(),
  modelId: z.string().optional(),
  /**
   * `awaiting_approval`: the turn succeeded and paused on calls waiting for its requester. It stays
   * so: a later turn continues it once they decided on every call, unless a call was set aside or
   * the turn stopped. The thread's approvals say where they stand.
   */
  finishReason: AgentRunFinishReasonSchema.optional(),
  usage: AiUsageSummarySchema.optional(),
  cost: AiCostSummarySchema.optional(),
  diagnostics: z.array(AgentRunDiagnosticSchema).optional(),
  error: AgentRunFailureSchema.optional(),
  attempt: z.number(),
  streamId: z.string(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
})

/** A message waiting in a thread's inbox: the steer or the queued turn it becomes. */
export const AgentInboxItemSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  threadId: z.string(),
  /** The id its message takes once a turn writes it. */
  messageId: z.string(),
  seq: z.number(),
  authorPrincipal: AgentPrincipalSchema,
  mode: z.enum(["steer", "queue"]),
  parts: z.array(AgentMessagePartSchema),
  spec: z
    .object({
      model: LanguageModelRefSchema.optional(),
      reasoning: ModelReasoningSchema.optional(),
      approvalMode: AgentApprovalModeSchema.optional(),
    })
    .optional(),
  /** The time zone and locale its message was sent in, which its time renders in. */
  timeZone: z.string().optional(),
  locale: z.string().optional(),
  /** Sent now: it starts even when the turn it waited for ended without answering. */
  immediate: z.boolean().optional(),
  /** An edit waiting for the turn it stopped: the message it replaces once that turn ends. */
  replacesMessageId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const AgentInboxListResponseSchema = z.object({
  items: z.array(AgentInboxItemSchema),
})

export const AgentThreadInboxParamsSchema = AgentThreadParamsSchema.extend({
  itemId: z.string().min(1),
})

/** What the person who sent a waiting message may change about it. */
export const UpdateAgentInboxItemBodySchema = z
  .object({
    text: z.string().trim().min(1).optional(),
    model: LanguageModelRefSchema.optional(),
    reasoning: ModelReasoningSchema.optional(),
    approvalMode: AgentApprovalModeSchema.optional(),
    /** Steer the running turn with it, or keep it for the next one. */
    delivery: z.enum(["steer", "queue"]).optional(),
    /** Stop the turn it waits behind and start it now. */
    immediate: z.literal(true).optional(),
  })
  .strict()

export const UpdateAgentInboxItemResponseSchema = z.object({
  item: AgentInboxItemSchema,
})

/**
 * What a sent message became: the turn it started, or the inbox item that waits beside the turn
 * that runs. A message that starts a turn carries `run`, as it always has.
 */
export const PostAgentMessageResponseSchema = z.object({
  run: AgentRunSchema.optional(),
  item: AgentInboxItemSchema.optional(),
})

/**
 * `run` when the edit starts its turn now; `item` when it waits, sent now, for the running turn it
 * stopped to end.
 */
export const EditAgentMessageResponseSchema = z.object({
  run: AgentRunSchema.optional(),
  item: AgentInboxItemSchema.optional(),
})

export const CancelAgentRunResponseSchema = z.object({
  run: AgentRunSchema,
})

export const DecideAgentApprovalResponseSchema = z.object({
  approval: AgentApprovalSchema,
  /** The turn that resumed the paused one, when this decision was its last. */
  run: AgentRunSchema.optional(),
  /**
   * The paused turn could not resume; the decision and the call's outcome stand. `retrying`: Sixb
   * resumes it once it can. Otherwise the thread's next message tells the Agent how its calls ended.
   */
  resume: z
    .object({
      status: z.literal("refused"),
      code: z.string(),
      message: z.string(),
      retrying: z.boolean(),
    })
    .optional(),
})

export const RetryAgentRunResponseSchema = z.object({
  run: AgentRunSchema,
})

export const AgentThreadContextQuerySchema = z.object({
  /** The model to measure the conversation against, with `modelId`. Omitted: its latest turn's. */
  provider: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
})

export const AgentThreadContextSchema = z.object({
  /** The model the limits are this one's: the one asked for, else the latest turn's or the default. */
  model: LanguageModelRefSchema,
  windowTokens: z.number().int().positive(),
  /** The window less the output reserve: past it, the conversation is condensed before a call. */
  limitTokens: z.number().int().positive(),
  /** What the next request weighs, as the worker estimates it. Absent before the first answer. */
  usedTokens: z.number().int().nonnegative().optional(),
  /**
   * `usedTokens` by part, in a fixed order: the prompt's parts, the tools, then the history's.
   * They add up to `usedTokens`, which is counted; the split is an estimate by each part's size.
   */
  parts: z
    .array(
      z.object({
        part: z
          .enum([
            "system",
            "instructions",
            "memory",
            "skills",
            "ontology",
            "tools",
            "summary",
            "messages",
            "toolResults",
            "files",
          ])
          .describe(
            "`system`: Sixb's own prompt. `instructions`: the project's SIXB.md. `memory`, `skills`, `ontology`: their index in the prompt and the files the agent read. `tools`: the tool definitions. `summary`: what a condensed conversation keeps of its earlier part. `messages`: the conversation's text. `toolResults`: every other tool result. `files`: attachments and images."
          ),
        tokens: z.number().int().positive(),
      })
    )
    .optional(),
  /** The call the conversation's history ends with, as the provider counted it. */
  lastCall: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative().optional(),
      cacheReadInputTokens: z.number().int().nonnegative().optional(),
      occurredAt: z.string(),
    })
    .optional(),
  lastCompaction: z
    .object({
      reason: AgentContextCheckpointReasonSchema,
      createdAt: z.string(),
      estimatedInputTokensBefore: z.number().int().nonnegative(),
      estimatedInputTokensAfter: z.number().int().nonnegative(),
    })
    .optional(),
})

export const AgentRunListQuerySchema = z.object({
  status: AgentRunStatusSchema.optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
  order: z.enum(["asc", "desc"]).optional(),
})

export const AgentRunListResponseSchema = z.object({
  runs: z.array(AgentRunSchema),
  hasMore: z.boolean(),
  total: z.number(),
})

/** A file a turn and its sub-agent hand each other, by its path in the sub-agent's sandbox. */
export const AgentChildFileSchema = z.object({
  path: z.string(),
  fileRef: FileRefSchema,
})

export const AgentChildRunSchema = z.object({
  id: z.string(),
  /** The turn the run worked under: the one that spawned the sub-agent, or one that went on. */
  parentRunId: z.string(),
  status: AgentRunStatusSchema,
  finishReason: AgentRunFinishReasonSchema.optional(),
  error: AgentRunFailureSchema.optional(),
  modelId: z.string().optional(),
  attempt: z.number(),
  /** Subscribe to it on `/ws/agents` with the run's id while it is at work. */
  streamId: z.string(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  /** What it answered, and the files it wrote under `out/`, by path relative to it. */
  result: z
    .object({
      text: z.string(),
      files: z.array(AgentChildFileSchema).optional(),
      /** Why none of what it wrote under `out/` came back. */
      filesError: z.string().optional(),
    })
    .optional(),
  usage: AiUsageSummarySchema.optional(),
  cost: AiCostSummarySchema.optional(),
})

/** What a paused sub-agent waits for before it goes on. */
export const AgentChildAwaitingSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("approval"),
    /** Its calls still waiting for the turn's requester. */
    approvalIds: z.array(z.string()),
  }),
  /** Its calls were decided: it continues once its turn resumes. */
  z.object({ type: z.literal("resume") }),
  /** It paused on the question it asked: a later turn of the conversation answers it. */
  z.object({
    type: z.literal("answer"),
    question: z.object({ id: z.string(), text: z.string() }),
  }),
])

/**
 * Why a paused sub-agent never continues. On its calls: a new message set them aside, one expired,
 * or its turn was stopped, its requester leaving the conversation among the reasons. On its
 * question: `replaced`, the Agent spawned another sub-agent under its key.
 */
export const AgentChildEndedSchema = z.object({
  reason: z.enum(["superseded", "expired", "stopped", "replaced"]),
})

export const AgentChildSchema = z.object({
  /** Its first run's id: the one `spawn_agent` answered with. */
  id: z.string(),
  /** Its own thread: `GET /api/agent-threads/:threadId/messages` reads what it did. */
  threadId: z.string(),
  projectId: z.string(),
  /** The turn that spawned it. */
  spawnedBy: z.string(),
  key: z.string(),
  task: z.string(),
  model: LanguageModelRefSchema,
  tier: z.enum(LANGUAGE_MODEL_TIERS).optional(),
  reasoning: ModelReasoningSchema.optional(),
  /** What its parent handed it, by path in its sandbox. */
  handedFiles: z.array(AgentChildFileSchema),
  /** Its latest run's. */
  status: AgentRunStatusSchema,
  /**
   * `awaiting_approval` or `awaiting_answer`: it paused on held calls or on its question.
   * `awaiting` says what it waits for, or `ended` why it will not continue.
   */
  finishReason: AgentRunFinishReasonSchema.optional(),
  error: AgentRunFailureSchema.optional(),
  awaiting: AgentChildAwaitingSchema.optional(),
  ended: AgentChildEndedSchema.optional(),
  /** Its run at work, which streams on `/ws/agents`; `null` when none is. */
  activeRunId: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().optional(),
  /** Every run of it, and what those ran. */
  usage: AiUsageSummarySchema.optional(),
  cost: AiCostSummarySchema.optional(),
  /** Oldest first: the run spawned, then each that continued it. */
  runs: z.array(AgentChildRunSchema),
})

export const AgentChildListQuerySchema = z.object({
  /** Only those this turn of the conversation spawned. */
  runId: z.string().min(1).optional(),
})

export const AgentChildListResponseSchema = z.object({
  children: z.array(AgentChildSchema),
})
