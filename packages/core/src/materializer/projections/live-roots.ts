import { createHash } from "node:crypto"
import {
  CAN_MAP_TEMPORARY_FILES,
  type MappedTemporaryFile,
  mapTemporaryFile,
} from "./temporary-files"

/** Per slot: the first 128 bits of the root key's SHA-256, then the first 64 of its hash. */
const WORDS = 6
/** Its words, and a byte of flags in a table of their own. */
const SLOT_BYTES = WORDS * 4 + 1
const INITIAL_SLOTS = 64
const EMPTY = 0
/** The source held the root when the run started, with a hash or without one. */
const HASHED = 1
const UNHASHED = 2
/** The run read the root. */
const SEEN = 4
/** The run already deleted the root, for another that takes its place. */
const DISPLACED = 8

export type LiveRootMatch = "new" | "unchanged" | "changed" | "repeated"

/**
 * The roots a run compares what it reads with: those its source held when it started, and those it
 * has read since. A root costs 50 to 100 bytes whatever the length of its key: 25 a slot, with a
 * quarter to a half of the slots in use. A source of millions of roots would otherwise hold their
 * keys, at some 240 bytes a root, for the length of the read. A root is found by its key's digest
 * and compared by a prefix of its assertions hash; at 128 and 64 bits, a mistaken match is not a
 * practical concern.
 *
 * An open-addressed table: a digest is uniform, so its first word picks the slot.
 *
 * A table past `spillBytes` lives in a temporary file mapped in memory (`temporary-files.ts`): ten
 * million roots take 840 MB of slots, which the system pages out to the disk when memory runs
 * short. Smaller ones stay on the heap. A table that grows gives its old file back once it moved
 * the slots, and `close` gives back the last one.
 */
export class LiveRoots {
  private words: Uint32Array
  private flags: Uint8Array
  /** The file the slots are in, past `spillBytes`. */
  private file: MappedTemporaryFile | null
  private size = 0
  private unseen = 0

  constructor(private readonly spillBytes: number) {
    const slots = this.allocate(INITIAL_SLOTS)
    this.words = slots.words
    this.flags = slots.flags
    this.file = slots.file
  }

  add(rootKey: string, assertionsHash: string | null): void {
    const slot = this.slotOf(keyDigest(rootKey))
    if (this.flags[slot] !== EMPTY) return

    if (assertionsHash !== null) this.words.set(hashPrefix(assertionsHash), slot * WORDS + 4)
    this.flags[slot] = assertionsHash === null ? UNHASHED : HASHED
    this.unseen += 1
  }

  /** Marks a root the read holds as seen, and says how it compares with the live one. */
  see(rootKey: string, assertionsHash: string): LiveRootMatch {
    const slot = this.slotOf(keyDigest(rootKey))
    const flags = this.flags[slot]!
    this.flags[slot] = flags | SEEN
    if (flags & SEEN) return "repeated"
    if (flags === EMPTY) return "new"

    if (!(flags & DISPLACED)) this.unseen -= 1
    if (flags !== HASHED) return "changed"

    const [high, low] = hashPrefix(assertionsHash)
    const at = slot * WORDS + 4
    return this.words[at] === high && this.words[at + 1] === low ? "unchanged" : "changed"
  }

  seen(rootKey: string): boolean {
    return (this.flags[this.find(keyDigest(rootKey))]! & SEEN) !== 0
  }

  /** Whether the source held the root, and the run has neither read it nor deleted it yet. */
  isUnseen(rootKey: string): boolean {
    const flags = this.flags[this.find(keyDigest(rootKey))]!
    return flags === HASHED || flags === UNHASHED
  }

  /** How many such roots there are. */
  get unseenCount(): number {
    return this.unseen
  }

  /** The run deletes an unseen root now. Read afterwards, the root counts as changed. */
  displace(rootKey: string): void {
    const slot = this.find(keyDigest(rootKey))
    this.flags[slot] = this.flags[slot]! | DISPLACED
    this.unseen -= 1
  }

  /** Drops the slots and gives their file back: the table holds nothing from then on. */
  close(): void {
    const { file } = this
    this.use(heapSlots(INITIAL_SLOTS))
    this.size = 0
    this.unseen = 0
    file?.release()
  }

  /** The slot of a digest, taken now if none holds it yet. */
  private slotOf(digest: Uint32Array): number {
    let slot = this.find(digest)
    if (this.flags[slot] !== EMPTY) return slot

    if ((this.size + 1) * 2 > this.flags.length) {
      this.grow()
      slot = this.find(digest)
    }
    this.words.set(digest, slot * WORDS)
    this.size += 1
    return slot
  }

  /** The slot holding the digest, or the empty one it would take. */
  private find(digest: Uint32Array): number {
    const mask = this.flags.length - 1
    for (let slot = digest[0]! & mask; ; slot = (slot + 1) & mask) {
      if (this.flags[slot] === EMPTY) return slot
      const at = slot * WORDS
      if (
        this.words[at] === digest[0] &&
        this.words[at + 1] === digest[1] &&
        this.words[at + 2] === digest[2] &&
        this.words[at + 3] === digest[3]
      ) {
        return slot
      }
    }
  }

  private grow(): void {
    const { words, flags, file } = this
    this.use(this.allocate(flags.length * 2))
    for (let slot = 0; slot < flags.length; slot++) {
      if (flags[slot] === EMPTY) continue
      const entry = words.subarray(slot * WORDS, (slot + 1) * WORDS)
      const target = this.find(entry)
      this.words.set(entry, target * WORDS)
      this.flags[target] = flags[slot]!
    }
    // Nothing reads the old slots any more.
    file?.release()
  }

  private use(slots: Slots): void {
    this.words = slots.words
    this.flags = slots.flags
    this.file = slots.file
  }

  /** Empty slots: on the heap while they fit in `spillBytes`, in a mapped file past that. */
  private allocate(count: number): Slots {
    const bytes = count * SLOT_BYTES
    if (bytes <= this.spillBytes || !CAN_MAP_TEMPORARY_FILES) return heapSlots(count)

    const file = mapTemporaryFile(bytes, "the roots it compares the version with")
    return {
      words: new Uint32Array(file.buffer, 0, count * WORDS),
      flags: new Uint8Array(file.buffer, count * WORDS * 4, count),
      file,
    }
  }
}

interface Slots {
  readonly words: Uint32Array
  readonly flags: Uint8Array
  readonly file: MappedTemporaryFile | null
}

function heapSlots(count: number): Slots {
  return { words: new Uint32Array(count * WORDS), flags: new Uint8Array(count), file: null }
}

function keyDigest(rootKey: string): Uint32Array {
  const digest = createHash("sha256").update(rootKey).digest()
  return Uint32Array.of(
    digest.readUInt32LE(0),
    digest.readUInt32LE(4),
    digest.readUInt32LE(8),
    digest.readUInt32LE(12)
  )
}

/** The first 64 bits of a hex SHA-256. */
function hashPrefix(hash: string): readonly [number, number] {
  return [Number.parseInt(hash.slice(0, 8), 16), Number.parseInt(hash.slice(8, 16), 16)]
}
