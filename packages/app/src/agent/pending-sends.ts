import { useCallback, useSyncExternalStore } from "react"
import type { PendingUserMessage } from "./conversation"
import type { AgentInboxItem, AgentRun } from "./types"

/** A turn the API accepted, shown as answering before the thread's reads say so. */
export interface PendingSend {
  readonly run: AgentRun
  /**
   * Keep the turn's user message at the top while it answers. A resumed turn has none to show: it
   * continues under the card that resumed it, where the reader already is.
   */
  readonly anchor: boolean
}

type Update<T> = T | null | ((current: T | null) => T | null)

/** Keys kept for saved messages; a session sends far fewer. */
const MAX_SENT_KEYS = 500

/** Where a message for a conversation that does not exist yet waits. */
const NEW_CONVERSATION = ""

const NOTHING_WAITING: readonly AgentInboxItem[] = []

/**
 * What the reader sent that the thread's reads do not show yet: the message, the turn it started,
 * the messages waiting beside a running turn, a Stop pressed before the turn existed, and the key
 * each sent message keeps once saved. It also puts each thread's sends in order.
 *
 * It lives beside the query cache, not in one conversation, because a message sent from Home
 * continues on the thread's own page, which mounts a conversation of its own. Reading it here,
 * that page opens on the message and its answer starting, instead of an empty thread until its
 * reads load. Each conversation reads only its own thread's entries, so one never clears
 * another's.
 */
export class PendingSendStore {
  private users = new Map<string, PendingUserMessage>()
  private sends = new Map<string, PendingSend>()
  private keys: ReadonlyMap<string, string> = new Map()
  private waiting = new Map<string, readonly AgentInboxItem[]>()
  private stops = new Set<string>()
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly listeners = new Set<() => void>()

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** The message sent in a thread, or, for `null`, in a conversation it is creating. */
  user(threadId: string | null): PendingUserMessage | null {
    return this.users.get(threadId ?? NEW_CONVERSATION) ?? null
  }

  setUser(threadId: string | null, update: Update<PendingUserMessage>): void {
    const next = updated(
      this.users,
      threadId ?? NEW_CONVERSATION,
      typeof update === "function" ? update : () => update
    )
    if (next === this.users) return
    this.users = next
    this.notify()
  }

  send(threadId: string | null): PendingSend | null {
    return threadId === null ? null : (this.sends.get(threadId) ?? null)
  }

  setSend(threadId: string, update: Update<PendingSend>): void {
    const next = updated(this.sends, threadId, typeof update === "function" ? update : () => update)
    if (next === this.sends) return
    this.sends = next
    this.notify()
  }

  /** The key each message the reader sent had while pending, by its saved id. */
  sentKeys(): ReadonlyMap<string, string> {
    return this.keys
  }

  keepKey(messageId: string, key: string): void {
    if (this.keys.get(messageId) === key) return
    const next = new Map(this.keys).set(messageId, key)
    for (const oldest of next.keys()) {
      if (next.size <= MAX_SENT_KEYS) break
      next.delete(oldest)
    }
    this.keys = next
    this.notify()
  }

  /**
   * The messages sent beside a running turn, as the tray shows them until its inbox read does: on
   * their way, then accepted, by the item's own `messageId` once the API answers.
   */
  waitingItems(threadId: string | null): readonly AgentInboxItem[] {
    return threadId === null ? NOTHING_WAITING : (this.waiting.get(threadId) ?? NOTHING_WAITING)
  }

  setWaitingItems(
    threadId: string,
    update: (current: readonly AgentInboxItem[]) => readonly AgentInboxItem[]
  ): void {
    const current = this.waitingItems(threadId)
    const next = update(current)
    if (next === current) return
    const copy = new Map(this.waiting)
    if (next.length === 0) copy.delete(threadId)
    else copy.set(threadId, next)
    this.waiting = copy
    this.notify()
  }

  /**
   * Runs a thread's sends one after another, in the order the reader sent them, so a message sent
   * while the one before is on its way reaches the turn that one starts, not a turn of its own.
   */
  inOrder<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const before = this.tails.get(threadId) ?? Promise.resolve()
    const result = before.then(task)
    const tail = result.then(
      () => {},
      () => {}
    )
    this.tails.set(threadId, tail)
    void tail.then(() => {
      if (this.tails.get(threadId) === tail) this.tails.delete(threadId)
    })
    return result
  }

  /** Stop was pressed before the API accepted the turn: it stops the turn once it exists. */
  stopRequested(threadId: string | null): boolean {
    return this.stops.has(threadId ?? NEW_CONVERSATION)
  }

  requestStop(threadId: string | null, requested: boolean): void {
    const key = threadId ?? NEW_CONVERSATION
    if (this.stops.has(key) === requested) return
    const copy = new Set(this.stops)
    if (requested) copy.add(key)
    else copy.delete(key)
    this.stops = copy
    this.notify()
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }
}

function updated<T>(
  entries: Map<string, T>,
  key: string,
  update: (current: T | null) => T | null
): Map<string, T> {
  const current = entries.get(key) ?? null
  const next = update(current)
  if (next === current) return entries
  const copy = new Map(entries)
  if (next === null) copy.delete(key)
  else copy.set(key, next)
  return copy
}

const storesByOwner = new WeakMap<object, PendingSendStore>()

/** The store scoped to an app-lifetime owner, the `QueryClient`. */
export function pendingSendStoreFor(owner: object): PendingSendStore {
  let store = storesByOwner.get(owner)
  if (!store) {
    store = new PendingSendStore()
    storesByOwner.set(owner, store)
  }
  return store
}

/**
 * A thread's pending message and turn, the messages waiting beside it, whether Stop waits for the
 * turn to exist, and the sent keys, as they change. `handedOff` is the
 * message a new conversation sent: once the thread exists it names it, and the conversation that
 * sent it keeps showing it until that thread's page takes over, so the page never flashes empty
 * between the two.
 */
export function usePendingSends(store: PendingSendStore, threadId: string | null) {
  const readUser = useCallback(() => store.user(threadId), [store, threadId])
  const readSend = useCallback(() => store.send(threadId), [store, threadId])
  const readHandedOff = useCallback(() => store.user(null), [store])
  const readSentKeys = useCallback(() => store.sentKeys(), [store])
  const readWaiting = useCallback(() => store.waitingItems(threadId), [store, threadId])
  const readStop = useCallback(() => store.stopRequested(threadId), [store, threadId])
  // Rendered on a server, the store reads the same: what this page sent, which is nothing yet.
  return {
    user: useSyncExternalStore(store.subscribe, readUser, readUser),
    send: useSyncExternalStore(store.subscribe, readSend, readSend),
    handedOff: useSyncExternalStore(store.subscribe, readHandedOff, readHandedOff),
    sentKeys: useSyncExternalStore(store.subscribe, readSentKeys, readSentKeys),
    waitingItems: useSyncExternalStore(store.subscribe, readWaiting, readWaiting),
    stopRequested: useSyncExternalStore(store.subscribe, readStop, readStop),
  }
}
