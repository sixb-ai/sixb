import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { readLogEntries, startRoleUntilReadyThenStop } from "./shared/cli-process"

// These boot worker processes and wait for them to start, so they live as e2e
// tests: `bun test` skips `*.e2e.ts`, keeping them out of the heavily parallel
// unit run where subprocess cold-starts get starved.

const repoRoot = resolve(import.meta.dir, "..", "..", "..")
const cliEntry = resolve(import.meta.dir, "..", "src", "index.ts")

function fixtureEntry(name: string): string {
  return resolve(import.meta.dir, "fixtures", name, "sixb.config.ts")
}

const ROLE_TIMEOUT_MS = 30_000
const CLAIM_TIMEOUT_MS = 10_000

/**
 * Starts the role, waits until each expected worker type has looked for work, then stops it. A
 * worker claims as it starts, before the role reports ready, so the set of types that claimed is
 * final by then: a type missing from it was never started.
 */
async function startThenStop(
  args: readonly string[],
  fixture: string,
  expectedClaims: readonly string[]
) {
  const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-wg-"))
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
        "http://localhost:3002",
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

// Each test runs its own process with its own log, so they run together.
describe("the background roles (e2e)", () => {
  test.concurrent(
    "sixb serve worker starts everything but the agents",
    async () => {
      const everything = ["sync", "pipeline", "projection"]
      const { ready, logEntries } = await startThenStop(["worker"], "background-work", everything)

      expect(ready).toBe(true)
      expect([...claimedWorkerTypes(logEntries)].sort()).toEqual([...everything].sort())
      // Brings the storage schema up to date at startup, like every other role that reads
      // or writes through it.
      expect(logEntries).toContainEqual({ type: "storage:migrate" })
      // Every worker in one process must not make that process attach the lake catalog at boot,
      // which is what made starting every role at once stampede a shared DuckLake.
      expect(logEntries.some((entry) => entry.type === "lake:assert")).toBe(false)
      // Clean shutdown closes storage and lake storage.
      expect(logEntries).toContainEqual({ type: "storage:close" })
      expect(logEntries).toContainEqual({ type: "lake-storage:close" })
    },
    ROLE_TIMEOUT_MS
  )

  test.concurrent(
    "sixb serve agents starts the agents alone",
    async () => {
      const { ready, logEntries } = await startThenStop(["agents"], "background-work", ["agent"])

      expect(ready).toBe(true)
      expect([...claimedWorkerTypes(logEntries)]).toEqual(["agent"])
      expect(logEntries).toContainEqual({ type: "storage:close" })
    },
    ROLE_TIMEOUT_MS
  )

  // A deployment starts it before it knows, and starts again what ends. Reproduce: return early
  // from runAgents in a project without agents.
  test.concurrent(
    "sixb serve agents stays up in a project without agents",
    async () => {
      const { ready, exitCode } = await startThenStop(["agents"], "prod-roles", [])

      expect({ ready, exitCode }).toEqual({ ready: true, exitCode: 0 })
    },
    ROLE_TIMEOUT_MS
  )
})
