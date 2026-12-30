import { getArtifactOptions, getProjectInfoOptions } from "@sixb/client/hooks"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate, useParams, useSearchParams } from "react-router-dom"
import { useCurrentUser } from "../session"
import { useSharedGuest } from "../shared-session"
import { usePageTitle } from "../shell/page-title"
import {
  type ArtifactTarget,
  artifactTargetFromSearch,
  artifactTargetHref,
  withArtifactTarget,
} from "./target"
import { type AgentDraft, AgentDraftContext, keepAgentDraft } from "./view-context"
import { Viewer } from "./viewer"

/**
 * An artifact on its own page, at `/artifacts/:artifactId` with `?v=`, `?part=` and `?open=`: the
 * whole window, over whatever shell the app draws, so a shared link opens just the artifact. It
 * belongs to no section: whoever may read the artifact can open it, and a link to it works
 * anywhere.
 */
export function ArtifactPage() {
  const { artifactId } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const queries = useQueryClient()
  const user = useCurrentUser()
  const guest = useSharedGuest()
  usePageTitle(useArtifactTitle(artifactId ?? null))
  if (!artifactId) return null

  // The artifact is the path; the version and part are parameters.
  const params = new URLSearchParams(searchParams)
  params.set("artifact", artifactId)
  const target: ArtifactTarget = artifactTargetFromSearch(params) ?? {
    type: "artifact",
    artifactId,
  }

  // Asked of the Agent from here, words wait for the conversation at home, in its input, for
  // this person in this project.
  const draftForAgent = (draft: AgentDraft) => {
    void queries
      .fetchQuery({ ...getProjectInfoOptions(), staleTime: Number.POSITIVE_INFINITY })
      .then((project) => {
        keepAgentDraft({ userId: user?.id ?? null, projectId: project.id, artifactId, ...draft })
        navigate("/")
      })
      .catch(() => navigate("/"))
  }

  return (
    // Below a bar above the app, such as a branch's, which it would otherwise cover, and which
    // takes the safe area under an installed app's status bar when it shows. It ends above the
    // keyboard, so a document being edited scrolls to its last line.
    <div className="fixed inset-x-0 top-[var(--app-top-inset,0px)] bottom-[var(--keyboard-inset,0px)] z-50 flex flex-col bg-background pt-[max(0px,calc(env(safe-area-inset-top,0px)-var(--app-top-inset,0px)))] text-foreground">
      {/* A shared link's guest has no Agent to ask. */}
      <AgentDraftContext.Provider value={guest ? null : draftForAgent}>
        <Viewer
          target={target}
          chrome={
            // A guest whose link opens this page, cold, has nowhere else in the app to go back to.
            guest?.destinationPath === `/artifacts/${artifactId}` && !canGoBack()
              ? {}
              : {
                  // Back to where the link was followed from, or into the app for a link opened
                  // cold: for a guest, the page their link opens.
                  onBack: () =>
                    canGoBack() ? navigate(-1) : navigate(guest ? guest.destinationPath : "/"),
                }
          }
          // A version or part of this artifact replaces the address; it is the same page.
          onTargetChange={(next) => {
            if (next.type !== "artifact") return
            const nextParams = withArtifactTarget(searchParams, next)
            nextParams.delete("artifact")
            setSearchParams(nextParams, { replace: true })
          }}
          // Another artifact is another page, so back returns to this one.
          onOpenReference={(next) => navigate(artifactTargetHref(next))}
        />
      </AgentDraftContext.Provider>
    </div>
  )
}

/** React Router numbers the entries it pushed; the first one has nowhere in the app to go back to. */
function canGoBack(): boolean {
  const state: unknown = window.history.state
  return (
    typeof state === "object" &&
    state !== null &&
    "idx" in state &&
    typeof state.idx === "number" &&
    state.idx > 0
  )
}

/** An artifact's title, from the same read its viewer makes; undefined until it arrives. */
export function useArtifactTitle(artifactId: string | null): string | undefined {
  return useQuery({
    ...getArtifactOptions({ path: { artifactId: artifactId ?? "" } }),
    enabled: artifactId !== null,
    retry: false,
    select: (detail) => detail.artifact.title,
  }).data
}
