import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { DeployConfig, DeployRelease, DeployTarget } from "@sixb/core/deploy"
import { ACTION_RUN_DRAIN_TIMEOUT_MS } from "@sixb/core/internal/actions"
import {
  runDeploy,
  runDeployCheck,
  runDeployControl,
  runDeployLogs,
  runDeployStatus,
} from "../src/commands/deploy"
import { parseCliArgs } from "../src/lib/command-line"
import { buildDeployRelease, deployPublicOrigins, workerChecks } from "../src/lib/deploy-release"
import { packSource, resolveBunVersion } from "../src/lib/deploy-source"
import type { ProductionRole } from "../src/lib/production-roles"
import { FAST_CLI_TIMEOUT_MS, runCliToCompletion } from "./shared/cli-process"
import { runInProcess } from "./shared/in-process"

const fixtureProject = resolve(import.meta.dir, "fixtures", "deploy-project")

const ports = { web: 3001 } as const

const target: DeployTarget = {
  kind: "test",
  location: "sixb@test-server",
  listenAddress: (service) => ({ host: "127.0.0.1", port: ports[service] }),
  deploy: async () => {},
  status: async () => ({ release: null, running: false, processes: [] }),
  logs: async () => {},
  control: async () => {},
  check: async () => [],
}

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sixb-deploy-"))
  tempDirs.push(dir)
  return dir
}

function release(overrides: Partial<DeployConfig> = {}): DeployRelease {
  return buildDeployRelease(
    { name: "northline", domain: "example.com", target, ...overrides },
    { bunVersion: "1.4.2" }
  )
}

function lakeRetentionDetails(services: DeployConfig["services"]): readonly string[] {
  return workerChecks({ name: "northline", target, services })
    .filter((check) => check.id === "lake-retention")
    .map((check) => check.detail)
}

function service(built: DeployRelease, name: string) {
  const found = built.services.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`No ${name} service in the release.`)
  return found
}

function commandLine(built: DeployRelease, name: string): string {
  const { command } = service(built, name)
  return [command.program, ...command.args].join(" ")
}

// Commits name an author without a `git config` call per repository.
const gitIdentity = {
  GIT_AUTHOR_NAME: "Dev",
  GIT_AUTHOR_EMAIL: "dev@example.com",
  GIT_COMMITTER_NAME: "Dev",
  GIT_COMMITTER_EMAIL: "dev@example.com",
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", "-c", "protocol.file.allow=always", ...args], {
    cwd,
    env: { ...process.env, ...gitIdentity },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`)
  return stdout.trim()
}

/** A repository with its files committed, as a deploy expects. */
async function repository(files: Record<string, string>, root?: string): Promise<string> {
  root ??= await tempDir()
  await git(root, "init", "--quiet", "--initial-branch=main")
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true })
    await writeFile(join(root, path), content)
  }
  await git(root, "add", ".")
  await git(root, "commit", "--quiet", "-m", "init")
  return root
}

/** Lists the files in a tar stream. */
async function listArchive(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const tar = Bun.spawn(["tar", "-t", "-f", "-"], { stdin: new Response(stream), stdout: "pipe" })
  return (await new Response(tar.stdout).text())
    .split("\n")
    .filter((line) => line && !line.endsWith("/"))
    .sort()
}

describe("deploy release", () => {
  test("runs every Sixb service by default", () => {
    const built = release()

    expect(built.services.map((entry) => [entry.name, entry.kind])).toEqual([
      ["web", "http"],
      ["orchestrator", "singleton"],
      ["workers", "workers"],
    ])
    expect(built.bunVersion).toBe("1.4.2")
    expect(commandLine(built, "web")).toBe(
      "sixb serve web --host 127.0.0.1 --port 3001 --no-migrate"
    )
    expect(service(built, "web").http?.readinessPath).toBe("/ready")
    expect(commandLine(built, "orchestrator")).toBe("sixb serve orchestrator --no-migrate")
    expect(commandLine(built, "workers")).toBe("sixb serve worker-group --no-migrate")
    // No `env` step: a project without a source keeps its own `.env`.
    expect(built.steps).toEqual({
      build: [{ program: "sixb", args: ["build"] }],
      beforeStart: [{ program: "sixb", args: ["check", "--migrate", "--lake"] }],
    })
  })

  // Reproduce: rename `--no-migrate` or `--concurrency` in command-line.ts, or drop an
  // option from a role's command, and this fails for the release that uses it.
  test("starts every Sixb service with a command the CLI accepts", () => {
    const built = release({
      services: {
        web: { apiOnly: true },
        workers: {
          types: ["sync", "agent"],
          concurrency: { sync: 2, agent: 8 },
        },
      },
    })
    const roles: Readonly<Record<string, ProductionRole>> = {
      web: "web",
      orchestrator: "orchestrator",
      workers: "worker-group",
    }

    for (const entry of built.services) {
      const role = roles[entry.name]
      if (!role) throw new Error(`No role for ${entry.name}.`)
      const parsed = parseCliArgs(entry.command.args)
      expect(parsed).toMatchObject({ kind: "command", id: `serve:${role}` })
      if (parsed.kind !== "command") continue
      // The release migrates once, before any of them starts.
      expect(parsed.options["no-migrate"]).toBe(true)
    }
    for (const step of [...built.steps.build, ...built.steps.beforeStart]) {
      expect(parseCliArgs(step.args).kind).toBe("command")
    }
    const envStep = buildDeployRelease(
      { name: "northline", domain: "example.com", target },
      { bunVersion: "1.4.2", envFromSource: true }
    ).steps.env
    // The target adds the flag that says where its token is.
    expect(parseCliArgs([...(envStep?.args ?? []), "--token-file", "/t"])).toMatchObject({
      kind: "command",
      id: "env:pull",
    })
    expect(commandLine(built, "web")).toBe(
      "sixb serve web --host 127.0.0.1 --port 3001 --api-only --no-migrate"
    )
    expect(commandLine(built, "workers")).toBe(
      "sixb serve worker-group sync agent --concurrency sync=2 --concurrency agent=8 --no-migrate"
    )
  })

  // Every service runs Actions in process, the orchestrator for the held calls its agent repairs
  // run, and waits for those in flight before closing storage. Guard proof: give a service the
  // default timeout in `src/lib/deploy-release.ts`, or raise the drain bound in core past
  // `SERVICE_KILL_TIMEOUT_MS`, and a graceful restart kills Actions that service was still running.
  test("lets every stopping service finish the Actions it is running", () => {
    const built = release()

    expect(
      built.services.map((entry) => [
        entry.name,
        entry.process.killTimeoutMs > ACTION_RUN_DRAIN_TIMEOUT_MS,
      ])
    ).toEqual([
      ["web", true],
      ["orchestrator", true],
      ["workers", true],
    ])
    const overridden = release({
      services: {
        web: { process: { killTimeoutMs: 60_000 } },
        workers: { process: { killTimeoutMs: 5_000 } },
      },
    })
    expect(service(overridden, "web").process.killTimeoutMs).toBe(60_000)
    expect(service(overridden, "workers").process.killTimeoutMs).toBe(5_000)
  })

  test("gives every service the public origin, then its own environment", () => {
    const built = release({
      env: { SIXB_ERROR_EMAIL_TO: "ops@example.com" },
      services: {
        web: { domain: "ops.example.com", env: { POSTGRES_POOL_MAX: "6" } },
      },
    })

    expect(built.env).toEqual({
      NODE_ENV: "production",
      SIXB_PUBLIC_ORIGIN: "https://ops.example.com",
      SIXB_ERROR_EMAIL_TO: "ops@example.com",
    })
    expect(service(built, "web").env).toEqual({ ...built.env, POSTGRES_POOL_MAX: "6" })
    expect(service(built, "workers").env).toEqual(built.env)
    expect(service(built, "web").http).toEqual({
      host: "127.0.0.1",
      port: 3001,
      domain: "ops.example.com",
      publicOrigin: "https://ops.example.com",
      readinessPath: "/ready",
    })
  })

  test("tells a desktop build where browsers reach the web service", () => {
    expect(
      deployPublicOrigins({
        name: "northline",
        domain: "example.com",
        target,
        services: { web: { domain: "ops.example.com" } },
      })
    ).toEqual({ web: "https://ops.example.com" })
  })

  test("supervises project processes with Bun", () => {
    const built = release({
      processes: {
        "nas-watcher": {
          entrypoint: "scripts/nas-watch.ts",
          args: ["--recursive"],
          env: { WATCH_MODE: "recursive" },
          process: { instances: 2, maxMemory: "256M" },
        },
      },
    })

    expect(service(built, "nas-watcher")).toEqual({
      name: "nas-watcher",
      kind: "script",
      command: { program: "bun", args: ["scripts/nas-watch.ts", "--recursive"] },
      env: { ...built.env, WATCH_MODE: "recursive" },
      instances: 2,
      process: { killTimeoutMs: 10_000, restartDelayMs: 1_000, maxMemory: "256M" },
    })
  })

  test("opens shared links on the share domain, beside the web service", () => {
    const built = release({ shares: { domain: "share.example.com" } })

    expect(built.shares).toEqual({ domain: "share.example.com" })
    expect(built.env.SIXB_SHARE_PUBLIC_ORIGIN).toBe("https://share.example.com")
    expect(service(built, "web").env.SIXB_SHARE_PUBLIC_ORIGIN).toBe("https://share.example.com")

    // Needs the web service with the app enabled, under a name of its own.
    expect(() =>
      release({ shares: { domain: "share.example.com" }, services: { web: false } })
    ).toThrow("shares.domain needs the web service with the app enabled")
    expect(() =>
      release({ shares: { domain: "share.example.com" }, services: { web: { apiOnly: true } } })
    ).toThrow("shares.domain needs the web service with the app enabled")
    expect(() => release({ shares: { domain: "Northline.example.com" } })).toThrow(
      "shares.domain and services.web both use"
    )
  })

  test("refuses what would never resolve", () => {
    expect(() => release({ domain: undefined })).toThrow("services.web has no domain")
  })
})

describe("deploy source", () => {
  test("sends the committed files, with each submodule at its recorded commit", async () => {
    const library = await repository({ "index.ts": "export {}" })
    const root = await repository({ "package.json": "{}", "src/app.ts": "app" })
    await git(root, "submodule", "add", "--quiet", library, "vendor/lib")
    await git(root, "commit", "--quiet", "-m", "vendor")
    await writeFile(join(root, "src/app.ts"), "uncommitted")
    await writeFile(join(root, "notes.txt"), "untracked")

    const source = await packSource(root)
    const [repositoryArchive, submoduleArchive] = source.archives

    expect(source.commit).toBe(await git(root, "rev-parse", "HEAD"))
    expect(source.projectPath).toBe(".")
    expect(source.dirty).toBe(true)
    expect(source.archives.map((archive) => archive.path)).toEqual([".", "vendor/lib"])
    if (!repositoryArchive || !submoduleArchive) throw new Error("Missing archives.")
    expect(await listArchive(repositoryArchive.open())).toEqual([
      ".gitmodules",
      "package.json",
      "src/app.ts",
    ])
    expect(await listArchive(submoduleArchive.open())).toEqual(["index.ts"])
  })

  test("knows where a project sits in its repository, and runs the Bun its commit pins", async () => {
    const root = await repository({
      "package.json": JSON.stringify({ packageManager: "bun@1.4.7" }),
      "apps/web/package.json": "{}",
    })
    const project = join(root, "apps/web")

    expect((await packSource(project)).projectPath).toBe("apps/web")
    expect(await resolveBunVersion(project)).toBe("1.4.7")

    // An uncommitted edit is not what gets deployed.
    await writeFile(join(root, "package.json"), JSON.stringify({ packageManager: "bun@1.4.9" }))
    expect(await resolveBunVersion(root, await packSource(root))).toBe("1.4.7")
    expect(await resolveBunVersion(root)).toBe("1.4.9")
  })

  test("refuses a ref that is not a commit, or a project that was never committed", async () => {
    const root = await repository({ "README.md": "" })

    await expect(packSource(root, "no-such-branch")).rejects.toThrow("is not a commit")
    await expect(packSource(root)).rejects.toThrow("has no package.json")
  })
})

describe("lake retention in a deploy config", () => {
  test("says nothing when both halves deploy", () => {
    expect(lakeRetentionDetails(undefined)).toEqual([])
    expect(lakeRetentionDetails({ workers: { types: "all" } })).toEqual([])
    expect(lakeRetentionDetails({ workers: { types: ["sync", "lake"] } })).toEqual([])
  })

  test("names a worker list that leaves `lake` out", () => {
    expect(lakeRetentionDetails({ workers: { types: ["sync"] } })).toEqual([
      "Not deployed: a `lake` worker runs it.",
    ])
  })

  test("names turned off workers", () => {
    expect(lakeRetentionDetails({ workers: false })).toEqual([
      "Not deployed: a `lake` worker runs it.",
    ])
  })
})

describe("preview copies in a deploy config", () => {
  const previews: DeployConfig["previews"] = { target, domain: "northline-previews.dev" }
  const warned = (config: Pick<DeployConfig, "services" | "previews">) =>
    workerChecks({ name: "northline", target, ...config }).some(({ id }) => id === "preview-copies")

  test("names a worker list that leaves `branches` out, with previews alone", () => {
    const types = ["sync", "lake"] as const

    expect(warned({ previews, services: { workers: { types: [...types] } } })).toBe(true)
    expect(warned({ previews, services: { workers: false } })).toBe(true)
    expect(warned({ previews })).toBe(false)
    expect(warned({ services: { workers: { types: [...types] } } })).toBe(false)
  })

  // Production alone signs people into its previews, and makes their copies.
  test("tells production, and no one else, where its previews are served", () => {
    expect(release({ previews }).env.SIXB_PREVIEW_DOMAIN).toBe("northline-previews.dev")
    expect(release().env).not.toHaveProperty("SIXB_PREVIEW_DOMAIN")
  })
})

describe("sixb deploy", () => {
  /** A deploy config whose target records what `sixb deploy` hands it. */
  const recordingConfig = `
import { appendFileSync } from "node:fs"
const record = (value) => appendFileSync(process.env.DEPLOY_RECORD, JSON.stringify(value) + "\\n")
export default {
  name: "northline",
  domain: "example.com",
  target: {
    kind: "test",
    location: "sixb@test-server",
    listenAddress: (service) => ({ host: "127.0.0.1", port: { app: 3001, api: 3002 }[service] }),
    async deploy(release, source, context) {
      context.report({ type: "steps", labels: ["Upload source", "Build"] })
      context.report({ type: "step", index: 0, status: "running" })
      const archives = []
      for (const archive of source.archives) {
        archives.push({ path: archive.path, bytes: (await new Response(archive.open()).arrayBuffer()).byteLength })
      }
      context.report({ type: "step", index: 0, status: "done" })
      context.report({ type: "step", index: 1, status: "running" })
      context.report({ type: "output", line: "compiling the runtime" })
      if (process.env.DEPLOY_KEPT_ENV) context.report({ type: "output", line: "▲ Kept the current .env · prod" })
      record({ name: context.name, bunVersion: release.bunVersion, commit: source.commit, ref: source.ref, archives, deployedBy: context.deployedBy, envStep: release.steps.env })
      if (process.env.DEPLOY_FAIL) throw new Error("the build broke")
      context.report({ type: "step", index: 1, status: "done" })
    },
    async status() {
      return { release: { commit: "abc123", ref: "main", deployedAt: new Date().toISOString(), deployedBy: "ci" }, running: true, processes: [{ service: "api", instance: 0, status: "running", restarts: 0 }] }
    },
    async logs(options, context) {
      options.write(context.name + " " + (options.service ?? "all") + " tail=" + options.tail + " follow=" + options.follow)
    },
    async control(action, service, context) {
      record({ action, service, name: context.name })
    },
    async check(release, context) {
      record({ check: context.name, projectPath: context.projectPath })
      return [
        { id: "ssh", label: "SSH", status: "ok", detail: "sixb@test-server" },
        ...(process.env.DEPLOY_BLOCK
          ? [{ id: "settings", label: "Settings", status: "fail", detail: "no .env on the server", remedy: "Create it.", commands: ["loginctl enable-linger deploy"] }]
          : []),
      ]
    },
  },
}
`

  /** A committed project with the recording config, and a fresh file for what its target records. */
  async function project(): Promise<{ root: string; recordPath: string }> {
    const root = await repository({
      "package.json": JSON.stringify({ packageManager: "bun@1.4.2" }),
      "sixb.deploy.ts": recordingConfig,
    })
    return { root, recordPath: join(await tempDir(), "record.jsonl") }
  }

  // One project for the commands that leave it as it was; `deploy ci` writes to its own.
  let readOnlyRoot: Promise<string> | undefined
  afterAll(async () => {
    if (readOnlyRoot) await rm(await readOnlyRoot, { recursive: true, force: true })
  })

  async function readOnlyProject(): Promise<{ root: string; recordPath: string }> {
    readOnlyRoot ??= mkdtemp(join(tmpdir(), "sixb-deploy-project-")).then((root) =>
      repository(
        {
          "package.json": JSON.stringify({ packageManager: "bun@1.4.2" }),
          "sixb.deploy.ts": recordingConfig,
        },
        root
      )
    )
    return { root: await readOnlyRoot, recordPath: join(await tempDir(), "record.jsonl") }
  }

  async function records(path: string): Promise<Record<string, unknown>[]> {
    return (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  /**
   * Runs a deploy command in this process. `env` reaches the recording target and the fake `gh`.
   */
  function deploy(env: Record<string, string>, command: () => Promise<unknown>) {
    return runInProcess(() => {
      Object.assign(process.env, env)
      return command()
    })
  }

  test("hands the target the release and the committed source", async () => {
    const { root, recordPath } = await readOnlyProject()
    const result = await deploy({ DEPLOY_RECORD: recordPath }, () => runDeploy({ cwd: root }))

    expect(result.error).toBeUndefined()
    expect(result.exitCode).toBeUndefined()
    // One line per step, in order, so a log reads top to bottom.
    const steps = [
      "Deploying northline ",
      "▸ Upload source",
      "✓ Upload source",
      "northline deployed",
    ]
    const positions = steps.map((step) => result.output.indexOf(step))
    expect(positions).not.toContain(-1)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    const [checked, deployed] = await records(recordPath)
    expect(checked).toEqual({ check: "northline", projectPath: "." })
    expect(deployed).toMatchObject({
      name: "northline",
      bunVersion: "1.4.2",
      commit: await git(root, "rev-parse", "HEAD"),
      ref: "HEAD",
    })
    expect((deployed?.archives as { bytes: number }[])[0]?.bytes).toBeGreaterThan(0)
    expect(deployed?.deployedBy).toBeTruthy()
  })

  describe("with a source for the project's values", () => {
    const envConfig = `
      const source = {
        names: async () => [],
        read: async () => ({}),
        write: async () => {},
      }
      export default { source, vars: {} }
    `

    async function projectWithSource(): Promise<{ root: string; recordPath: string }> {
      const root = await repository({
        "package.json": JSON.stringify({ packageManager: "bun@1.4.2" }),
        "sixb.deploy.ts": recordingConfig,
        "sixb.env.ts": envConfig,
      })
      return { root, recordPath: join(await tempDir(), "record.jsonl") }
    }

    test("a deploy pulls the server's .env", async () => {
      const { root, recordPath } = await projectWithSource()

      const result = await deploy({ DEPLOY_RECORD: recordPath }, () => runDeploy({ cwd: root }))

      expect(result.error).toBeUndefined()
      expect((await records(recordPath))[1]?.envStep).toEqual({
        program: "sixb",
        args: ["env", "pull", "--env", "prod"],
      })
    })

    // Reproduce: remove `keptEnv` from the completed view. A deploy on stale values
    // then ends with a plain "deployed", far below the line that said so.
    test("a deploy that kept the server's .env says so when it ends", async () => {
      const { root, recordPath } = await projectWithSource()

      const result = await deploy({ DEPLOY_RECORD: recordPath, DEPLOY_KEPT_ENV: "1" }, () =>
        runDeploy({ cwd: root })
      )

      expect(result.output).toContain("northline deployed")
      expect(result.output.replace(/\s+/g, " ")).toContain("runs on the server's current .env")
    })

    test("a deploy that updated .env doesn't warn", async () => {
      const { root, recordPath } = await projectWithSource()

      const result = await deploy({ DEPLOY_RECORD: recordPath }, () => runDeploy({ cwd: root }))

      expect(result.output).not.toContain("current .env")
    })

    test("a dry run shows the pull", async () => {
      const { root, recordPath } = await projectWithSource()

      const result = await deploy({ DEPLOY_RECORD: recordPath }, () =>
        runDeploy({ cwd: root, dryRun: true })
      )

      expect(result.output).toContain("sixb env pull --env prod")
    })

    // Reproduce: pass `envFromSource` alone in runDeploy. Rolling back to a commit from before the
    // project had sixb.env.ts then fails at the pull, which that commit has nothing to run with.
    test("a commit from before the project had a source keeps its .env", async () => {
      const { root, recordPath } = await project()
      await writeFile(join(root, "sixb.env.ts"), envConfig)
      await git(root, "add", ".")
      await git(root, "commit", "-m", "Add a source")

      const result = await deploy({ DEPLOY_RECORD: recordPath }, () =>
        runDeploy({ cwd: root, ref: "HEAD~1" })
      )

      expect(result.error).toBeUndefined()
      expect((await records(recordPath))[1]?.envStep).toBeUndefined()
    })
  })

  test("names the step that failed, with its output", async () => {
    const { root, recordPath } = await readOnlyProject()
    const result = await deploy({ DEPLOY_RECORD: recordPath, DEPLOY_FAIL: "1" }, () =>
      runDeploy({ cwd: root })
    )

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('Deploy failed at "Build"')
    expect(result.output).toContain("compiling the runtime")
    expect(result.output).toContain("the build broke")
  })

  test("reports status, logs, and control through the target", async () => {
    const { root, recordPath } = await readOnlyProject()
    const env = { DEPLOY_RECORD: recordPath }

    const status = await deploy(env, () => runDeployStatus({ json: true, cwd: root }))
    expect(JSON.parse(status.output).processes[0]).toMatchObject({
      service: "api",
      status: "running",
    })

    const logs = await deploy(env, () => runDeployLogs({ service: "api", tail: "5", cwd: root }))
    expect(logs.output).toContain("northline api tail=5 follow=false")

    const restart = await deploy(env, () =>
      runDeployControl({ action: "restart", service: "workers", cwd: root })
    )
    expect(restart.error).toBeUndefined()
    expect(restart.output).toContain("northline is running")
    expect(await records(recordPath)).toEqual([
      { action: "restart", service: "workers", name: "northline" },
    ])
  })

  test("checks the target, and stops a deploy the checks say cannot work", async () => {
    const { root, recordPath } = await readOnlyProject()
    const env = { DEPLOY_RECORD: recordPath, DEPLOY_BLOCK: "1" }

    const check = await deploy(env, () => runDeployCheck({ cwd: root }))
    expect(check.exitCode).toBe(1)
    expect(check.output).toContain("northline · 1 to fix before deploying")
    expect(check.output).toContain("Create it.")
    // Reproduce: leave `fixes` out of deployChecksView; the commands then never reach a terminal.
    expect(check.output).toContain("Run once on the server, as root")
    expect(check.output).toContain("$ loginctl enable-linger deploy")

    const blocked = await deploy(env, () => runDeploy({ cwd: root }))
    expect(blocked.exitCode).toBe(1)
    expect(blocked.output).toContain("no .env on the server")
    // Only the checks ran: nothing was uploaded.
    expect((await records(recordPath)).every((entry) => "check" in entry)).toBe(true)
  })

  // Reproduce: leave `workerChecks` out of runDeployCheck, or `warnings` out of the views.
  test("shows a worker list without `lake` in the check, the dry run and the deploy", async () => {
    const root = await repository({
      "package.json": JSON.stringify({ packageManager: "bun@1.4.2" }),
      "sixb.deploy.ts": recordingConfig.replace(
        'name: "northline",',
        'name: "northline",\n  services: { workers: { types: ["sync", "pipeline"] } },'
      ),
    })
    const env = { DEPLOY_RECORD: join(await tempDir(), "record.jsonl") }

    const check = await deploy(env, () => runDeployCheck({ cwd: root }))
    expect(check.exitCode ?? 0).toBe(0)
    expect(check.output).toContain("Not deployed: a `lake` worker runs it.")
    expect(check.output).toContain("Not deployed: a `lake` worker writes what `ingest` stores.")
    expect(check.output).toContain("2 to look at")

    const dryRun = await deploy(env, () => runDeploy({ cwd: root, dryRun: true }))
    expect(dryRun.output).toContain("Lake retention: Not deployed")

    const deployed = await deploy(env, () => runDeploy({ cwd: root }))
    expect(deployed.output).toContain("northline deployed")
    expect(deployed.output).toContain("Lake retention: Not deployed")
  })

  test("prints the release as JSON", async () => {
    const result = await deploy({}, () =>
      runDeploy({ dryRun: true, json: true, cwd: fixtureProject })
    )

    expect(result.error).toBeUndefined()
    const built = JSON.parse(result.output) as DeployRelease
    expect(built.target).toEqual({ kind: "ssh", location: "sixb@203.0.113.10" })
    expect(built.services.map((entry) => entry.name)).toEqual(["web", "orchestrator", "workers"])
    expect(service(built, "web").http?.port).toBe(3001)
    expect(service(built, "web").http?.publicOrigin).toBe("https://ops.example.com")
  })

  // The flags as `sixb` hands them over. Reproduce: pass `dryRun: false` to runDeploy in
  // src/index.ts, and the target is checked and deployed to.
  test("plans without deploying when the command line asks for a dry run", async () => {
    const { root, recordPath } = await readOnlyProject()
    const result = await runCliToCompletion({
      cmd: [
        "bun",
        resolve(import.meta.dir, "..", "src", "index.ts"),
        "deploy",
        "--dry-run",
        "--json",
      ],
      cwd: root,
      env: { DEPLOY_RECORD: recordPath },
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode).toBe(0)
    expect(await readFile(recordPath, "utf8").catch(() => "")).toBe("")
    expect((JSON.parse(result.stdout) as DeployRelease).target).toEqual({
      kind: "test",
      location: "sixb@test-server",
    })
  })

  test("prints the release for people", async () => {
    const result = await deploy({}, () => runDeploy({ dryRun: true, cwd: fixtureProject }))

    expect(result.error).toBeUndefined()
    expect(result.output).toContain("sixb deploy --dry-run  northline")
    expect(result.output).toContain("ssh sixb@203.0.113.10 · sixb.deploy.ts")
    expect(result.output).toContain("sixb serve web --host 127.0.0.1 --port 3001 --no-migrate")
    expect(result.output).toContain("Nothing was deployed")
  })

  // Reproduce: drop the remediation from toCliError in src/index.ts; the JSON error keeps the
  // message and loses what to do about it.
  test("keeps what to do in the JSON error the command line prints", async () => {
    const cwd = await tempDir()
    const result = await runCliToCompletion({
      cmd: [
        "bun",
        resolve(import.meta.dir, "..", "src", "index.ts"),
        "deploy",
        "--dry-run",
        "--json",
      ],
      cwd,
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode).toBe(1)
    const { error } = JSON.parse(result.stderr) as { error: Record<string, string> }
    expect(error).toMatchObject({ code: "command_failed" })
    expect(error.message).toContain("No sixb.deploy.ts in")
    expect(error.hint).toContain("Create sixb.deploy.ts in the project directory")
  })

  test("explains a missing sixb.deploy.ts", async () => {
    const cwd = await tempDir()
    const result = await deploy({}, () => runDeploy({ dryRun: true, json: true, cwd }))

    expect(String(result.error)).toContain("No sixb.deploy.ts in")
  })
})

describe("deploy command line", () => {
  test("runs deploy itself, or one of its subcommands", () => {
    expect(parseCliArgs(["deploy"])).toMatchObject({ kind: "command", id: "deploy" })
    expect(parseCliArgs(["deploy", "--ref", "main"])).toMatchObject({
      id: "deploy",
      options: { ref: "main" },
    })
    expect(parseCliArgs(["deploy", "logs", "api", "--follow"])).toMatchObject({
      id: "deploy:logs",
      positionals: ["api"],
      options: { follow: true },
    })
    expect(parseCliArgs(["deploy", "--help"]).kind).toBe("help")
    expect(() => parseCliArgs(["deploy", "statsu"])).toThrow("Unknown deploy command 'statsu'")
  })
})
