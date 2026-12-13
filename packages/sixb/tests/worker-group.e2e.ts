import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  FAST_CLI_TIMEOUT_MS,
  readLogEntries,
  runCliToCompletion,
  startRoleUntilReadyThenStop,
} from "./shared/cli-process"

// These boot worker processes and wait for them to start, so they live as e2e
// tests: `bun test` skips `*.e2e.ts`, keeping them out of the heavily parallel
// unit run where subprocess cold-starts get starved.

const repoRoot = resolve(import.meta.dir, "..", "..", "..")
const cliEntry = resolve(import.meta.dir, "..", "src", "index.ts")

function fixtureEntry(name: string): string {
  return resolve(import.meta.dir, "fixtures", name, "sixb.config.ts")
}

const WORKER_TIMEOUT_MS = 30_000
const CLAIM_TIMEOUT_MS = 10_000

async function startThenStop(
  args: readonly string[],
  fixture: string,
  expectedClaims: readonly string[]
) {
  const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-worker-"))
  const logPath = join(tempDir, "operations.log")

  try {
    return await startRoleUntilReadyThenStop({
      cmd: [
        "bun",
        cliEntry,
        "serve",
        ...args,
        "--entry",
        fixtureEntry(fixture),
        "--public-origin",
        "http://localhost:3000",
      ],
      cwd: repoRoot,
      logPath,
      whileReady: () => untilClaimed(logPath, expectedClaims),
    })
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

async function untilClaimed(logPath: string, workerTypes: readonly string[]): Promise<void> {
  const deadline = Date.now() + CLAIM_TIMEOUT_MS
  for (;;) {
    const claimed = claimedWorkerTypes(await readLogEntries(logPath))
    const missing = workerTypes.filter((workerType) => !claimed.has(workerType))
    if (missing.length === 0) return
    if (Date.now() > deadline) {
      throw new Error(`[Test] No claim from ${missing.join(", ")} within ${CLAIM_TIMEOUT_MS}ms.`)
    }
    await Bun.sleep(20)
  }
}

function claimedWorkerTypes(logEntries: Array<Record<string, unknown>>): Set<string> {
  return new Set(
    logEntries.filter((entry) => entry.type === "claim").map((entry) => entry.workerType as string)
  )
}

describe("sixb serve worker (e2e)", () => {
  test.concurrent(
    "starts all registered worker kinds by default",
    async () => {
      const { ready, logEntries } = await startThenStop(["worker"], "worker-group", [
        "sync",
        "pipeline",
        "projection",
        "agent",
      ])

      expect(ready).toBe(true)
      expect(logEntries).toContainEqual({ type: "storage:migrate" })
      expect(logEntries.some((entry) => entry.type === "lake:assert")).toBe(false)
      expect(logEntries).toContainEqual({ type: "storage:close" })
      expect(logEntries).toContainEqual({ type: "lake-storage:close" })
    },
    WORKER_TIMEOUT_MS
  )

  test.concurrent(
    "starts only the selected worker kinds",
    async () => {
      const { ready, logEntries } = await startThenStop(
        [
          "worker",
          "--kinds",
          "sync,agent",
          "--compute-concurrency",
          "2",
          "--realtime-concurrency",
          "6",
        ],
        "worker-group",
        ["sync", "agent"]
      )

      expect(ready).toBe(true)
      const claimed = claimedWorkerTypes(logEntries)
      expect(claimed.has("sync")).toBe(true)
      expect(claimed.has("agent")).toBe(true)
      expect(claimed.has("pipeline")).toBe(false)
      expect(claimed.has("projection")).toBe(false)
      expect(logEntries).toContainEqual({ type: "storage:close" })
      expect(logEntries).toContainEqual({ type: "lake-storage:close" })
    },
    WORKER_TIMEOUT_MS
  )

  test.concurrent(
    "exits 0 cleanly on --idle-timeout while skipping unsized kinds for --size large",
    async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-idle-"))
      const logPath = join(tempDir, "operations.log")
      try {
        const result = await runCliToCompletion({
          cmd: [
            "bun",
            cliEntry,
            "serve",
            "worker",
            "--class",
            "compute",
            "--size",
            "large",
            "--concurrency",
            "1",
            "--idle-timeout",
            "150ms",
            "--entry",
            fixtureEntry("worker-group"),
          ],
          cwd: repoRoot,
          env: { SIXB_CLI_TEST_LOG: logPath },
          timeoutMs: FAST_CLI_TIMEOUT_MS,
        })

        expect(result.exitCode).toBe(0)
        const logEntries = await readLogEntries(logPath)
        const claimed = claimedWorkerTypes(logEntries)
        expect(claimed.has("sync")).toBe(true)
        expect(claimed.has("pipeline")).toBe(true)
        // Projections are unsized (small), so a --size large worker skips polling them.
        expect(claimed.has("projection")).toBe(false)
        expect(logEntries).toContainEqual({ type: "storage:close" })
        expect(logEntries).toContainEqual({ type: "lake-storage:close" })
      } finally {
        await rm(tempDir, { recursive: true, force: true })
      }
    },
    WORKER_TIMEOUT_MS
  )
})
