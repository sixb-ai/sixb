import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runCheck } from "../src/commands/check"
import { lakeFixture } from "./fixtures/lake-project/sixb.config"
import { runCliToCompletion } from "./shared/cli-process"
import { runInProcess } from "./shared/in-process"

function fixtureEntry(name: string): string {
  return resolve(import.meta.dir, "fixtures", name, "sixb.config.ts")
}

afterEach(() => {
  lakeFixture.unansweredRequest = false
  lakeFixture.stalledIngest = false
  lakeFixture.lostRuns = false
  lakeFixture.events = []
})

function check(fixture: string, env: Record<string, string> = {}) {
  return runInProcess(() => {
    Object.assign(process.env, env)
    return runCheck({ entry: fixtureEntry(fixture) })
  })
}

describe("sixb check", () => {
  test("passes for a valid project", async () => {
    const result = await check("valid-project")

    expect(result.exitCode).toBe(0)
    expect(result.output).toMatch(/✓ \S+ is healthy/)
    expect(result.output).toContain("Project")
    expect(result.output).toMatch(/✓ Markings/)
    expect(result.output).not.toContain("validation error(s)")
    expect(result.stderr).toBe("")
  })

  test("reports an invalid Agent Skill before a deploy", async () => {
    // Skills used to be read only when the agent worker started, so `sixb check` passed.
    const result = await check("invalid-skill-project")

    expect(String(result.error)).toContain("[Sixb] Agent Skill 'skills/acme-style'")
  })

  test("fails the command when a provider probe fails", async () => {
    // The old command exited 0 for everything but an empty ontology, because its four
    // provider rows were one hardcoded `{ ok: true }`. That made it useless as a deploy
    // gate: a missing database passed.
    const result = await check("unreachable-storage")

    expect(result.exitCode).toBe(1)
    expect(result.output).toMatch(/✕ \S+ has issues/)
    expect(result.output).toContain("UnreachableStorage")
  })

  // Reproduce: drop `markings` from the failed checks in commands/check.tsx; this exits 0.
  test("fails the command when a SQL step gives a projected column undeclared markings", async () => {
    const result = await check("misdeclared-markings-project")

    expect(result.exitCode).toBe(1)
    expect(result.output).toMatch(/✕ \S+ has issues/)
    expect(result.output).toContain("Markings")
    expect(result.output.replace(/[\s│]+/g, " ")).toContain(
      "property 'Invoice.title' is projected from column 'invoices.title', which carries [financial] from 'raw_invoices.amount' through step 'invoices/normalize-invoices'."
    )
  })

  // No process can tell what the others run, so storage is what notices a deployment without a
  // worker. Reproduce: drop `lakeWorkerWarnings` from
  // commands/check.ts.
  test("warns when requests for lake cleanup go unanswered", async () => {
    lakeFixture.unansweredRequest = true

    const result = await check("lake-project")

    expect(result.output).toContain("no worker has run it")
    expect(result.exitCode).toBe(0)
  })

  // A project on `sixb serve web` with no worker. Reproduce: drop `stalledIngestDatasets` from
  // commands/check.ts.
  test("names the datasets whose ingested changes nothing writes", async () => {
    lakeFixture.stalledIngest = true

    const result = await check("lake-project")

    expect(result.output.replace(/[\s│]+/g, " ")).toContain(
      "Ingested changes wait and nothing writes them, in raw.things."
    )
    expect(result.exitCode).toBe(0)
  })

  // Renaming a group leaves the objects that name it behind, and no failure says so. Reproduce: drop
  // `groupWarnings` from commands/check.ts.
  test("names the objects left with a group the code does not define", async () => {
    const result = await check("removed-group-project")
    const output = result.output.replace(/[\s│]+/g, " ")

    expect(output).toContain(
      "Ticket.team: 2 objects name group 'field', which the project does not define."
    )
    expect(output).toContain("Ticket.sharedWith: 1 object names group 'field'")
    expect(output).not.toContain("group 'support'")
    expect(result.exitCode).toBe(0)
  })

  // What an upgrade picks up. Reproduce: drop `lostRunWarnings` from commands/check.ts.
  test("counts the runs the orchestrator will end", async () => {
    lakeFixture.lostRuns = true

    const output = (await check("lake-project")).output.replace(/[\s│]+/g, " ")

    // Of a run lost for an hour and one lost for a week, only the second ends; a claim takes the
    // first.
    expect(output).toContain("1 sync run(s) are too old to go on and will end cancelled.")
  })

  test("says nothing about lake cleanup when nothing asks for it", async () => {
    const result = await check("lake-project")

    expect(result.output).toMatch(/✓ \S+ is healthy/)
    expect(result.output).not.toContain("no worker has run it")
  })

  // A deploy asks, to start no process for what the project has not. Reproduce: drop
  // `writeNeededServices` from commands/check.ts.
  test("writes which services the project needs where a deploy asks for it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sixb-check-needed-"))
    const path = join(dir, ".sixb", "needed-services.json")

    try {
      await check("lake-project", { SIXB_NEEDED_SERVICES: path })
      expect(await Bun.file(path).json()).toEqual({ agents: false })

      await check("background-work", { SIXB_NEEDED_SERVICES: path })
      expect(await Bun.file(path).json()).toEqual({ agents: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // The process boundary: a deploy gated on `sixb check` needs the process to end. This fixture's
  // client keeps a handle open after it reports itself closed, so only the command's final
  // `process.exit` ends it. Reproduce: remove that `process.exit` from commands/check.tsx and
  // this times out.
  test("exits when a provider keeps the process open after closing", async () => {
    const result = await runCliToCompletion({
      cmd: [
        "bun",
        resolve(import.meta.dir, "..", "src", "index.ts"),
        "check",
        "--entry",
        fixtureEntry("retrying-handle-project"),
      ],
      cwd: resolve(import.meta.dir, "..", "..", ".."),
      timeoutMs: 10_000,
    })

    expect(result.exitCode).toBe(0)
  }, 15_000)
})
