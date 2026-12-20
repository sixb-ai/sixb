import { MaterializationValidationError } from "../../materialization/errors"
import { type BlockedEntry, claimConflict, claimedName } from "./claims"
import { type DeletedRoot, deletedRoot, type SourceEntry } from "./source-entries"
import { SpillFile } from "./spill-file"

type Blocked = BlockedEntry<SourceEntry>

export interface SetAsideLimits {
  /** What the entries may weigh in memory. */
  readonly bytes: number
  /** How many roots may take from each other in a circle, and their weight: one commit takes all. */
  readonly circleRows: number
  readonly circleBytes: number
}

/** An entry that waits: in memory, or at a place of the file. */
interface StoredEntry {
  readonly bytes: number
  blocked: Blocked | null
  at: number
  length: number
}

/** A root that waits, or that another waits for. */
interface WaitingRoot {
  readonly rootKey: string
  /** Its entry, when it waits itself. */
  entry: StoredEntry | null
  /** The roots that hold what it claims. */
  holders: readonly WaitingRoot[]

  /** Whether what it holds can be taken once the groups before have applied. */
  ready: boolean
  /** When `groupInOrder` met it, from 1, and the earliest open root it leads back to. */
  order: number
  low: number
  grouped: boolean
  /** How many of its holders `groupInOrder` followed. */
  followed: number
}

/** What is read back from the file at once. */
const READ_AHEAD_ROWS = 1_000
const READ_AHEAD_BYTES = 4 * 1024 * 1024

/**
 * The entries that wait for another root of their run to give up a unique value or a link's place:
 * A takes x from B, and B comes in a later chunk, or is deleted once everything is read.
 *
 * A version may set nearly all its rows aside, so past `limits.bytes` they go to a file. Memory
 * then holds who waits for whom: a key and a few numbers a root, whatever the row weighs.
 */
export class SetAsideEntries {
  private roots = new Map<string, WaitingRoot>()
  private inMemory: StoredEntry[] = []
  private bytesInMemory = 0
  private waiting = 0
  private size = 0
  private readonly file = new SpillFile()

  constructor(private readonly limits: SetAsideLimits) {}

  get count(): number {
    return this.waiting
  }

  /** What the entries weigh, wherever they are. */
  get bytes(): number {
    return this.size
  }

  async add(blocked: readonly Blocked[]): Promise<void> {
    for (const block of blocked) {
      this.wait(
        block.entry.rootKey,
        block.waits.map(({ holderRootKey }) => holderRootKey),
        { bytes: block.entry.bytes, blocked: block, at: 0, length: 0 }
      )
    }
    if (this.bytesInMemory > this.limits.bytes) await this.spill()
  }

  /**
   * Takes the entries that have nothing left to wait for, in groups to commit in this order, each
   * whole: a root comes after the one that holds what it takes, and roots that take from each other
   * in a circle come together.
   *
   * `deletion` gives the root a holder stands for when the run is to delete it, and `isRead` says
   * whether the run is past a holder, which gave up then what it was to give up.
   */
  async *takeGroups(
    deletion: (rootKey: string) => DeletedRoot | null,
    isRead: (rootKey: string) => boolean
  ): AsyncGenerator<SourceEntry[]> {
    const taken: WaitingRoot[][] = []
    for (const group of groupInOrder([...this.roots.values()])) {
      const [first] = group as [WaitingRoot]
      const deleted = !first.entry && deletion(first.rootKey) !== null

      for (const root of group) root.ready = true
      const ready = first.entry
        ? group.every(({ holders }) => holders.every((holder) => holder.ready))
        : deleted || isRead(first.rootKey)
      if (!ready) for (const root of group) root.ready = false
      if (deleted || (ready && first.entry)) taken.push(group)
    }
    for (const group of taken) {
      if (group.length > 1) await this.assertFitsOneCommit(group)
    }

    this.leave(taken)
    yield* this.readGroups(taken)
  }

  /**
   * The error of an entry nothing left in the run can unblock: two roots of the version claim the
   * same thing. One blocked by a root that is not waiting itself is the plainest.
   */
  async conflict(): Promise<Error> {
    const roots = [...this.roots.values()].filter(({ entry }) => entry !== null)
    const plainest = roots.find(({ holders }) => holders.some(({ entry }) => entry === null))
    const { waits } = await this.read((plainest ?? roots[0]!).entry!)

    const wait = waits.find(({ holderRootKey }) => !this.roots.get(holderRootKey)?.entry)
    const { claim, holderRootKey } = wait ?? waits[0]!
    return claimConflict(claim, holderRootKey)
  }

  async close(): Promise<void> {
    await this.file.close()
  }

  private wait(rootKey: string, holders: readonly string[], entry: StoredEntry): void {
    const root = this.rootOf(rootKey)
    root.entry = entry
    root.holders = holders.map((holder) => this.rootOf(holder))

    this.waiting += 1
    this.size += entry.bytes
    if (!entry.blocked) return
    this.inMemory.push(entry)
    this.bytesInMemory += entry.bytes
  }

  private rootOf(rootKey: string): WaitingRoot {
    const known = this.roots.get(rootKey)
    if (known) return known

    const root: WaitingRoot = {
      rootKey,
      entry: null,
      holders: [],
      ready: false,
      order: 0,
      low: 0,
      grouped: false,
      followed: 0,
    }
    this.roots.set(rootKey, root)
    return root
  }

  /** Forgets the roots taken, and the holders no entry waits for any more. */
  private leave(taken: readonly (readonly WaitingRoot[])[]): void {
    if (taken.length === 0) return

    const staying = [...this.roots.values()].filter(({ ready }) => !ready)
    this.roots = new Map()
    this.inMemory = []
    this.bytesInMemory = 0
    this.waiting = 0
    this.size = 0
    for (const { rootKey, holders, entry } of staying) {
      if (!entry) continue

      const holderKeys = holders.map((holder) => holder.rootKey)
      this.wait(rootKey, holderKeys, entry)
    }
  }

  private async *readGroups(
    groups: readonly (readonly WaitingRoot[])[]
  ): AsyncGenerator<SourceEntry[]> {
    for (let next = 0; next < groups.length; ) {
      const first = next
      for (let rows = 0, bytes = 0; next < groups.length; next++) {
        const group = groups[next]!
        rows += group.length
        bytes += weigh(group)
        if (next > first && (rows > READ_AHEAD_ROWS || bytes > READ_AHEAD_BYTES)) break
      }
      yield* await Promise.all(
        groups.slice(first, next).map((group) => Promise.all(group.map((root) => this.take(root))))
      )
    }
  }

  private async take({ rootKey, entry }: WaitingRoot): Promise<SourceEntry> {
    return entry ? (await this.read(entry)).entry : deletedRoot(rootKey)
  }

  private async read({ blocked, at, length }: StoredEntry): Promise<Blocked> {
    return blocked ?? JSON.parse((await this.file.read(at, length)).toString())
  }

  /** Moves the entries in memory to the file. */
  private async spill(): Promise<void> {
    const entries = this.inMemory
    this.inMemory = []
    this.bytesInMemory = 0

    const records = entries.map(({ blocked }) => Buffer.from(JSON.stringify(blocked)))
    let at = await this.file.append(records)
    for (const [index, entry] of entries.entries()) {
      entry.at = at
      entry.length = records[index]!.byteLength
      entry.blocked = null
      at += entry.length
    }
  }

  private async assertFitsOneCommit(circle: readonly WaitingRoot[]): Promise<void> {
    const { circleRows, circleBytes } = this.limits
    const bytes = weigh(circle)
    if (circle.length <= circleRows && bytes <= circleBytes) return

    const keys = new Set(circle.map(({ rootKey }) => rootKey))
    const { waits } = await this.read(circle[0]!.entry!)
    const { claim } = waits.find(({ holderRootKey }) => keys.has(holderRootKey))!

    throw new MaterializationValidationError(
      `${circle.length} objects (${mebibytes(bytes)}) exchange the values of ` +
        `${claimedName(claim)} in one circle, so one commit must change them all. It takes ` +
        `${circleRows} objects at most, and ${mebibytes(circleBytes)}. Make the change in two ` +
        "versions of the dataset: first give some of these objects a value no other holds, then " +
        "the values they are to have."
    )
  }
}

function weigh(group: readonly WaitingRoot[]): number {
  return group.reduce((sum, { entry }) => sum + (entry?.bytes ?? 0), 0)
}

function mebibytes(bytes: number): string {
  return `${Math.ceil(bytes / 2 ** 20)} MiB`
}

/**
 * The strongly connected groups of the roots, each after those its members wait for (Tarjan).
 * Written without recursion: a chain of values moving from one object to the next is as long as the
 * data.
 */
function groupInOrder(roots: readonly WaitingRoot[]): WaitingRoot[][] {
  for (const root of roots) {
    root.order = 0
    root.grouped = false
    root.followed = 0
  }

  const groups: WaitingRoot[][] = []
  const open: WaitingRoot[] = []
  let met = 0

  for (const start of roots) {
    if (start.order > 0) continue
    const path = [meet(start)]

    while (path.length > 0) {
      const root = path[path.length - 1]!
      const holder = root.holders[root.followed++]
      if (holder) {
        if (holder.order === 0) path.push(meet(holder))
        else if (!holder.grouped) root.low = Math.min(root.low, holder.order)
        continue
      }

      path.pop()
      const parent = path[path.length - 1]
      if (parent) parent.low = Math.min(parent.low, root.low)
      if (root.low === root.order) groups.push(close(root))
    }
  }
  return groups

  function meet(root: WaitingRoot): WaitingRoot {
    met += 1
    root.order = met
    root.low = met
    open.push(root)
    return root
  }

  function close(first: WaitingRoot): WaitingRoot[] {
    const group = open.splice(open.lastIndexOf(first))
    for (const root of group) root.grouped = true
    return group
  }
}
