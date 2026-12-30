import { type ViewerTarget, viewerTargetKey } from "../artifacts/target"

/**
 * A tab a part of the conversation fills itself, such as a sub-agent's thread: the panel draws the
 * tab, and the part renders into its element in the panel's `slotHosts`.
 */
export interface SlotTarget {
  readonly type: "slot"
  readonly id: string
  readonly title: string
  /** A step back within the slot, such as from one sub-agent to all of them. */
  readonly back?: { readonly label: string; readonly onBack: () => void }
}

export type PanelTarget = ViewerTarget | SlotTarget

/** Identity for "is this target the open one": one tab per artifact, file or slot. */
export function panelTargetKey(target: PanelTarget): string {
  return target.type === "slot" ? `slot:${target.id}` : viewerTargetKey(target)
}

/** What the panel holds for one conversation. */
export interface PanelTabs {
  /** What is open, in the order the row shows it. */
  readonly tabs: readonly PanelTarget[]
  /** The tab the panel shows, by its key; null while the panel is hidden or empty. */
  readonly shown: string | null
  /** The tabs the reader was on, the last one first, so the one shown leads it. */
  readonly recent: readonly string[]
  /** The tabs the Agent wrote while the reader was elsewhere, until they are read. */
  readonly unread: ReadonlySet<string>
}

export const NO_TABS: PanelTabs = {
  tabs: [],
  shown: null,
  recent: [],
  unread: new Set(),
}

/** The tabs as data to keep, for the reader's return. A slot does not come back with them. */
export interface KeptTabs {
  readonly tabs: readonly ViewerTarget[]
  /** The tab on show, by its key; null while the panel was hidden. */
  readonly shown: string | null
}

export function keptTabs({ tabs, shown }: PanelTabs): KeptTabs {
  const kept = tabs.filter((tab) => tab.type !== "slot")
  return { tabs: kept, shown: kept.some((tab) => panelTargetKey(tab) === shown) ? shown : null }
}

/** Tabs as they were kept, on the one they showed when the panel `showsItself`, else hidden. */
export function restoreTabs(kept: KeptTabs | null, showsItself: boolean): PanelTabs {
  if (!kept) return NO_TABS
  const shown = showsItself ? kept.shown : null
  // Hidden, none is drawn until it is shown: it would fit itself to a panel without a width.
  return { ...NO_TABS, tabs: kept.tabs, shown, recent: shown ? [shown] : [] }
}

/** The tabs besides the one shown whose content stays drawn, so coming back finds it as it was. */
const KEPT_DRAWN = 4

/**
 * Shows a target: in its own tab when it has one, at the version and part now asked for, else in a
 * new tab beside the one the reader was on.
 */
export function showTab(state: PanelTabs, target: PanelTarget): PanelTabs {
  const key = panelTargetKey(target)
  const held = tabOf(state, key)
  if (held && sameTarget(held, target) && state.shown === key) return state

  const reading = state.tabs.findIndex((tab) => panelTargetKey(tab) === state.recent[0])
  const at = reading < 0 ? state.tabs.length : reading + 1
  const tabs = replaceTab(state.tabs, target) ?? [
    ...state.tabs.slice(0, at),
    target,
    ...state.tabs.slice(at),
  ]
  return {
    tabs,
    shown: key,
    recent: [key, ...state.recent.filter((each) => each !== key)],
    unread: without(state.unread, key),
  }
}

/** Gives a tab another target of the same thing, such as another version, wherever the reader is. */
export function retargetTab(state: PanelTabs, target: PanelTarget): PanelTabs {
  const tabs = replaceTab(state.tabs, target)
  return !tabs || tabs === state.tabs ? state : { ...state, tabs }
}

/**
 * Marks what the Agent wrote as unread, in a tab at the row's end when it has none yet. A panel the
 * reader hid gets no tab they did not open.
 */
export function announceTab(state: PanelTabs, target: PanelTarget, add: boolean): PanelTabs {
  const key = panelTargetKey(target)
  if (state.shown === key) return state
  const held = tabOf(state, key) !== undefined
  if (!held && (!add || state.shown === null)) return state
  return {
    ...state,
    tabs: held ? state.tabs : [...state.tabs, target],
    unread: new Set([...state.unread, key]),
  }
}

/** Closes a tab. The one after it takes its place, or the one before the last. */
export function closeTab(state: PanelTabs, key: string): PanelTabs {
  const index = state.tabs.findIndex((tab) => panelTargetKey(tab) === key)
  if (index < 0) return state
  const closed: PanelTabs = {
    tabs: state.tabs.filter((_, at) => at !== index),
    shown: state.shown === key ? null : state.shown,
    recent: state.recent.filter((each) => each !== key),
    unread: without(state.unread, key),
  }
  const next = closed.tabs[index] ?? closed.tabs[index - 1]
  return state.shown === key && next ? showTab(closed, next) : closed
}

/** Hides the panel, its tabs kept. */
export function hideTabs(state: PanelTabs): PanelTabs {
  return state.shown === null ? state : { ...state, shown: null }
}

/** Whether two targets show the same thing: the same version and part of an artifact. */
export function sameTarget(one: PanelTarget, other: PanelTarget): boolean {
  if (one === other) return true
  if (one.type !== "artifact" || other.type !== "artifact") return false
  return (
    one.artifactId === other.artifactId &&
    one.version === other.version &&
    one.part === other.part &&
    one.open === other.open
  )
}

export function tabOf(state: PanelTabs, key: string | null | undefined): PanelTarget | undefined {
  return state.tabs.find((tab) => panelTargetKey(tab) === key)
}

/**
 * The tabs whose content is drawn: the one shown, the few the reader was on last, and every one
 * that holds a draft, which would be lost with it.
 */
export function drawnTabs(
  state: PanelTabs,
  drafts: { has(key: string): boolean }
): readonly PanelTarget[] {
  const recent = new Set(state.recent.slice(0, KEPT_DRAWN + 1))
  return state.tabs.filter((tab) => {
    const key = panelTargetKey(tab)
    return recent.has(key) || drafts.has(key)
  })
}

/** The tabs with a target's own replaced, the same array when it holds it already; null without. */
function replaceTab(
  tabs: readonly PanelTarget[],
  target: PanelTarget
): readonly PanelTarget[] | null {
  const key = panelTargetKey(target)
  const index = tabs.findIndex((tab) => panelTargetKey(tab) === key)
  if (index < 0) return null
  const held = tabs[index]
  return held && sameTarget(held, target)
    ? tabs
    : tabs.map((tab, at) => (at === index ? target : tab))
}

function without(keys: ReadonlySet<string>, key: string): ReadonlySet<string> {
  if (!keys.has(key)) return keys
  const next = new Set(keys)
  next.delete(key)
  return next
}
