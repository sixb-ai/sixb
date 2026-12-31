import { getAgentOptions } from "@sixb/client/hooks"
import { useQuery } from "@tanstack/react-query"
import { MessageSquareText } from "lucide-react"
import { useLocation, useNavigate } from "react-router-dom"
import { AgentSurface } from "../agent/agent-surface"
import { setAgentSurfaceMode } from "../agent/agent-surface-state"
import { threadPath, THREADS_PATH } from "../agent/thread-navigation"
import { useAppMessages } from "../locale"
import { useSectionsEnabled } from "../sections/sections"

const PERSISTENCE_KEY = "sixb.app.agent-dock.v1"

/**
 * The project's agent beside every page, collapsed until opened. It stays out of Home and the
 * agent's own pages, which are conversations already, out of the Console, out of shared links, and
 * out of a project with no agent.
 */
export function AgentDock() {
  const messages = useAppMessages().agent
  const navigate = useNavigate()
  if (!useAgentDocked()) return null

  return (
    <AgentSurface
      title={messages.title}
      launcherLabel={messages.open}
      defaultMode="collapsed"
      onExpandThread={(threadId) => navigate(threadPath(threadId))}
      onOpenThreads={() => navigate(THREADS_PATH)}
      persistenceKey={PERSISTENCE_KEY}
    />
  )
}

/** Opens the `AgentDock` from a phone's top bar. Absent wherever the dock is. */
export function AgentDockButton() {
  const label = useAppMessages().agent.open
  if (!useAgentDocked()) return null

  return (
    <button
      type="button"
      onClick={() => setAgentSurfaceMode("dock", PERSISTENCE_KEY)}
      aria-label={label}
      className="phone-bar-action"
    >
      <MessageSquareText className="size-5" strokeWidth={1.9} aria-hidden="true" />
    </button>
  )
}

/** Whether the page has the project's agent docked beside it. */
function useAgentDocked(): boolean {
  const { pathname } = useLocation()
  const enabled = useSectionsEnabled()
  const agent = useQuery({ ...getAgentOptions(), enabled, retry: false, staleTime: 5 * 60_000 })
  const conversationPage =
    pathname === "/" || pathname === THREADS_PATH || pathname.startsWith(`${THREADS_PATH}/`)
  return enabled && Boolean(agent.data) && !conversationPage
}
