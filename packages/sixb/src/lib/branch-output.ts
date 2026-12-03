// What a dev process of `sixb dev --branch` writes, on its way to the screen. When the lease ends,
// the dev process may notice before the supervisor stops it, and says so the only way it can:
// errors on stderr, with stack traces, a failed start, an exit. None of that is news to the developer, who needs the supervisor's one sentence: who
// took the branch, and what to run. So an error waits for production to say whether this computer
// still holds the branch, and once it doesn't, nothing more of the dev process reaches the screen.

/**
 * How long the dev process's output may wait for production's answer before it is shown: a
 * second between asks, and a round trip.
 */
export const HELD_OUTPUT_MS = 3_000

export type OutputStream = "stdout" | "stderr"

export interface BranchOutput {
  /** One line the dev process wrote: an error line waits for production's answer. */
  write(text: string, stream: OutputStream): void
  /** What the supervisor says of the dev process failing or exiting: it waits like an error. */
  report(say: () => void): void
  /** Drops what waits, and everything after it: the lease ended. */
  close(): void
}

/**
 * Shows each line as it comes, until an error: from it on, everything waits for `confirm`, at most
 * {@link HELD_OUTPUT_MS}, then shows in order. Each error while waiting asks again, since a
 * confirmation already sent may have left before the lease ended: the latest answer decides. One
 * saying the branch is no longer this computer's drops it all, and everything after.
 */
export function branchOutput(input: {
  /** Whether this computer still holds the branch, as production says now. */
  readonly confirm: () => Promise<boolean>
  readonly show: (text: string, stream: OutputStream) => void
}): BranchOutput {
  let held: (() => void)[] | null = null
  let asked = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false

  const release = () => {
    const waiting = held ?? []
    held = null
    clearTimeout(timer)

    for (const show of waiting) show()
  }

  const close = () => {
    closed = true
    held = null
    clearTimeout(timer)
  }

  // Asks production about what waits: the latest ask decides; the clock only lets it go.
  const ask = () => {
    asked += 1
    const turn = asked

    void input
      .confirm()
      .catch(() => true)
      .then((stillHeld) => {
        if (closed || !held) return
        if (!stillHeld) return close()
        if (turn === asked) release()
      })
  }

  const hold = (show: () => void, error: boolean) => {
    if (closed) return
    if (!held && !error) return show()

    if (!held) {
      held = []
      timer = setTimeout(release, HELD_OUTPUT_MS)
    }
    held.push(show)
    if (error) ask()
  }

  return {
    write(text, stream) {
      hold(() => input.show(text, stream), stream === "stderr")
    },
    report(say) {
      hold(say, true)
    },
    close,
  }
}
