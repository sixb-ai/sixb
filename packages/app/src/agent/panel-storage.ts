import { type FilePlace, fileSourceAt } from "../artifacts/file-source"
import type { ArtifactTarget, ViewerTarget } from "../artifacts/target"
import type { KeptTabs } from "./artifact-tabs-state"

/** Each conversation's panel, by its thread, the one left longest ago first. */
type StoredPanels = readonly (readonly [threadId: string, panel: StoredPanel])[]

interface StoredPanel {
  readonly tabs: readonly StoredTab[]
  readonly shown: string | null
}

/** A tab as data. A file is kept by its place, and read again with the session's own access. */
type StoredTab =
  | ArtifactTarget
  | {
      readonly type: "file"
      readonly place: FilePlace
      /** What the tab calls it, which is not always the name it was stored under. */
      readonly name: string
    }

/** Of this browser tab alone, so two windows on one conversation each keep their own. */
const STORAGE_KEY = "sixb.agent.panels"

/** The panels this browser tab had before it was reloaded. */
export function readStoredPanels(): readonly (readonly [string, KeptTabs])[] {
  try {
    const stored: unknown = JSON.parse(globalThis.sessionStorage?.getItem(STORAGE_KEY) ?? "[]")
    return (stored as StoredPanels).map(([threadId, { tabs, shown }]) => [
      threadId,
      { tabs: tabs.map(restoredTab), shown },
    ])
  } catch {
    // Nothing kept, or nothing this version of the app can read: the panels start empty.
    return []
  }
}

export function writeStoredPanels(panels: Iterable<readonly [string, KeptTabs]>): void {
  const stored: StoredPanels = [...panels].map(([threadId, { tabs, shown }]) => [
    threadId,
    { tabs: tabs.flatMap(storedTab), shown },
  ])
  try {
    globalThis.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify(stored))
  } catch {
    // Storage can be full or blocked; the panels then last until the page is reloaded.
  }
}

/** Forgets what was open, for the next person who signs in on this browser tab. */
export function forgetStoredPanels(): void {
  try {
    globalThis.sessionStorage?.removeItem(STORAGE_KEY)
  } catch {
    // Blocked storage kept nothing.
  }
}

function storedTab(tab: ViewerTarget): readonly StoredTab[] {
  if (tab.type === "artifact") return [tab]
  const { place, name } = tab.source
  return place ? [{ type: "file", place, name }] : []
}

function restoredTab(tab: StoredTab): ViewerTarget {
  if (tab.type === "artifact") return tab
  return { type: "file", source: { ...fileSourceAt(tab.place), name: tab.name } }
}
