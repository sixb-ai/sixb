/**
 * The agent conversation without its screens, for a chat drawn by something other than the DOM,
 * such as a React Native app.
 *
 * These are the pieces `useAgentConversation` composes for the built-in chat: the thread's reads,
 * the run followed live, the message the reader just sent, and the reduction of all of them into
 * the conversation's messages and its newest turn. A native chat composes them the same way, so it
 * shows what the web shows.
 *
 * Everything here needs React and `@sixb/client`, and nothing else: no DOM, no `window` or
 * `document`, and no component. `tests/agent-entry.test.ts` holds this entry to it.
 */

export {
  type AgentApproval,
  type AgentApprovalDecided,
  type AgentApprovalDecision,
  AgentApprovalDecisionError,
  type AgentApprovalDecisionFailure,
  type AgentApprovalMode,
  isAwaitingApproval,
} from "./agent/approvals"
export {
  type AgentConversationAuthor,
  type AgentConversationDiagnostic,
  type AgentConversationFile,
  type AgentConversationMessage,
  type AgentConversationPart,
  type AgentConversationToolPart,
  type AgentConversationTurn,
  type AgentFileSource,
  type ConversationMessagesInput,
  type ConversationTurnInput,
  conversationMessages,
  conversationTurn,
  type PendingUserMessage,
} from "./agent/conversation"
export { threadQueryOptions } from "./agent/hooks/thread-queries"
export {
  type UseThreadStreamOptions,
  type UseThreadStreamResult,
  useThreadStream,
} from "./agent/hooks/use-thread-stream"
export type { LiveRunState } from "./agent/live-run"
export {
  type PendingSend,
  type PendingSendStore,
  pendingSendStoreFor,
  usePendingSends,
} from "./agent/pending-sends"
export {
  type ActiveTurnPresentation,
  type ActiveTurnSources,
  offersContinue,
  presentActiveTurn,
  selectActiveRunId,
  shouldShowExtendedWaitingStatus,
} from "./agent/run-presentation"
export type { AgentToolViewProps } from "./agent/tool-views/define"
export type {
  AgentContextEntryInput,
  AgentFileRef,
  AgentInboxItem,
  AgentMessage,
  AgentMessageDelivery,
  AgentRun,
  AgentRunStatus,
  AgentThread,
} from "./agent/types"
