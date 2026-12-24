import { constants } from "node:os"

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const

export interface Cleanup {
  /** Undone before what was added earlier. */
  add(undo: () => Promise<unknown>): void
  /** Undoes everything, once, however often it's called. */
  run(): Promise<void>
}

/**
 * Undoes what a task leaves on this machine, such as a signing key, even when the task is
 * interrupted: a `finally` doesn't run when Ctrl-C or a cancelled CI job ends the process.
 */
export function createCleanup(): Cleanup {
  const undos: (() => Promise<unknown>)[] = []
  let running: Promise<void> | undefined

  const run = () => {
    running ??= (async () => {
      for (const undo of undos.splice(0).reverse()) await undo().catch(() => {})
      for (const [signal, listener] of listeners) process.off(signal, listener)
    })()
    return running
  }
  const listeners = SIGNALS.map((signal) => {
    const listener = () => {
      void run().finally(() => process.exit(128 + constants.signals[signal]))
    }
    process.on(signal, listener)
    return [signal, listener] as const
  })
  return { add: (undo) => void undos.push(undo), run }
}
