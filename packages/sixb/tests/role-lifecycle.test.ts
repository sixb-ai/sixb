import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import {
  resolveDrainTimeoutMs,
  runUntilSignal,
  type ShutdownSignal,
} from "../src/lib/role-lifecycle"
import { FAST_CLI_TIMEOUT_MS, runCliToCompletion } from "./shared/cli-process"

const originalDrainTimeout = process.env.SIXB_DRAIN_TIMEOUT_MS

afterEach(() => {
  if (originalDrainTimeout === undefined) delete process.env.SIXB_DRAIN_TIMEOUT_MS
  else process.env.SIXB_DRAIN_TIMEOUT_MS = originalDrainTimeout
})

describe("role-lifecycle", () => {
  test("passes the received signal to onShutdown and escalates SIGINT during a drain", async () => {
    const received: ShutdownSignal[] = []
    let interrupted = false
    const release = Promise.withResolvers<void>()

    const running = runUntilSignal(
      async (signal) => {
        received.push(signal)
        await release.promise
      },
      {
        onInterrupt: () => {
          interrupted = true
          release.resolve()
        },
      }
    )

    process.emit("SIGTERM", "SIGTERM")
    await Promise.resolve()
    expect(received).toEqual(["SIGTERM"])
    expect(interrupted).toBe(false)

    process.emit("SIGINT", "SIGINT")
    await running
    expect(interrupted).toBe(true)
  })

  // A real process with no SIGTERM listener dies on the signal's default action, so the listener
  // count is what keeps a draining role alive. To check the guard, let `runUntilSignal` remove its
  // SIGTERM listener when the shutdown starts: the count drops during the drain and this fails.
  test("keeps a SIGTERM listener for the whole drain and ignores repeated SIGTERMs", async () => {
    const listenersBefore = process.listenerCount("SIGTERM")
    const shutdowns: ShutdownSignal[] = []
    const release = Promise.withResolvers<void>()

    const running = runUntilSignal(async (signal) => {
      shutdowns.push(signal)
      await release.promise
    })

    process.emit("SIGTERM", "SIGTERM")
    await Promise.resolve()

    process.emit("SIGTERM", "SIGTERM")
    expect(process.listenerCount("SIGTERM")).toBe(listenersBefore + 1)
    expect(shutdowns).toEqual(["SIGTERM"])

    release.resolve()
    await running
    expect(process.listenerCount("SIGTERM")).toBe(listenersBefore)
  })

  // The role below has nothing else that keeps a process alive, like an orchestrator on SQLite: its
  // timer is unref'd. Reproduce: drop the interval of `runUntilSignal`; the process ends at once,
  // with code 0 and nothing printed.
  test("keeps an idle role alive until its signal, then lets it end", async () => {
    const lifecycle = join(import.meta.dir, "../src/lib/role-lifecycle.ts")
    const role = `
      import { runUntilSignal } from ${JSON.stringify(lifecycle)}
      setTimeout(() => process.kill(process.pid, "SIGTERM"), 100).unref()
      void runUntilSignal(async (signal) => console.log("stopped by " + signal))
    `

    const { exitCode, stdout } = await runCliToCompletion({
      cmd: ["bun", "-e", role],
      cwd: import.meta.dir,
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "stopped by SIGTERM\n" })
  })

  test("resolves SIXB_DRAIN_TIMEOUT_MS and rejects invalid values", () => {
    delete process.env.SIXB_DRAIN_TIMEOUT_MS
    expect(resolveDrainTimeoutMs(60_000)).toBe(60_000)

    process.env.SIXB_DRAIN_TIMEOUT_MS = "15000"
    expect(resolveDrainTimeoutMs(60_000)).toBe(15_000)

    process.env.SIXB_DRAIN_TIMEOUT_MS = "0"
    expect(resolveDrainTimeoutMs(60_000)).toBe(0)

    for (const invalid of ["-1", "1.5", "abc"]) {
      process.env.SIXB_DRAIN_TIMEOUT_MS = invalid
      expect(() => resolveDrainTimeoutMs(60_000)).toThrow("SIXB_DRAIN_TIMEOUT_MS")
    }
  })
})
