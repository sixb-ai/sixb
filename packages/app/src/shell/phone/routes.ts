import { consolePageOf, isConsolePath } from "../../sections/console-address"

/*
 * Where a screen sits in a phone's navigation, read from its address alone: `/quotes` is a
 * top-level screen, `/quotes/q-1` a record pushed on it, and its first segment is its section.
 * The Console is a frame of its own, so its pages are top-level screens too.
 */

/** The page's scroll container, which the shell marks with `data-app-scroll`. */
export function appScroller(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-app-scroll]")
}

export function normalizePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname
}

/** A top-level screen, such as Home or a list: it shows its title, never a back button. */
export function isRootPath(pathname: string): boolean {
  const path = normalizePath(pathname)
  const depth = path.split("/").filter(Boolean).length
  return depth <= (isConsolePath(path) ? 2 : 1)
}

/** The section a screen belongs to: its first segment, or "" for Home. */
export function sectionOf(pathname: string): string {
  return normalizePath(pathname).split("/")[1] ?? ""
}

/**
 * The screen above this one: the address without its last segment, or the Console page a detail
 * page belongs to, as `/console/workflows` for a run at `/console/workflows/runs/run-1`.
 */
export function parentPath(pathname: string): string {
  const path = normalizePath(pathname)
  const consolePage = consolePageOf(path)
  if (consolePage && consolePage !== path) return consolePage
  return path.replace(/\/[^/]+$/, "") || "/"
}

/** This history entry's place in the app's history, as the router counts it. */
export function historyIndex(state: unknown = window.history.state): number {
  const index = (state as { idx?: unknown } | null)?.idx
  return typeof index === "number" ? index : 0
}
