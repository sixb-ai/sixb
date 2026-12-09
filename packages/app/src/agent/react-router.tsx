import { Button } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { ArrowLeft } from "lucide-react"
import { useCallback, useMemo } from "react"
import { useNavigate, useParams, useSearchParams } from "react-router-dom"
import { useArtifactTitle } from "../artifacts/artifact-page"
import {
  type ArtifactTarget,
  artifactTargetFromSearch,
  withArtifactTarget,
} from "../artifacts/target"
import { usePageTitle } from "../shell/page-title"
import { AgentChat, type AgentChatProps } from "./agent-chat"
import { useRegisteredAgentContext } from "./agent-context-provider"
import { AgentThreads } from "./components/agent-threads"
import { threadQueryOptions } from "./hooks/thread-queries"
import { useAgentMessages } from "./i18n"
import { agentThreadTitle, THREADS_PATH, threadPath } from "./thread-navigation"

export type { AgentFileRef } from "./types"

export interface AgentChatPageProps
  extends Omit<
    AgentChatProps,
    "threadId" | "onNavigateHome" | "onNavigateThread" | "artifactTarget" | "onArtifactTargetChange"
  > {
  readonly routeBase?: string
}

/**
 * One conversation on a page of its own, at `${routeBase}/:threadId`. A new conversation starts at
 * the app's home, and the page of every conversation is `routeBase` itself.
 */
export function AgentChatPage({
  routeBase = THREADS_PATH,
  className,
  ambientContext,
  conversationHeaderActions,
  ...props
}: AgentChatPageProps) {
  const agentMessages = useAgentMessages()
  const messages = agentMessages.surface
  const navigate = useNavigate()
  const registeredContext = useRegisteredAgentContext()
  const { threadId: routeThreadId } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const normalizedRouteBase = normalizeRouteBase(routeBase)
  // The open artifact lives in `?artifact=&v=&part=`, so a reload or a shared link lands on it.
  const searchKey = searchParams.toString()
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the parameters.
  const artifactTarget = useMemo(() => artifactTargetFromSearch(searchParams), [searchKey])
  const onArtifactTargetChange = useCallback(
    (target: ArtifactTarget | null, options?: { readonly replace?: boolean }) => {
      setSearchParams((current) => withArtifactTarget(current, target), {
        replace: options?.replace ?? target === null,
      })
    },
    [setSearchParams]
  )

  // The tab names the artifact open over the conversation, and the conversation otherwise.
  const thread = useQuery({
    ...threadQueryOptions(routeThreadId ?? "").thread,
    enabled: routeThreadId !== undefined,
  }).data
  const artifactTitle = useArtifactTitle(artifactTarget?.artifactId ?? null)
  usePageTitle(artifactTitle ?? (thread ? agentThreadTitle(thread, agentMessages.threads) : null))

  const onNavigateHome = useCallback(() => {
    navigate("/")
  }, [navigate])

  const onNavigateThread = useCallback(
    (threadId: string) => {
      navigate(threadPathUnder(normalizedRouteBase, threadId))
    },
    [navigate, normalizedRouteBase]
  )

  const onOpenThreads = useCallback(() => {
    navigate(normalizedRouteBase)
  }, [navigate, normalizedRouteBase])

  return (
    // Below a bar above the app, such as a branch's, which it would otherwise cover, and which
    // takes the safe area under an installed app's status bar when it shows.
    <section className="fixed inset-x-0 top-[var(--app-top-inset,0px)] z-50 flex h-[calc(var(--viewport-height)-var(--app-top-inset,0px))] min-h-0 overflow-hidden bg-background pt-[max(0px,calc(env(safe-area-inset-top,0px)-var(--app-top-inset,0px)))] text-foreground">
      <AgentChat
        {...props}
        ambientContext={ambientContext ?? registeredContext}
        threadId={routeThreadId ?? null}
        onNavigateHome={onNavigateHome}
        onNavigateThread={onNavigateThread}
        onOpenThreads={onOpenThreads}
        artifactTarget={artifactTarget}
        onArtifactTargetChange={onArtifactTargetChange}
        conversationHeaderActions={
          <>
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              aria-label={messages.backToApp}
              title={messages.backToApp}
              onClick={() => navigate("/")}
            >
              <ArrowLeft />
            </Button>
            {conversationHeaderActions}
          </>
        }
        className={cn("min-h-0 flex-1", className)}
      />
    </section>
  )
}

function normalizeRouteBase(routeBase: string): string {
  const trimmed = routeBase.trim()
  if (!trimmed || trimmed === "/") return "/"
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`
  return withLeadingSlash.replace(/\/+$/, "") || "/"
}

/**
 * Every conversation, on a page of its own beside the chat: search them, open one, or start
 * another.
 */
export function AgentThreadsPage() {
  const agentMessages = useAgentMessages()
  const messages = agentMessages.surface
  const navigate = useNavigate()
  usePageTitle(agentMessages.threads.title)

  return (
    <section className="fixed inset-x-0 top-[var(--app-top-inset,0px)] z-50 flex h-[calc(var(--viewport-height)-var(--app-top-inset,0px))] min-h-0 flex-col overflow-hidden bg-background pt-[max(0px,calc(env(safe-area-inset-top,0px)-var(--app-top-inset,0px)))] text-foreground">
      <AgentThreads
        className="min-h-0 flex-1"
        onSelectThread={(threadId) => navigate(threadPath(threadId))}
        onNewThread={() => navigate("/")}
        headerActions={
          <Button
            type="button"
            variant="ghost"
            size="icon-lg"
            aria-label={messages.backToApp}
            title={messages.backToApp}
            onClick={() => navigate("/")}
            className="-ml-2"
          >
            <ArrowLeft />
          </Button>
        }
      />
    </section>
  )
}

function threadPathUnder(routeBase: string, threadId: string): string {
  const encoded = encodeURIComponent(threadId)
  return routeBase === "/" ? `/${encoded}` : `${routeBase}/${encoded}`
}
