/**
 * Writes what a run has read while it reads on: a run of millions of rows writes it thousands of
 * times, and the read would wait for each of them. One write at a time, of the latest count.
 */
export class ProgressWrites {
  private writing: Promise<void> | undefined
  private failure: { readonly error: unknown } | undefined

  constructor(private readonly write: () => Promise<void>) {}

  /** Starts a write unless one is going on. Throws what an earlier one failed with. */
  start(): void {
    if (this.failure) throw this.failure.error

    this.writing ??= this.write()
      .catch((error: unknown) => {
        this.failure = { error }
      })
      .finally(() => {
        this.writing = undefined
      })
  }

  /** Waits for the write that is going on, then writes the last count. */
  async finish(): Promise<void> {
    await this.writing
    if (this.failure) throw this.failure.error

    await this.write()
  }
}
