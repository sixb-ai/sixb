import {
  type CSSProperties,
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from "react"
import { type ArtifactKindName, ArtifactKindTile } from "../kind-icon"
import { useArtifactMessages } from "../messages"

/** How long an artifact may take to open before anything says it is loading. */
const SHOWS_AFTER_MS = 300

interface Loading {
  /** What is being opened; not known until the artifact is read. */
  readonly kind: ArtifactKindName | undefined
  readonly clock: LoadingClock
}

/** When the loading on show began, and how many steps of it are on show. */
interface LoadingClock {
  since: number
  steps: number
}

const LoadingContext = createContext<Loading | null>(null)

/**
 * Makes the steps an artifact opens in, such as reading it, its file and its page, one loading:
 * each step draws its own `ViewerLoading`, and the next goes on where the last one was.
 */
export function ViewerLoadingProvider({
  kind,
  children,
}: {
  readonly kind: ArtifactKindName | undefined
  readonly children: ReactNode
}) {
  const [clock] = useState<LoadingClock>(() => ({ since: 0, steps: 0 }))
  const loading = useMemo(() => ({ kind, clock }), [kind, clock])
  return <LoadingContext.Provider value={loading}>{children}</LoadingContext.Provider>
}

/**
 * In place of an artifact while it loads: its kind's tile in the middle, breathing. One that opens
 * at once shows nothing first.
 */
export function ViewerLoading() {
  const messages = useArtifactMessages().viewer
  const loading = useContext(LoadingContext)
  const clock = loading?.clock
  const [mounted] = useState(() => performance.now())
  // The step before is still on show as this one is first drawn.
  const [since] = useState(() => (clock && clock.steps > 0 ? clock.since : mounted))
  useLayoutEffect(() => {
    if (!clock) return
    clock.since = since
    clock.steps += 1
    return () => {
      clock.steps -= 1
    }
  }, [clock, since])

  // Behind by what the steps before took, so the animations are where they left them.
  const style = { "--sixb-loading-delay": `${since + SHOWS_AFTER_MS - mounted}ms` } as CSSProperties
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={messages.loading}
      style={style}
      className="flex size-full min-h-0 flex-1 items-center justify-center"
    >
      <span className="sixb-viewer-loading">
        <ArtifactKindTile kind={loading?.kind} className="size-12 rounded-xl [&_svg]:size-5" />
      </span>
    </div>
  )
}
