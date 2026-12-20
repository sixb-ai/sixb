import type { BlockedEntry } from "./claims"
import type { DeletedRoot, SourceEntry } from "./source-entries"

/**
 * The entries that wait for another root of their run to give up a unique value or a link's place:
 * A takes x from B, and B comes in a later chunk, or is deleted once everything is read. They are
 * kept in memory, whole, until then.
 */
export class SetAsideEntries {
  private readonly blocked = new Map<string, BlockedEntry<SourceEntry>[]>()
  private size = 0

  get count(): number {
    return this.blocked.size
  }

  /** What the entries weigh. */
  get bytes(): number {
    return this.size
  }

  /** An entry comes once for each claim another root holds. */
  add(blocked: readonly BlockedEntry<SourceEntry>[]): void {
    for (const block of blocked) {
      const { rootKey, bytes } = block.entry
      const known = this.blocked.get(rootKey)
      if (known) known.push(block)
      else {
        this.blocked.set(rootKey, [block])
        this.size += bytes
      }
    }
  }

  /**
   * Takes every entry, in groups to commit in this order, each whole: a root comes after the one
   * that holds what it takes, and roots that take from each other in a circle come together.
   * `deletion` gives the root a blocker stands for when the run is to delete it.
   */
  takeGroups(deletion: (rootKey: string) => DeletedRoot | null): SourceEntry[][] {
    const entries = new Map<string, SourceEntry>()
    const blockers = new Map<string, string[]>()
    for (const [rootKey, blocks] of this.blocked) {
      entries.set(rootKey, blocks[0]!.entry)
      blockers.set(
        rootKey,
        blocks.map(({ holderRootKey }) => holderRootKey)
      )
    }
    for (const holder of [...blockers.values()].flat()) {
      if (entries.has(holder)) continue
      const deleted = deletion(holder)
      if (deleted) entries.set(holder, deleted)
    }

    this.blocked.clear()
    this.size = 0
    return groupInOrder([...entries.keys()], (key) =>
      (blockers.get(key) ?? []).filter((blocker) => entries.has(blocker))
    ).map((group) => group.map((key) => entries.get(key)!))
  }

  /**
   * The error of an entry nothing left in the run can unblock: two roots of the version claim the
   * same thing. One blocked by a root that is not waiting itself is the plainest.
   */
  conflict(): Error | null {
    const blocks = [...this.blocked.values()].flat()
    const block = blocks.find(({ holderRootKey }) => !this.blocked.has(holderRootKey)) ?? blocks[0]
    return block ? block.claim.conflict(block.holderRootKey) : null
  }
}

/**
 * The strongly connected groups of a graph, each after those its members lead to (Tarjan). Written
 * without recursion: a chain of values moving from one object to the next is as long as the data.
 */
export function groupInOrder(
  keys: readonly string[],
  next: (key: string) => readonly string[]
): string[][] {
  const groups: string[][] = []
  const order = new Map<string, number>()
  const low = new Map<string, number>()
  const open: string[] = []
  const isOpen = new Set<string>()

  for (const start of keys) {
    if (order.has(start)) continue
    const path = [visit(start)]

    while (path.length > 0) {
      const step = path[path.length - 1]!
      const target = step.targets[step.at++]
      if (target !== undefined) {
        if (!order.has(target)) path.push(visit(target))
        else if (isOpen.has(target)) lower(step.key, order.get(target)!)
        continue
      }

      path.pop()
      const parent = path[path.length - 1]
      if (parent) lower(parent.key, low.get(step.key)!)
      if (low.get(step.key) === order.get(step.key)) groups.push(close(step.key))
    }
  }
  return groups

  function visit(key: string) {
    order.set(key, order.size)
    low.set(key, order.get(key)!)
    open.push(key)
    isOpen.add(key)
    return { key, targets: next(key), at: 0 }
  }

  function lower(key: string, value: number): void {
    low.set(key, Math.min(low.get(key)!, value))
  }

  function close(root: string): string[] {
    const group: string[] = []
    let key: string
    do {
      key = open.pop()!
      isOpen.delete(key)
      group.push(key)
    } while (key !== root)
    return group
  }
}
