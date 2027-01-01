import type { LoadedSixbHost } from "./loadSixb"
import { stopSixbProviders } from "./runtime"

const CLOSE_TIMEOUT_MS = 10_000

/**
 * Closes the providers a one-shot command opened, so the process can end instead of hanging on open
 * connections. One that cannot reach its server may never finish closing: the command's answer is
 * already out by then, so it ends anyway, as a failure, instead of waiting forever.
 *
 * A client can also report itself closed and still hold the process open, as one retrying a server
 * it never reached does: call `process.exit()` after this.
 */
export async function closeProject(sixb: LoadedSixbHost): Promise<void> {
  if (await settlesWithin(stopSixbProviders(sixb), CLOSE_TIMEOUT_MS)) return

  console.error(`[SixbCLI] Providers did not close within ${CLOSE_TIMEOUT_MS / 1000}s.`)
  process.exit(process.exitCode ?? 1)
}

async function settlesWithin(work: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<false>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(false), timeoutMs)
  })
  try {
    return await Promise.race([work.then(() => true as const), timedOut])
  } finally {
    clearTimeout(timer)
  }
}
