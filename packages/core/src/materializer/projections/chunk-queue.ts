import type { SourceEntry } from "./source-entries"

export interface ChunkLimits {
  /** Entries a chunk takes, asked again as each one starts filling. */
  readonly rows: () => number
  readonly bytes: number
  /** Chunks that may be applying at once, asked again before each one. */
  readonly inFlight: () => number
}

/**
 * Cuts the entries of a run into chunks and applies a few at once, while the run reads on. Adding
 * waits while enough of them are applying, so what is read never piles up in memory.
 *
 * The last chunk is kept back until another follows it: it is the one that can end the run.
 */
export class ChunkQueue {
  private entries: SourceEntry[] = []
  private bytes = 0
  /** What the chunk filling may take: it holds while the chunk fills. */
  private rows: number
  private readonly applying = new Set<Promise<void>>()
  private failure: { readonly error: unknown } | null = null

  constructor(
    private readonly limits: ChunkLimits,
    private readonly apply: (entries: readonly SourceEntry[]) => Promise<void>
  ) {
    this.rows = limits.rows()
  }

  async add(...together: readonly SourceEntry[]): Promise<void> {
    const bytes = together.reduce((sum, entry) => sum + entry.bytes, 0)
    const fits =
      this.entries.length + together.length <= this.rows && this.bytes + bytes <= this.limits.bytes
    if (!fits && this.entries.length > 0) await this.submit()

    for (const entry of together) this.entries.push(entry)
    this.bytes += bytes
  }

  /** Whether this many more entries join the chunk that is filling. */
  hasRoomFor(rows: number): boolean {
    return this.entries.length + rows <= this.rows
  }

  /** Waits for the chunks that are applying. */
  async settle(): Promise<void> {
    while (this.applying.size > 0) await Promise.race(this.applying)
    if (this.failure) throw this.failure.error
  }

  /** Applies everything added so far. */
  async drain(): Promise<void> {
    if (this.entries.length > 0) await this.submit()
    await this.settle()
  }

  /** Takes the entries kept back. */
  takeLast(): readonly SourceEntry[] {
    return this.cut()
  }

  /** Waits for the chunks that are applying, whatever they end with: the run already failed. */
  async abandon(): Promise<void> {
    this.cut()
    await Promise.allSettled(this.applying)
  }

  private async submit(): Promise<void> {
    while (!this.failure && this.applying.size >= this.limits.inFlight()) {
      await Promise.race(this.applying)
    }
    if (this.failure) throw this.failure.error

    const applying = this.apply(this.cut())
      .catch((error: unknown) => {
        this.failure ??= { error }
      })
      .finally(() => {
        this.applying.delete(applying)
      })
    this.applying.add(applying)
  }

  private cut(): readonly SourceEntry[] {
    const { entries } = this
    this.entries = []
    this.bytes = 0
    this.rows = this.limits.rows()
    return entries
  }
}
