import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runApiCommand } from "@sixb/cli"
import { PROJECT_COMMANDS as CLI_PROJECT_COMMANDS } from "../../cli/src/project"
import {
  type CliHelp,
  CliUsageError,
  PROJECT_COMMANDS,
  parseCliArgs,
  showsUsageHelp,
} from "../src/lib/command-line"
import { builtAppOutdir, hasBuiltApp, resolveProductionPaths } from "../src/lib/production"
import { renderHelp } from "../src/ui"
import { FAST_CLI_TIMEOUT_MS, runCliToCompletion } from "./shared/cli-process"
import { runInProcess } from "./shared/in-process"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** Runs `sixb` in its own process, from the repository root. */
function runCli(args: readonly string[]) {
  return runCliToCompletion({
    cmd: ["bun", resolve(import.meta.dir, "..", "src", "index.ts"), ...args],
    cwd: resolve(import.meta.dir, "..", "..", ".."),
    timeoutMs: FAST_CLI_TIMEOUT_MS,
  })
}

function helpFor(path: readonly string[]): CliHelp {
  const parsed = parseCliArgs([...path, "--help"])
  if (parsed.kind !== "help") throw new Error(`Expected help for 'sixb ${path.join(" ")}'.`)
  return parsed.help
}

function usageError(args: readonly string[]): CliUsageError {
  try {
    parseCliArgs(args)
  } catch (error) {
    if (error instanceof CliUsageError) return error
    throw error
  }
  throw new Error(`Expected 'sixb ${args.join(" ")}' to be a usage error.`)
}

describe("sixb command line", () => {
  // Reproduce: leave a project command, or `rejected` from `sixb lake`, out of
  // PROJECT_COMMANDS_HELP in @sixb/cli's metadata.ts.
  test("lists every project and API command in root help, and leaves options to each command", async () => {
    const help = await runInProcess(() => runApiCommand([]))
    // One line: the help pads each label to a column and wraps long summaries.
    const output = help.output.replace(/\s+/g, " ")

    // The root help is @sixb/cli's, so it must name every command this package adds, and each of
    // their subcommands: a production role by name, any other as `sixb <command> <subcommand>`.
    const listed = new Set(
      help.output.split("\n").flatMap((line) => {
        const [, command, subcommands] =
          /^\s*sixb ([a-z][\w-]*)(?: ([a-z][\w|-]*))?/.exec(line) ?? []
        if (!command) return []
        return [command, ...(subcommands?.split("|") ?? []).map((sub) => `${command} ${sub}`)]
      })
    )
    for (const command of PROJECT_COMMANDS) {
      expect(listed).toContain(command)
      const subcommands = helpFor([command]).commands.map(({ label }) => label.split(" ")[0])
      if (command === "serve") {
        expect(output).toContain(`Run all roles together, or one role: ${subcommands.join(", ")}`)
        continue
      }
      for (const subcommand of subcommands) expect(listed).toContain(`${command} ${subcommand}`)
    }
    for (const command of ["sixb login", "sixb objects", "sixb threads"]) {
      expect(output).toContain(command)
    }
    expect(output).not.toContain("--concurrency <value>")

    const worker = await runInProcess(() => renderHelp(helpFor(["serve", "worker"])))
    const workerOutput = worker.output.replace(/\s+/g, " ")
    expect(workerOutput).toContain("--concurrency <value>")
    expect(workerOutput).toContain("--subagent-concurrency-per-run <count>")
    expect(workerOutput).not.toContain("--type <type>")
    expect(workerOutput).not.toContain("--worker <type>")
  })

  // `@sixb/cli` can't import this package, so it keeps its own list to word an error by.
  test("has the project commands @sixb/cli names outside a project", () => {
    expect([...CLI_PROJECT_COMMANDS].sort()).toEqual([...PROJECT_COMMANDS].sort())
  })

  test("serves a command's own help without running it", () => {
    for (const group of ["db", "lake"]) {
      expect(parseCliArgs([group])).toMatchObject({ kind: "help", help: { path: [group] } })
    }
    for (const args of [
      ["serve", "web", "--help"],
      ["help", "serve", "web"],
    ]) {
      expect(parseCliArgs(args)).toMatchObject({
        kind: "help",
        help: { path: ["serve", "web"] },
      })
    }
  })

  test("renders a command's own help, not the root help", async () => {
    const serveHelp = parseCliArgs(["serve", "--help"])
    if (serveHelp.kind !== "help") throw new Error("Expected help.")

    const help = await runInProcess(() => renderHelp(serveHelp.help))

    expect(help.output).toContain("sixb serve [web|orchestrator|worker|branches] [options]")
    expect(help.output).not.toContain("Real-time digital twin framework")
  })

  test("parses bare `sixb serve` as the all-in-one production command", () => {
    expect(parseCliArgs(["serve"])).toMatchObject({ kind: "command", id: "serve", positionals: [] })
    expect(parseCliArgs(["serve", "worker"])).toMatchObject({
      kind: "command",
      id: "serve:worker",
      positionals: [],
    })
    expect(parseCliArgs(["serve", "branches"])).toMatchObject({
      kind: "command",
      id: "serve:branches",
      positionals: [],
    })
  })

  test.each([
    // Removed commands stay removed.
    [["start"], "Unknown command 'start'"],
    [["auth", "status"], "Unknown command 'auth'"],
    [["create", "my-project"], "Unknown command 'create'"],
    [["check", "--unknown-option"], "Unknown option '--unknown-option'"],
    [["serve", "worker-group"], "Unknown serve command 'worker-group'"],
    [["serve", "worker", "--type", "pipeline"], "Unknown option '--type'"],
    [["serve", "worker", "--concurrency"], "--concurrency requires a value"],
    [["serve", "worker", "sync"], "Invalid arguments for 'serve worker'"],
  ])("rejects %j before running a command", (args, message) => {
    const error = usageError(args)

    expect(error.exitCode).toBe(2)
    expect(error.message).toContain(message)
  })

  test("shows the unified worker options on help", () => {
    const parsed = parseCliArgs(["serve", "worker", "--help"])
    expect(parsed.kind).toBe("help")
    if (parsed.kind !== "help") return
    expect(parsed.help.usage).toBe("sixb serve worker [options]")
  })

  test("keeps the whole value of an equals-form option", () => {
    // Splitting on every `=` truncates this to 3, which passes validation and starts the worker.
    expect(
      parseCliArgs(["serve", "worker", "--class", "compute", "--concurrency=3=4"])
    ).toMatchObject({
      options: { concurrency: "3=4" },
    })
  })

  // The process boundary: scripts read the error from stderr and the exit code.
  test.concurrent("emits structured errors when a management command requests JSON", async () => {
    const result = await runCli(["deploy", "status", "--unknown-option", "--json"])

    expect(result.exitCode).toBe(2)
    expect(result.stdout).toBe("")
    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "invalid_arguments",
        message: "Unknown option '--unknown-option' for 'deploy status'.",
        hint: "sixb deploy status",
      },
    })
  })

  // Reproduce: give `unknownCommand` (src/lib/command-line.ts) a help; the error then carries a
  // usage `hint`, and the JSON no longer matches.
  test.concurrent.each([
    [["bogus"], "Unknown command 'bogus'. Run 'sixb --help'."],
    [["help", "bogus"], "Unknown command 'bogus'. Run 'sixb --help'."],
    [["--bogus"], "Unknown option '--bogus'. Run 'sixb --help'."],
    [["version", "extra"], "version accepts no arguments."],
  ])("reports %j as @sixb/cli does, JSON where a program reads", async (args, message) => {
    const result = await runCli(args)

    expect(result).toMatchObject({ exitCode: 2, stdout: "" })
    expect(JSON.parse(result.stderr)).toEqual({ error: { code: "invalid_arguments", message } })
  })

  // Reproduce: in index.ts's catch, render the help for every CliUsageError that has one; a
  // program reading stderr then gets the usage screen on stdout and nothing to parse.
  test.concurrent.each([
    [["dev", "--bogus"], "Unknown option '--bogus' for 'dev'.", "sixb dev"],
    [["build", "--watch", "--json"], "Unknown option '--watch' for 'build'.", "sixb build"],
  ])("reports wrong input to %j as JSON, with the command's usage", async (args, message, hint) => {
    const result = await runCli(args)

    expect(result).toMatchObject({ exitCode: 2, stdout: "" })
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "invalid_arguments", message, hint },
    })
  })

  // Reproduce: drop `--help` from the help branch of parseCliArgs; `--help dev` fails.
  test.concurrent("reads --help dev as help dev", async () => {
    const help = await runCli(["--help", "dev"])
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain("sixb dev")

    const login = await runCli(["help", "login"])
    expect(login.exitCode).toBe(0)
    expect(login.stdout).toContain("sixb login <api-url>")
  })

  // Reproduce: drop `version` from parseCliArgs; `sixb version` reads as an unknown command.
  test.concurrent("prints its version for --version, -v and version", async () => {
    for (const flag of ["--version", "-v", "version"]) {
      const result = await runCli([flag])
      expect(result.exitCode, flag).toBe(0)
      expect(result.stdout).toMatch(/^sixb v\d+\.\d+\.\d+/)
    }
  })

  // Reproduce: return true from showsUsageHelp (src/lib/command-line.ts) whenever the error has a
  // help; a program then reads a usage screen instead of JSON.
  test("shows wrong input as help only to a person at a terminal", () => {
    const error = usageError(["dev", "--bogus"])
    const terminal = { isTTY: true, env: {} }

    expect(showsUsageHelp(error, ["dev", "--bogus"], terminal)).toBe(true)
    expect(showsUsageHelp(error, ["dev", "--bogus"], { ...terminal, isTTY: false })).toBe(false)
    expect(showsUsageHelp(error, ["dev", "--bogus", "--json"], terminal)).toBe(false)
    expect(
      showsUsageHelp(error, ["dev", "--bogus"], { ...terminal, env: { SIXB_OUTPUT: "json" } })
    ).toBe(false)
    expect(showsUsageHelp(usageError(["bogus"]), ["bogus"], terminal)).toBe(false)
  })

  // What that person sees.
  test("prints a usage error above the command's help", async () => {
    const { help, message } = usageError(["check", "--unknown-option"])
    if (!help) throw new Error("Expected the help of 'sixb check'.")
    const { output } = await runInProcess(() => renderHelp(help, message))

    expect(output).toContain("Unknown option '--unknown-option' for 'check'.")
    expect(output).toContain("sixb check")
  })

  // Reproduce: pass `concurrency: undefined` to runWorker in src/index.ts, or skip
  // `renderCliError` in its catch.
  test.concurrent("hands a command its flags, and prints the failure it throws", async () => {
    const entry = resolve(import.meta.dir, "fixtures", "valid-project", "sixb.config.ts")
    const result = await runCli([
      "serve",
      "worker",
      "--class",
      "compute",
      "--entry",
      entry,
      "--concurrency=3=4",
    ])

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("--concurrency must be a positive integer, received '3=4'")
    expect(result.stderr).toBe("")
  })
})

describe("production asset paths", () => {
  test("requires both ordinary and shared shells for a built custom app", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-production-app-"))
    tempDirs.push(tempDir)

    expect(await hasBuiltApp(tempDir)).toBe(false)
    await writeFile(join(tempDir, "index.html"), "ordinary")
    expect(await hasBuiltApp(tempDir)).toBe(false)
    await writeFile(join(tempDir, "shared-index.html"), "shared")
    expect(await hasBuiltApp(tempDir)).toBe(true)
  })

  test("resolves default .sixb/dist assets from the source project root", async () => {
    const projectRoot = resolve(import.meta.dir, "fixtures", "valid-project")
    const paths = await resolveProductionPaths(join(projectRoot, ".sixb", "dist", "sixb.config.js"))

    expect(paths.projectRoot).toBe(projectRoot)
    expect(paths.buildOutdir).toBe(join(projectRoot, ".sixb", "dist"))
    expect(builtAppOutdir(paths.buildOutdir)).toBe(join(projectRoot, ".sixb", "dist", "app"))
  })

  test("resolves custom build assets next to the built entry", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-production-"))
    tempDirs.push(tempDir)
    const outdir = join(tempDir, "dist")
    await mkdir(join(outdir, "app"), { recursive: true })

    const paths = await resolveProductionPaths(join(outdir, "sixb.config.js"))

    expect(paths.projectRoot).toBe(outdir)
    expect(paths.buildOutdir).toBe(outdir)
    expect(builtAppOutdir(paths.buildOutdir)).toBe(join(outdir, "app"))
  })
})
