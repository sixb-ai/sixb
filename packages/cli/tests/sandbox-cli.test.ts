import { describe, expect, spyOn, test } from "bun:test"
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import manifest from "../package.json"
import {
  type CliResult,
  runSandboxCliContractSuite,
  runSandboxCliProcessSmoke,
} from "./sandbox-cli-contract"

const launcherPath = resolve(import.meta.dir, "..", "src", "bin", "sixb")
const artifactPath = resolve(import.meta.dir, "..", "src", "generated", "sixb.mjs")
const GENERATOR_CHECK_TIMEOUT_MS = 10_000
/** In the installed package, beside its manifest; the bundle alone prints its contract's version. */
const VERSION = `sixb v${manifest.version}`
const BUNDLE_VERSION = "sixb CLI 1"
const LAUNCH_TIMEOUT_MS = 5_000

runSandboxCliContractSuite({
  name: "generated artifact",
  version: VERSION,
  runtime: "bun",
  run: runArtifactInProcess,
})

describe("Sixb sandbox CLI generated artifact process boundary", () => {
  runSandboxCliProcessSmoke({
    runtime: "bun",
    command: [process.execPath, artifactPath],
    version: VERSION,
  })
  runSandboxCliProcessSmoke({ runtime: "node", command: ["node", artifactPath], version: VERSION })
  // A sandbox that adds the run token outside its commands gives them a `unix:` address.
  runSandboxCliProcessSmoke({
    runtime: "bun",
    command: [process.execPath, artifactPath],
    version: VERSION,
    overUnixSocket: true,
  })
  runSandboxCliProcessSmoke({
    runtime: "node",
    command: ["node", artifactPath],
    version: VERSION,
    overUnixSocket: true,
  })
})

let invocation = 0

/**
 * Runs the generated artifact in this process as `bun sixb.mjs <args>` would: each call imports a
 * fresh module instance, whose top level reads argv and env, writes stdout and stderr, and sets
 * the exit code. Calls must not overlap.
 */
async function runArtifactInProcess(
  args: readonly string[],
  env: Readonly<Record<string, string>>
): Promise<CliResult> {
  const stdout: string[] = []
  const stderr: string[] = []
  const capture = (into: string[]) => (chunk: string | Uint8Array) => {
    into.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
    return true
  }
  const argv = process.argv
  const exitCode = process.exitCode
  const previousEnv = Object.keys(env).map((key) => [key, process.env[key]] as const)
  const stdoutSpy = spyOn(process.stdout, "write").mockImplementation(capture(stdout))
  const stderrSpy = spyOn(process.stderr, "write").mockImplementation(capture(stderr))
  process.argv = [process.execPath, artifactPath, ...args]
  process.exitCode = 0
  Object.assign(process.env, env)
  try {
    invocation += 1
    await import(`${artifactPath}?invocation=${invocation}`)
    return { exitCode: Number(process.exitCode), stdout: stdout.join(""), stderr: stderr.join("") }
  } finally {
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
    process.argv = argv
    process.exitCode = exitCode
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe("Sixb sandbox CLI generated artifact", () => {
  test(
    "is current and has no workspace or third-party runtime imports",
    async () => {
      const check = Bun.spawn({
        cmd: [process.execPath, "./scripts/generate-cli.ts", "--check"],
        cwd: resolve(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      })
      let timedOut = false
      const killTimer = setTimeout(() => {
        timedOut = true
        check.kill("SIGKILL")
      }, GENERATOR_CHECK_TIMEOUT_MS)
      try {
        const [exitCode, stdout, stderr] = await Promise.all([
          check.exited,
          new Response(check.stdout).text(),
          new Response(check.stderr).text(),
        ])
        if (timedOut) {
          throw new Error(
            `Sandbox CLI generation exceeded ${GENERATOR_CHECK_TIMEOUT_MS}ms and was killed.`
          )
        }
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
        expect(stdout).toContain("Generated CLI is current")

        const artifact = await readFile(artifactPath, "utf8")
        expect(artifact).not.toMatch(/from\s+["']@sixb\//)
        expect(artifact).not.toMatch(/from\s+["']ai(?:\/|["'])/)
        expect(artifact).not.toContain("curl")
        expect(artifact).not.toContain("jq")
        // One bundle serves people and agents alike, sign-in, terminal tables, branches and the
        // check of what they publish included, at about 350 KB. The bound catches a dependency
        // inlined by mistake, which costs tens of KB at once, rather than the steady growth of
        // commands.
        expect(Buffer.byteLength(artifact)).toBeLessThan(370_000)
      } finally {
        clearTimeout(killTimer)
      }
    },
    GENERATOR_CHECK_TIMEOUT_MS + 5_000
  )

  // Reproduce: read `$0`'s folder in src/bin/sixb again, not the linked file's; a global install,
  // which links the launcher from a bin folder, then finds no artifact.
  test("launcher runs from a symlink, as a global install links it", async () => {
    // Its real path: a relative link resolves from there, and macOS's temp folder is itself a link.
    const tempDir = await realpath(await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-linked-")))
    try {
      // Relative, as Bun and npm link global bins.
      await mkdir(join(tempDir, "bin"))
      await symlink(relative(join(tempDir, "bin"), launcherPath), join(tempDir, "bin", "sixb"))
      const linked = await launch(join(tempDir, "bin", "sixb"), tempDir, ["--version"])
      expect(linked).toEqual({ exitCode: 0, stdout: `${VERSION}\n`, stderr: "" })
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test("launcher falls back to Node and reports a stable error when neither runtime exists", async () => {
    const nodePath = Bun.which("node")
    const shPath = Bun.which("sh")
    const dirnamePath = Bun.which("dirname")
    const readlinkPath = Bun.which("readlink")
    if (!nodePath || !shPath || !dirnamePath || !readlinkPath) {
      throw new Error("Expected host runtime tools.")
    }
    const tempDir = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-launcher-"))
    try {
      await Promise.all([
        symlink(nodePath, join(tempDir, "node")),
        symlink(shPath, join(tempDir, "sh")),
        symlink(dirnamePath, join(tempDir, "dirname")),
        symlink(readlinkPath, join(tempDir, "readlink")),
      ])
      const nodeFallback = await launch(launcherPath, tempDir, ["--version"], tempDir)
      expect(nodeFallback.exitCode).toBe(0)
      expect(nodeFallback.stdout).toBe(`${VERSION}\n`)
      expect(nodeFallback.stderr).toBe("")

      await rm(join(tempDir, "node"))
      const unavailable = await launch(launcherPath, tempDir, ["--version"], tempDir)
      expect(unavailable.exitCode).toBe(2)
      expect(unavailable.stdout).toBe("")
      expect(JSON.parse(unavailable.stderr)).toEqual({
        error: {
          code: "runtime_unavailable",
          message: "The Sixb CLI requires Bun or Node.js.",
        },
      })

      // A launcher with no artifact beside it.
      await copyFile(launcherPath, join(tempDir, "sixb"))
      await chmod(join(tempDir, "sixb"), 0o755)
      const missingArtifact = await launch(join(tempDir, "sixb"), tempDir, ["--version"], tempDir)
      expect(missingArtifact.exitCode).toBe(2)
      expect(missingArtifact.stdout).toBe("")
      expect(JSON.parse(missingArtifact.stderr)).toEqual({
        error: {
          code: "runtime_unavailable",
          message: "The Sixb CLI artifact is missing.",
        },
      })
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})

describe("Sixb CLI project delegation", () => {
  // Guard proof: drop the `findProjectSixb` handoff from src/main.ts; `dev`, `env`, `check` and
  // `help dev` stop reaching the project's `sixb`.
  test("hands project commands to the project's sixb and runs API commands itself", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-project-"))
    try {
      await installProjectSixb(
        join(tempDir, "project"),
        'console.log(["project", ...process.argv.slice(2)].join("\\n"))\n'
      )
      await mkdir(join(tempDir, "project", "app"), { recursive: true })
      await mkdir(join(tempDir, "elsewhere"), { recursive: true })
      await mkdir(join(tempDir, "uninstalled"), { recursive: true })
      await writeFile(join(tempDir, "uninstalled", "sixb.config.ts"), "export const sixb = {}\n")
      const installed = await installCli(tempDir)

      // What the agent's preflight reads in a sandbox.
      const version = await launch(installed, join(tempDir, "elsewhere"), ["--version"])
      expect(version.stdout).toBe(`${BUNDLE_VERSION}\n`)

      const run = (cwd: string, args: readonly string[]) =>
        launch(installed, join(tempDir, cwd), args)

      // API and auth commands stay in `sixb` even inside a Sixb project.
      for (const args of [
        ["--help"],
        ["--version"],
        ["project", "--help"],
        ["objects", "--help"],
        ["tokens", "--help"],
        ["login", "--help"],
      ]) {
        const res = await run("project/app", args)
        expect(res.exitCode, res.stderr).toBe(0)
        expect(res.stdout).not.toStartWith("project\n")
      }

      // People's help, not the agent's: print renderAgentCliCatalog() for `sixb --help` in
      // src/main.ts and signing in goes missing.
      expect((await run("project/app", ["--help"])).stdout).toContain("sixb login <api-url>")

      // Project commands resolve from a subdirectory and hand args unchanged to the project's copy.
      expect((await run("project/app", ["dev"])).stdout.trimEnd().split("\n")).toEqual([
        "project",
        "dev",
      ])
      expect(
        (await run("project/app", ["env", "set", "NAME", "a b"])).stdout.trimEnd().split("\n")
      ).toEqual(["project", "env", "set", "NAME", "a b"])
      expect((await run("project", ["check"])).stdout.trimEnd().split("\n")).toEqual([
        "project",
        "check",
      ])
      // A project command's help is the project's to give.
      expect((await run("project", ["help", "dev"])).stdout.trimEnd().split("\n")).toEqual([
        "project",
        "help",
        "dev",
      ])
      expect(
        (await run("project", ["--profile", "p", "dev"])).stdout.trimEnd().split("\n")
      ).toEqual(["project", "--profile", "p", "dev"])

      // Outside a project, a project command says where it runs.
      const outside = await run("elsewhere", ["dev"])
      expect(outside.exitCode).toBe(2)
      expect(JSON.parse(outside.stderr).error.message).toBe(
        "'sixb dev' runs in a Sixb project, and there is none here."
      )

      // In a project that hasn't installed sixb, it says how to.
      const uninstalled = await run("uninstalled", ["dev"])
      expect(uninstalled.exitCode).toBe(2)
      expect(JSON.parse(uninstalled.stderr).error.message).toBe(
        "This project has no sixb installed, which runs 'sixb dev'."
      )
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  // Reproduce: spawn the entry in runProjectSixb (src/project.ts) instead of importing it; its pid
  // is then another, and the SIGTERM ends the CLI while the project's sixb runs on.
  test("runs the project's sixb in its own process: one signal reaches it, and its exit code stands", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-signal-"))
    try {
      await installProjectSixb(
        join(tempDir, "project"),
        [
          'process.on("SIGTERM", () => process.exit(7))',
          'console.log(["ready", process.pid, process.argv[1] === import.meta.path].join(" "))',
          "setInterval(() => {}, 1000)",
        ].join("\n")
      )
      const child = Bun.spawn({
        cmd: [await installCli(tempDir), "dev"],
        cwd: join(tempDir, "project"),
        env: { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const killTimer = setTimeout(() => child.kill("SIGKILL"), LAUNCH_TIMEOUT_MS)
      try {
        // Read on until it says so: a pipe may hand over an empty chunk first.
        const reader = child.stdout.getReader()
        const decoder = new TextDecoder()
        let output = ""
        while (!output.includes("\n")) {
          const { value, done } = await reader.read()
          if (done) break
          output += decoder.decode(value, { stream: true })
        }
        if (!output.includes("ready")) {
          throw new Error(
            `The project's sixb never started: ${await new Response(child.stderr).text()}`
          )
        }
        // Its own path, too: `dev` restarts itself by it.
        expect(output).toBe(`ready ${child.pid} true\n`)

        child.kill("SIGTERM")
        expect(await child.exited).toBe(7)
      } finally {
        clearTimeout(killTimer)
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  // Reproduce: resolve `@sixb/sixb/command` from `cwd` in findProjectSixb (src/project.ts) without
  // first finding `node_modules/@sixb/sixb`; Bun then asks the registry for it, and would run it.
  test("outside a project, asks no registry for sixb", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-no-install-"))
    const requested: string[] = []
    const registry = Bun.serve({
      port: 0,
      fetch(request) {
        requested.push(new URL(request.url).pathname)
        return new Response("{}", { status: 404 })
      },
    })
    try {
      const outside = await launch(await installCli(tempDir), tempDir, ["dev"], undefined, {
        BUN_CONFIG_REGISTRY: registry.url.href,
      })

      expect(outside.exitCode).toBe(2)
      expect(JSON.parse(outside.stderr).error.code).toBe("runtime_unavailable")
      expect(requested).toEqual([])
    } finally {
      registry.stop(true)
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  /** The CLI outside this repo, as a user installs it: inside, Bun resolves the workspace's sixb. */
  async function installCli(tempDir: string): Promise<string> {
    const installed = join(tempDir, "cli", "bin", "sixb")
    await mkdir(join(tempDir, "cli", "bin"), { recursive: true })
    await mkdir(join(tempDir, "cli", "lib"), { recursive: true })
    await copyFile(launcherPath, installed)
    await chmod(installed, 0o755)
    await copyFile(artifactPath, join(tempDir, "cli", "lib", "sixb.mjs"))
    return installed
  }

  /** A `sixb` in a project's node_modules, whose entry is TypeScript under `bun`, as published. */
  async function installProjectSixb(project: string, entry: string): Promise<void> {
    const projectSixb = join(project, "node_modules", "@sixb", "sixb")
    await mkdir(join(projectSixb, "src"), { recursive: true })
    await writeFile(
      join(projectSixb, "package.json"),
      JSON.stringify({ name: "@sixb/sixb", exports: { "./command": { bun: "./src/index.ts" } } })
    )
    await writeFile(join(projectSixb, "src", "index.ts"), entry)
  }
})

/** Runs the launcher, killed should it hang. */
async function launch(
  launcher: string,
  cwd: string,
  args: readonly string[],
  path = process.env.PATH ?? "",
  env: Readonly<Record<string, string>> = {}
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn({
    cmd: [launcher, ...args],
    cwd,
    env: { ...env, PATH: path },
    stdout: "pipe",
    stderr: "pipe",
  })
  const killTimer = setTimeout(() => child.kill("SIGKILL"), LAUNCH_TIMEOUT_MS)
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { exitCode, stdout, stderr }
  } finally {
    clearTimeout(killTimer)
  }
}
