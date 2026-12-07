import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  readLogEntries,
  runCliToCompletion,
  startRoleUntilReadyThenStop,
} from "./shared/cli-process"

// A worker started for one size waits out its 30 s idle time before it exits, so this lives with
// the e2e tests, bounded by its own timeout.

const repoRoot = resolve(import.meta.dir, "..", "..", "..")
const cliEntry = resolve(import.meta.dir, "..", "src", "index.ts")
const fixture = resolve(import.meta.dir, "fixtures", "worker-group", "sixb.config.ts")

/** Runs `body` with an operations log of its own, removed after: the tests run together. */
async function withLog<T>(body: (logPath: string) => Promise<T>): Promise<T> {
  const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-worker-e2e-"))
  try {
    return await body(join(tempDir, "operations.log"))
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

function workerCommand(kind: string, size: string): string[] {
  return ["bun", cliEntry, "worker", kind, "--size", size, "--entry", fixture]
}

describe("sixb worker (e2e)", () => {
  // Reproduce: return nothing from RunClaimWorker.run on `idle`; the worker restarts its loop
  // and never exits, and this times out.
  test.concurrent(
    "claims only its size, exits 0 once idle, and closes what it opened",
    () =>
      withLog(async (logPath) => {
        const startedAt = Date.now()

        const result = await runCliToCompletion({
          cmd: workerCommand("sync", "large"),
          cwd: repoRoot,
          env: { SIXB_CLI_TEST_LOG: logPath },
          timeoutMs: 50_000,
        })

        expect(result.exitCode).toBe(0)
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(30_000)
        const logEntries = await readLogEntries(logPath)
        expect(logEntries).toContainEqual({ type: "claim", workerType: "sync", size: "large" })
        expect(logEntries).toContainEqual({ type: "storage:close" })
        expect(logEntries).toContainEqual({ type: "lake-storage:close" })
      }),
    60_000
  )

  test.concurrent(
    "stops on SIGTERM without migrating, and closes what it opened",
    () =>
      withLog(async (logPath) => {
        const { ready, exitCode, logEntries } = await startRoleUntilReadyThenStop({
          cmd: [...workerCommand("pipeline", "small"), "--no-migrate"],
          cwd: repoRoot,
          logPath,
        })

        expect(ready).toBe(true)
        expect(exitCode).toBe(0)
        expect(logEntries.some((entry) => entry.type === "storage:migrate")).toBe(false)
        expect(logEntries).toContainEqual({ type: "storage:close" })
      }),
    30_000
  )

  // Its output is a pipe to the orchestrator. Reproduce: drop the `outliveOutput()` call in
  // worker.ts; its "Stopping" line hits the broken pipe, and Bun 1.4.4 exits on the EPIPE while
  // the lake storage is still closing.
  test.concurrent(
    "drains once the process that started it is killed, though nothing reads its output",
    () =>
      withLog(async (logPath) => {
        const parent = Bun.spawn({
          cmd: ["bun", "-e", startsWorkerAndWaits(workerCommand("pipeline", "small"))],
          cwd: repoRoot,
          env: {
            ...process.env,
            SIXB_CLI_TEST_LOG: logPath,
            SIXB_CLI_TEST_READY_LOG: logPath,
            SIXB_CLI_TEST_CLOSE_DELAY_MS: "500",
          },
          stdout: "pipe",
          stderr: "pipe",
        })
        const { value } = await parent.stdout.getReader().read()
        const workerPid = Number(new TextDecoder().decode(value).trim()) || null

        try {
          expect(await logged(logPath, "role:ready", 25_000)).toBe(true)
          parent.kill("SIGKILL")
          await parent.exited

          expect(await logged(logPath, "lake-storage:close", 15_000)).toBe(true)
        } finally {
          parent.kill("SIGKILL")
          if (workerPid) killQuietly(workerPid)
        }
      }),
    60_000
  )
})

/** A parent that starts `cmd` with its output piped, prints its pid, and waits to be killed. */
function startsWorkerAndWaits(cmd: readonly string[]): string {
  return `
    const worker = Bun.spawn(${JSON.stringify(cmd)}, { stdout: "pipe", stderr: "pipe" })
    console.log(worker.pid)
    setInterval(() => {}, 1000)
  `
}

async function logged(logPath: string, type: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await readLogEntries(logPath)).some((entry) => entry.type === type)) return true
    await Bun.sleep(100)
  }
  return false
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // Already gone.
  }
}
