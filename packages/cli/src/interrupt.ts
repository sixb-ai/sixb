// What a command leaves to clean up when it is stopped from outside, as by Ctrl-C or an Agent's run
// that ends: `finally` does not run then.

const SIGNALS = ["SIGINT", "SIGTERM"] as const
const cleanups = new Set<() => void>()

function stop(signal: NodeJS.Signals): void {
  // The last thing started is the first to stop.
  for (const cleanup of [...cleanups].reverse()) cleanup()
  cleanups.clear()
  for (const each of SIGNALS) process.off(each, stop)
  // Ends as it would have without a handler.
  process.kill(process.pid, signal)
}

/** Runs `cleanup`, which cannot wait, if the command is stopped before the function returned is called. */
export function onInterrupt(cleanup: () => void): () => void {
  if (cleanups.size === 0) for (const signal of SIGNALS) process.on(signal, stop)
  cleanups.add(cleanup)
  return () => {
    if (cleanups.delete(cleanup) && cleanups.size === 0) {
      for (const signal of SIGNALS) process.off(signal, stop)
    }
  }
}
