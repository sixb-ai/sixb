import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runWorker } from "../src/commands/worker"
import { FAST_CLI_TIMEOUT_MS, readLogEntries, runCliToCompletion } from "./shared/cli-process"
import { runInProcess } from "./shared/in-process"

const validProject = fixtureEntry("valid-project")
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function fixtureEntry(name: string): string {
  return resolve(import.meta.dir, "fixtures", name, "sixb.config.ts")
}

async function tempLogPath(): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-worker-"))
  tempDirs.push(tempDir)
  return join(tempDir, "operations.log")
}

describe("sixb serve worker", () => {
  // Rejected before the runtime loads: valid-project uses in-memory storage, so validating after
  // loading would end in that refusal and `process.exit(1)` instead of this error.
  test.each([
    ["an unknown worker class", { workerClass: "heavy" }, "Unknown worker class 'heavy'"],
    ["an unknown worker kind", { kinds: "missing" }, "Unknown worker kind 'missing'"],
    ["the removed action worker", { kinds: "sync,action" }, "'action' is no longer a worker kind"],
    [
      "the branches controller",
      { kinds: "branches" },
      "Start preview branches with `sixb serve branches`",
    ],
    [
      "an ambiguous scalar concurrency under --class all",
      { concurrency: "4" },
      "--concurrency is ambiguous",
    ],
    [
      "an invalid concurrency",
      { workerClass: "compute", concurrency: "0" },
      "--concurrency must be a positive integer",
    ],
    ["an unknown size", { size: "huge" }, "Unknown worker size 'huge'"],
  ])("rejects %s before loading the runtime", async (_case, options, message) => {
    const result = await runInProcess(() => runWorker({ entry: validProject, ...options }))

    expect(result.exitCode).toBeUndefined()
    expect(String(result.error)).toContain(message)
  })

  test("refuses in-memory storage", async () => {
    const result = await runInProcess(() => runWorker({ entry: validProject, kinds: "workflow" }))

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("requires a storage provider")
    expect(result.output).toContain("InMemoryStorage")
  })

  test("refuses without migrating, so a bad command leaves no schema behind", async () => {
    const logPath = await tempLogPath()

    const result = await runInProcess(() => {
      process.env.SIXB_CLI_TEST_LOG = logPath
      delete process.env.SIXB_PUBLIC_ORIGIN
      return runWorker({ entry: fixtureEntry("worker-group") })
    })

    expect(result.exitCode).toBe(1)
    const output = result.output.replace(/[\u2500-\u257f\s]+/g, " ")
    expect(output).toContain("agent requires --public-origin")
    expect(output).toContain("render requires --public-origin")
    expect(output).toContain("4 that were ready (agent-jobs, sync, pipeline, projection)")
    expect(output).toContain("Try this")
    expect(output).toContain("sixb serve worker --kinds agent-jobs,sync,pipeline,projection")
    const logEntries = await readLogEntries(logPath)
    expect(logEntries.some((entry) => entry.type === "storage:migrate")).toBe(false)
  })

  // The process boundary: a startup failure has to end the process with a non-zero code after
  // closing what it opened, not leave it running.
  test("exits 1 and closes runtime providers when startup fails after loading the runtime", async () => {
    const logPath = await tempLogPath()
    const result = await runCliToCompletion({
      cmd: [
        "bun",
        resolve(import.meta.dir, "..", "src", "index.ts"),
        "serve",
        "worker",
        "--kinds",
        "projection",
        "--entry",
        fixtureEntry("prod-roles"),
      ],
      cwd: resolve(import.meta.dir, "..", "..", ".."),
      env: { SIXB_CLI_TEST_LOG: logPath },
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("No projection definitions are registered")
    expect(result.stderr).toBe("")
    const logEntries = await readLogEntries(logPath)
    expect(logEntries).toContainEqual({ type: "storage:close" })
    expect(logEntries).toContainEqual({ type: "lake-storage:close" })
  })
})
