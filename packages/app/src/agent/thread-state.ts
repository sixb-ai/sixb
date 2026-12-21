import type { AgentContextEntryInput } from "@sixb/core/agents/context"
import { createContext, useContext, useRef } from "react"
import type { KeptTabs } from "./artifact-tabs-state"
import { readStoredPanels, writeStoredPanels } from "./panel-storage"
import type { AgentFileRef } from "./types"

const MAX_STORED_THREADS = 50

export interface ThreadComposerDraft {
  readonly text: string
  readonly attachments: readonly AgentFileRef[]
  readonly explicitContext: readonly AgentContextEntryInput[]
}

interface ThreadStateEntry {
  draft?: ThreadComposerDraft
  panel?: KeptTabs
}

/** What each conversation's reader left in it: a message they had not sent, and their panel. */
export class ThreadStateStore {
  private readonly entries = new Map<string, ThreadStateEntry>()

  /** With `keepsPanels`, the panels also outlast a reload of the page. */
  constructor(private readonly keepsPanels = false) {
    if (!keepsPanels) return
    for (const [threadId, panel] of readStoredPanels()) this.entries.set(threadId, { panel })
  }

  readDraft(draftKey: string): ThreadComposerDraft | null {
    if (!draftKey) return null
    const draft = this.entries.get(draftKey)?.draft
    return draft && !isEmptyDraft(draft) ? draft : null
  }

  writeDraft(draftKey: string, draft: ThreadComposerDraft): void {
    if (!draftKey) return
    const existing = this.entries.get(draftKey)
    if (isEmptyDraft(draft)) {
      if (!existing) return
      if (existing.panel) {
        this.touch(draftKey, { panel: existing.panel })
      } else {
        this.entries.delete(draftKey)
      }
      return
    }
    this.touch(draftKey, {
      ...(existing?.panel ? { panel: existing.panel } : {}),
      draft,
    })
  }

  clearDraft(draftKey: string): void {
    this.writeDraft(draftKey, { text: "", attachments: [], explicitContext: [] })
  }

  readPanel(scopeKey: string): KeptTabs | null {
    if (!scopeKey || scopeKey === "draft") return null
    return this.entries.get(scopeKey)?.panel ?? null
  }

  writePanel(scopeKey: string, panel: KeptTabs): void {
    if (!scopeKey || scopeKey === "draft") return
    const draft = this.entries.get(scopeKey)?.draft
    if (panel.tabs.length > 0) this.touch(scopeKey, { ...(draft ? { draft } : {}), panel })
    else if (draft) this.touch(scopeKey, { draft })
    else this.entries.delete(scopeKey)

    if (this.keepsPanels) writeStoredPanels(this.panels())
  }

  private *panels(): Generator<readonly [string, KeptTabs]> {
    for (const [threadId, { panel }] of this.entries) if (panel) yield [threadId, panel]
  }

  private touch(key: string, entry: ThreadStateEntry): void {
    if (this.entries.has(key)) {
      this.entries.delete(key)
    } else if (this.entries.size >= MAX_STORED_THREADS) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(key, entry)
  }
}

const storesByOwner = new WeakMap<object, ThreadStateStore>()

/** Return the `ThreadStateStore` scoped to an app-lifetime owner such as `QueryClient`. */
export function threadStateStoreFor(owner: object): ThreadStateStore {
  let store = storesByOwner.get(owner)
  if (!store) {
    store = new ThreadStateStore(true)
    storesByOwner.set(owner, store)
  }
  return store
}

export const ThreadStateContext = createContext<ThreadStateStore | null>(null)

/**
 * The surrounding conversation store when inside `AgentChat`, or a mount-local store when a
 * component such as `ArtifactPanelRoot` is rendered standalone.
 */
export function useThreadStateStore(owner?: object | null): ThreadStateStore {
  const inherited = useContext(ThreadStateContext)
  const fallbackRef = useRef<ThreadStateStore | null>(null)
  if (inherited) return inherited
  if (owner) return threadStateStoreFor(owner)
  fallbackRef.current ??= new ThreadStateStore()
  return fallbackRef.current
}

function isEmptyDraft(draft: ThreadComposerDraft): boolean {
  if (draft.text.length > 0) return false
  return draft.attachments.length === 0 && draft.explicitContext.length === 0
}
