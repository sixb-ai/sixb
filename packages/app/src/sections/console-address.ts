import { useEffect } from "react"
import { useLocation } from "react-router-dom"
import { sectionCatalog } from "./catalog"
import { useSectionsEnabled } from "./sections"

/*
 * Where the Console is, read from the address alone: who may open a page is that page's own
 * question, and it answers it inside the Console's frame.
 */

const CONSOLE_PATH = "/console"
const consolePages = sectionCatalog.find((section) => section.id === "console")?.pages ?? []

const CAME_FROM_KEY = "sixb.app.console-came-from.v1"
// Pages the Console opens, or that open from the same menu: not where someone was working.
const NOT_A_WAY_BACK = ["/objects", "/settings"]

export function isConsolePath(pathname: string): boolean {
  return isAtOrBelow(pathname, CONSOLE_PATH)
}

/** The Console page a detail page belongs to: `/console/syncs` for `/console/syncs/orders`. */
export function consolePageOf(pathname: string): string | undefined {
  return consolePages.find((page) => isAtOrBelow(pathname, page.path))?.path
}

/**
 * Whether the Console is open, which takes the window in place of the project's layout. Elsewhere
 * it remembers the page, for the Console's way back. Rendered by the generated app.
 */
export function useAtConsole(): boolean {
  const enabled = useSectionsEnabled()
  const { pathname, search, hash } = useLocation()
  const atConsole = enabled && isConsolePath(pathname)

  useEffect(() => {
    if (!enabled || atConsole) return
    if (NOT_A_WAY_BACK.some((path) => isAtOrBelow(pathname, path))) return
    try {
      window.sessionStorage.setItem(CAME_FROM_KEY, `${pathname}${search}${hash}`)
    } catch {
      // Storage blocked: the way back leads home.
    }
  }, [enabled, atConsole, pathname, search, hash])

  return atConsole
}

/** The page this tab opened the Console from, or home. */
export function consoleCameFrom(): string {
  try {
    return window.sessionStorage.getItem(CAME_FROM_KEY) ?? "/"
  } catch {
    return "/"
  }
}

function isAtOrBelow(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`)
}
