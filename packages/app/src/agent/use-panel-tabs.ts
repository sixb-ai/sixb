import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { ArtifactTarget } from "../artifacts/target"
import {
  hideTabs,
  keptTabs,
  type PanelTabs,
  type PanelTarget,
  restoreTabs,
  sameTarget,
  showTab,
  tabOf,
} from "./artifact-tabs-state"
import { type ThreadStateStore, useThreadStateStore } from "./thread-state"

export interface PanelTabsInput {
  /** The conversation: each has its own tabs, and comes back to them. */
  readonly scopeKey: string
  /** The artifact the page's address asks for. */
  readonly routeTarget: ArtifactTarget | null
  readonly onRouteTargetChange?:
    | ((target: ArtifactTarget | null, options?: { readonly replace?: boolean }) => void)
    | undefined
  /** Whether the panel may show itself as the reader left it; a dialog would block the page. */
  readonly restoresShown: boolean
}

/**
 * The panel's tabs, and the one place they meet the page's address and what the browser keeps. The
 * artifact on show is in the address, both ways: a change to either changes the other.
 */
export function usePanelTabs({
  scopeKey,
  routeTarget,
  onRouteTargetChange,
  restoresShown,
}: PanelTabsInput): {
  readonly state: PanelTabs
  /** What is on show, or null while the panel is hidden or empty. */
  readonly target: PanelTarget | null
  /** The tabs now, for callbacks: several may run before the panel renders again. */
  readonly current: () => PanelTabs
  /** Changes the tabs, the page's address left as it is. */
  readonly update: (next: PanelTabs) => void
  /** Changes the tabs, and the page's address to the artifact they show. */
  readonly go: (next: PanelTabs) => void
} {
  const store = useThreadStateStore()
  const storeRef = useRef(store)
  storeRef.current = store
  const [state, setState] = useState(() => opened(store, scopeKey, routeTarget, restoresShown))
  const latest = useRef(state)
  const scopeRef = useRef(scopeKey)
  const hadRouteRef = useRef(routeTarget !== null)
  const routeRef = useRef({ routeTarget, onRouteTargetChange })
  routeRef.current = { routeTarget, onRouteTargetChange }

  // The page's address says what is on show before the tabs have heard of it.
  const view = useMemo(
    () => (routeTarget ? showTab(state, routeTarget) : state),
    [state, routeTarget]
  )
  const target = tabOf(view, view.shown) ?? null

  const current = useCallback(() => latest.current, [])

  const update = useCallback((next: PanelTabs) => {
    latest.current = next
    setState(next)
    storeRef.current.writePanel(scopeRef.current, keptTabs(next))
  }, [])

  const go = useCallback(
    (next: PanelTabs) => {
      update(next)
      const { routeTarget: address, onRouteTargetChange: changeAddress } = routeRef.current
      const shown = tabOf(next, next.shown)
      if (shown?.type === "artifact") {
        if (!address || !sameTarget(address, shown)) changeAddress?.(shown)
      } else if (address) changeAddress?.(null)
    },
    [update]
  )

  useLayoutEffect(() => {
    const scopeChanged = scopeRef.current !== scopeKey
    const hadRoute = hadRouteRef.current
    scopeRef.current = scopeKey
    hadRouteRef.current = routeTarget !== null

    if (scopeChanged) {
      const next = opened(storeRef.current, scopeKey, routeTarget, restoresShown)
      update(next)
      const shown = tabOf(next, next.shown)
      if (!routeTarget && shown?.type === "artifact") {
        routeRef.current.onRouteTargetChange?.(shown, { replace: true })
      }
    } else if (routeTarget) {
      update(showTab(latest.current, routeTarget))
    } else if (hadRoute && tabOf(latest.current, latest.current.shown)?.type === "artifact") {
      // The page went back to before the artifact: its tab stays, out of the way.
      update(hideTabs(latest.current))
    }
  }, [scopeKey, routeTarget, restoresShown, update])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a restored artifact goes in the address once, on mount.
  useEffect(() => {
    if (!routeTarget && target?.type === "artifact") {
      routeRef.current.onRouteTargetChange?.(target, { replace: true })
    }
  }, [])

  return { state: view, target, current, update, go }
}

/** A conversation's tabs as its reader left them, on what the page's address asks for, if anything. */
function opened(
  store: ThreadStateStore,
  scopeKey: string,
  routeTarget: ArtifactTarget | null,
  restoresShown: boolean
): PanelTabs {
  const tabs = restoreTabs(store.readPanel(scopeKey), restoresShown)
  return routeTarget ? showTab(tabs, routeTarget) : tabs
}
