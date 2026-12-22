import { appendFileSync } from "node:fs"

// Kept apart from `runtime.ts`, which imports every worker package: `app` serves static assets for
// as long as it runs and must not hold that module graph to reuse these helpers.

/** Any interval holds the process: a long one wakes it for nothing once an hour. */
const HOLD_INTERVAL_MS = 60 * 60_000

export type ShutdownSignal = "SIGINT" | "SIGTERM"

export interface RunUntilSignalOptions {
  /** Called if `SIGINT` arrives while a `SIGTERM` drain is already in progress. */
  readonly onInterrupt?: () => void
}

export async function stopQuietly(stopFn: (() => Promise<void>) | undefined | null): Promise<void> {
  if (!stopFn) return
  await stopFn().catch(() => {})
}

/** Reads an optional millisecond drain bound from `SIXB_DRAIN_TIMEOUT_MS`. */
export function resolveDrainTimeoutMs(fallbackMs: number): number {
  const raw = process.env.SIXB_DRAIN_TIMEOUT_MS?.trim()
  if (!raw) return fallbackMs
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("[SixbCLI] SIXB_DRAIN_TIMEOUT_MS must be a non-negative integer.")
  }
  return parsed
}

/**
 * Keeps the process alive until it is told to stop, then until `onShutdown` ends. What a role does
 * waits on timers that hold nothing: on a storage with no socket, such as SQLite, an idle role would
 * end by itself.
 */
export async function runUntilSignal(
  onShutdown: (signal: ShutdownSignal) => Promise<void>,
  options: RunUntilSignalOptions = {}
): Promise<void> {
  const alive = setInterval(() => {}, HOLD_INTERVAL_MS)

  await new Promise<void>((resolvePromise) => {
    let shuttingDown = false

    const handle = (signal: ShutdownSignal) => {
      // The SIGTERM listener stays until the shutdown ends: without one, a repeated SIGTERM takes
      // the default action and kills the role mid-drain. When a deployment stops, systemd and the
      // deploy supervisor each send one.
      if (shuttingDown) {
        if (signal === "SIGINT") {
          process.off("SIGINT", onSigint)
          options.onInterrupt?.()
        }
        return
      }

      shuttingDown = true
      if (signal === "SIGINT") process.off("SIGINT", onSigint)

      void Promise.resolve()
        .then(() => onShutdown(signal))
        .finally(() => {
          process.off("SIGINT", onSigint)
          process.off("SIGTERM", onSigterm)
          clearInterval(alive)
          resolvePromise()
        })
    }

    const onSigint = () => handle("SIGINT")
    const onSigterm = () => handle("SIGTERM")
    process.on("SIGINT", onSigint)
    process.on("SIGTERM", onSigterm)

    // Test-only readiness hook: e2e tests detect that a long-running role finished starting by
    // watching for this marker, rather than on the wording of what the role prints, and signal it
    // at once. Written once the handlers are in place: a signal before them takes the default
    // action and kills the role without its shutdown. Unset in production, so a no-op there.
    const readyLog = process.env.SIXB_CLI_TEST_READY_LOG
    if (readyLog) {
      appendFileSync(readyLog, `${JSON.stringify({ type: "role:ready" })}\n`, "utf-8")
    }
  })
}
