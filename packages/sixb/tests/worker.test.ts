import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runAgents } from "../src/commands/agents"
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

// The long-running "starts what the project needs" cases live in background-roles.e2e.ts.
describe("sixb serve agents and sixb serve worker", () => {
  // Rejected before the runtime loads: valid-project uses in-memory storage, so validating after
  // loading would end in that refusal and `process.exit(1)` instead of this error.
  test.each([
    ["the worker", () => runWorker({ entry: validProject, concurrency: ["sync=0"] })],
    ["agents", () => runAgents({ entry: validProject, concurrency: "0" })],
  ])("reject an invalid concurrency of %s before loading the runtime", async (_role, run) => {
    const result = await runInProcess(run)

    expect(result.exitCode).toBeUndefined()
    expect(String(result.error)).toContain("Invalid worker concurrency '0'")
  })

  test.each([
    ["worker", () => runWorker({ entry: validProject })],
    ["agents", () => runAgents({ entry: validProject })],
  ])("refuse in-memory storage in %s", async (role, run) => {
    const result = await runInProcess(run)

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain(`sixb serve ${role}`)
    expect(result.output).toContain("requires a storage provider")
  })

  // The fixture has a language model and sandboxes, so its agents and its render worker both need
  // the API's origin. The refusal is right; running a schema change first was not. Reproduce: move
  // `prepare` after `migrateStorageForRole` in lib/background-role.ts.
  test.each([
    ["worker", "render requires --public-origin", runWorker],
    ["agents", "Agents call the API from their sandboxes", runAgents],
  ])(
    "refuse without migrating, so a bad %s command leaves no schema behind",
    async (_role, message, run) => {
      const logPath = await tempLogPath()

      const result = await runInProcess(() => {
        process.env.SIXB_CLI_TEST_LOG = logPath
        delete process.env.SIXB_PUBLIC_ORIGIN
        return run({ entry: fixtureEntry("background-work") })
      })

      expect(result.exitCode).toBe(1)
      // One line: the panel wraps at the terminal width and draws a border.
      expect(result.output.replace(/[\u2500-\u257f\s]+/g, " ")).toContain(message)
      const logEntries = await readLogEntries(logPath)
      expect(logEntries.some((entry) => entry.type === "storage:migrate")).toBe(false)
    }
  )

  // The process boundary: a startup failure has to end the process with a non-zero code after
  // closing what it opened, not leave it running.
  test("exit 1 and close the providers when startup fails after loading the runtime", async () => {
    const logPath = await tempLogPath()
    const result = await runCliToCompletion({
      cmd: [
        "bun",
        resolve(import.meta.dir, "..", "src", "index.ts"),
        "serve",
        "worker",
        "--entry",
        fixtureEntry("background-work"),
      ],
      cwd: resolve(import.meta.dir, "..", "..", ".."),
      env: { SIXB_CLI_TEST_LOG: logPath, SIXB_PUBLIC_ORIGIN: "" },
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("render requires --public-origin")
    expect(result.stderr).toBe("")
    const logEntries = await readLogEntries(logPath)
    expect(logEntries).toContainEqual({ type: "storage:close" })
    expect(logEntries).toContainEqual({ type: "lake-storage:close" })
  })
})
