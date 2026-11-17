/**
 * Everything `@sixb/app` offers code in a project's `app/` directory.
 *
 * One module for both places that code runs: the browser bundle, and Bun when the build imports
 * `app/layout.tsx` to read its exports. Nothing here may need Node or Bun, and nothing may touch
 * `window` or `document` at module scope. The CLI's tooling lives in `@sixb/app/server`.
 *
 * Components and data stay where they live: `@sixb/ui` for the design system and `@sixb/client`
 * for the API. This entry never re-exports them, so each name has one import path.
 */

export { agentContext } from "@sixb/core/agents/context"
export type { ModelReasoningLevel } from "@sixb/core/models"
export {
  AgentContextProvider,
  useAgentContext,
  useRegisteredAgentContext,
} from "./agent/agent-context-provider"
export { AgentPanel, type AgentPanelProps } from "./agent/agent-panel"
export { AgentSurface, type AgentSurfaceMode, type AgentSurfaceProps } from "./agent/agent-surface"
export { setAgentSurfaceMode } from "./agent/agent-surface-state"
export {
  type AgentApproval,
  type AgentApprovalDecided,
  type AgentApprovalDecision,
  AgentApprovalDecisionError,
  type AgentApprovalDecisionFailure,
  type AgentApprovalMode,
} from "./agent/approvals"
export { ArtifactPanelRoot, type ArtifactPanelRootProps } from "./agent/artifact-panel"
export {
  AgentMessageBody,
  type AgentMessageBodyProps,
  AgentToolPart,
  type AgentToolPartProps,
} from "./agent/components/agent-message-body"
export { AgentThreads, type AgentThreadsProps } from "./agent/components/agent-threads"
export { Composer, type ComposerProps } from "./agent/components/composer"
export type { ComposerCommand } from "./agent/components/composer-commands"
export { ComposerSettings, type ComposerSettingsProps } from "./agent/components/composer-settings"
export { ContextChips, type ContextChipsProps } from "./agent/components/context-chips"
export type { ContextMeterProps } from "./agent/components/context-meter"
export {
  ContextPicker,
  type ContextPickerProps,
  type ContextPickerResult,
} from "./agent/components/context-picker"
export { PendingMessages, type PendingMessagesProps } from "./agent/components/pending-messages"
export { ProviderLogo, type ProviderLogoProps } from "./agent/components/provider-logo"
export {
  ReasoningEffortSlider,
  type ReasoningEffortSliderProps,
} from "./agent/components/reasoning-effort-slider"
export { SandboxRecovery, type SandboxRecoveryProps } from "./agent/components/sandbox-recovery"
export { ThreadArtifactsMenu } from "./agent/components/thread-artifacts-menu"
export { ThreadsButton, type ThreadsButtonProps } from "./agent/components/threads-button"
export { Transcript, type TranscriptProps } from "./agent/components/transcript"
export type {
  AgentConversationAuthor,
  AgentConversationDiagnostic,
  AgentConversationFile,
  AgentConversationMessage,
  AgentConversationPart,
  AgentConversationToolPart,
  AgentConversationTurn,
  AgentFileSource,
} from "./agent/conversation"
export { usePrefetchAgentThread } from "./agent/hooks/thread-queries"
export {
  type AgentConversation,
  type AgentConversationMessagesError,
  type AgentConversationSendError,
  type AgentMessageEditDraft,
  type ConversationComposerProps,
  type UseAgentConversationInput,
  useAgentConversation,
} from "./agent/hooks/use-agent-conversation"
export type { AskedQuestion } from "./agent/questions/interpret"
export { QuestionComposer, type QuestionComposerProps } from "./agent/questions/question-composer"
export { AgentChatPage, type AgentChatPageProps } from "./agent/react-router"
export {
  type AgentToolView,
  type AgentToolViewPlacement,
  type AgentToolViewProps,
  defineAgentToolView,
} from "./agent/tool-views/define"
export type {
  AgentContextEntryInput,
  AgentFileRef,
  AgentInboxItem,
  AgentMessage,
  AgentMessageDelivery,
  AgentRun,
  AgentThread,
  AgentThreadContext,
  AgentThreadLastRun,
  AgentThreadRead,
  AgentThreadSandboxParams,
  LanguageModel,
} from "./agent/types"
export { ArtifactPreview, type ArtifactPreviewProps } from "./artifacts/artifact-preview"
export { ArtifactViewer, type ArtifactViewerProps } from "./artifacts/artifact-viewer"
export type { ArtifactTarget } from "./artifacts/target"
export type { AuthExperienceActions, AuthExperienceProps, AuthExperienceState } from "./auth"
export type { AppMetadata } from "./metadata"
export { SyncButton, type SyncButtonProps } from "./pages/console/data/sync-button"
export { publicEnv } from "./public-env"
export type { AppSectionId } from "./sections/catalog"
export { type AppSection, useCurrentSection, useSections } from "./sections/sections"
export { type CurrentUser, useCurrentUser, useSignOut } from "./session"
export { type SharedGuest, useSharedGuest } from "./shared-session"
export type { SharedUnavailableProps } from "./shared-unavailable"
export { AgentDock } from "./shell/agent-dock"
export {
  AppShell,
  type AppShellProps,
  AppShellProvider,
  type AppShellProviderProps,
} from "./shell/app-shell"
export { Brand, type BrandProps } from "./shell/brand"
export { type DesktopDownload, useDesktopDownload } from "./shell/desktop-download"
export {
  type NavEntry,
  type NavGroup,
  type NavItem,
  NavItems,
  type NavItemsProps,
} from "./shell/nav-items"
export { usePageTitle } from "./shell/page-title"
export { useBack } from "./shell/phone/back"
export {
  PhoneMoreGroup,
  PhoneMoreRow,
  PhoneMoreSheet,
  type PhoneMoreSheetProps,
} from "./shell/phone/more-sheet"
export { PhoneTabBar, type PhoneTabBarProps } from "./shell/phone/tab-bar"
export { PhoneBarActions, PhoneTopBar, type PhoneTopBarProps } from "./shell/phone/top-bar"
export { SearchCommand, type SearchCommandProps } from "./shell/search-command"
export { SectionNav, type SectionNavProps } from "./shell/section-nav"
export { UserMenu, type UserMenuItemProps, type UserMenuProps } from "./shell/user-menu"
