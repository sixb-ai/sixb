import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { getPriority, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { DeployStatus } from "@sixb/core/deploy"
import { renderProcessLogLine } from "../src/server/logs"
import {
  loadProcessManifest,
  type ProcessManifest,
  type ProcessServiceKind,
  type ProcessServiceManifest,
} from "../src/server/manifest"
import { type SupervisorCommand, sendSupervisorCommand } from "../src/server/supervisor"

const helper = resolve(import.meta.dir, "../src/server/cli.ts")
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Supervisor = {
  readonly pid: number
  readonly exitCode: number | null
  readonly signalCode: string | number | null
  readonly exited: Promise<number>
}

/**
 * Kill a supervisor and every process under it. SIGKILL to the supervisor alone orphans its
 * services, which then run on after the suite, for good: frozen first, so it starts none while its
 * tree is read, then every process of it. Throws when one outlives that, as a leak.
 *
 * Not SIGTERM: shutdown waits killTimeoutMs plus 2s for a restarting worker whose exit Bun never
 * reports, and no test here is about shutdown.
 */
async function killSupervisor(supervisor: Supervisor | undefined): Promise<void> {
  // One that exited already stopped its services; its pid may be another process's by now.
  if (!supervisor || supervisor.exitCode !== null || supervisor.signalCode !== null) return
  process.kill(supervisor.pid, "SIGSTOP")
  const children = new Map<number, number[]>()
  for (const line of Bun.spawnSync(["ps", "-A", "-o", "pid=", "-o", "ppid="])
    .stdout.toString()
    .split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (pid > 0) children.set(ppid, [...(children.get(ppid) ?? []), pid])
  }
  const tree: number[] = []
  for (const queue = [supervisor.pid]; queue.length > 0; ) {
    const pid = queue.shift() as number
    tree.push(pid)
    queue.push(...(children.get(pid) ?? []))
  }
  for (const pid of tree) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // Exited meanwhile.
    }
  }
  await supervisor.exited

  const running = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  for (let attempt = 0; attempt < 200 && tree.some(running); attempt++) await Bun.sleep(10)
  const left = tree.filter(running)
  if (left.length > 0) throw new Error(`[test] The supervisor left processes running: ${left}`)
}

async function startSupervisor(preload?: string): Promise<{ manifestPath: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "sixb-supervisor-"))
  const manifest: ProcessManifest = {
    version: 1,
    name: "northline",
    cwd: root,
    runDir: join(root, "run"),
    logDir: join(root, "run", "logs"),
    releasePath: join(root, "release.json"),
    services: [
      {
        name: "api",
        processName: "northline-api",
        command: process.execPath,
        // Printed on an interval: Bun may hold a single write to a pipe in its buffer. It exits
        // once orphaned, should one ever outlive killSupervisor.
        args: [
          "-e",
          'const parent = process.ppid; setInterval(() => { if (process.ppid !== parent) process.exit(); console.log("listening") }, 100)',
        ],
        env: {},
        instances: 1,
        killTimeoutMs: 2_000,
        restartDelayMs: 100,
      },
      {
        name: "workers",
        processName: "northline-workers",
        command: process.execPath,
        args: ["-e", 'console.error("boom"); process.exit(1)'],
        env: {},
        instances: 2,
        killTimeoutMs: 2_000,
        restartDelayMs: 100,
      },
    ],
  }
  const manifestPath = join(root, "processes.json")
  await writeFile(manifestPath, JSON.stringify(manifest))
  await writeFile(
    manifest.releasePath,
    JSON.stringify({
      commit: "abc123",
      ref: "main",
      deployedAt: "2026-09-30T12:00:00.000Z",
      deployedBy: "ci",
    })
  )

  const supervisor = Bun.spawn(
    [
      process.execPath,
      ...(preload ? ["--preload", resolve(import.meta.dir, "fixtures", preload)] : []),
      helper,
      "supervise",
      "--manifest",
      manifestPath,
    ],
    {
      stdout: "ignore",
      stderr: "ignore",
    }
  )
  cleanups.push(async () => {
    await killSupervisor(supervisor)
    await rm(root, { recursive: true, force: true })
  })
  return { manifestPath, root }
}

/** A service of a slot that runs until it is stopped. */
function runs(name: string, kind: ProcessServiceKind): ProcessServiceManifest {
  return {
    name,
    kind,
    processName: `northline-${name}`,
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1_000)"],
    env: {},
    instances: 1,
    killTimeoutMs: 2_000,
    restartDelayMs: 100,
  }
}

/** Runs the green slot's supervisor over these services. */
async function startSlot(
  runsIn: Pick<ProcessManifest, "services" | "heldBack" | "holdExclusive">
): Promise<{ manifest: ProcessManifest; manifestPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "sixb-supervisor-slot-"))
  const manifest: ProcessManifest = {
    version: 1,
    name: "northline",
    slot: "green",
    cwd: root,
    runDir: join(root, "run"),
    logDir: join(root, "run", "logs"),
    releasePath: join(root, "release.json"),
    ...runsIn,
  }
  const manifestPath = join(root, "green.json")
  await writeFile(manifestPath, JSON.stringify(manifest))

  const supervisor = Bun.spawn(
    [process.execPath, helper, "supervise", "--manifest", manifestPath],
    {
      stdout: "ignore",
      stderr: "ignore",
    }
  )
  cleanups.push(async () => {
    await killSupervisor(supervisor)
    await rm(root, { recursive: true, force: true })
  })
  return { manifest, manifestPath }
}

async function ctl(manifestPath: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, helper, ...args, "--manifest", manifestPath], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

async function status(manifestPath: string): Promise<DeployStatus> {
  return JSON.parse((await ctl(manifestPath, "status", "--json")).stdout) as DeployStatus
}

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  attempts = 200
): Promise<T> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await read().catch(() => undefined)
    if (value !== undefined && done(value)) return value
    await Bun.sleep(25)
  }
  throw new Error("Timed out waiting for the supervisor.")
}

describe("supervisor", () => {
  // `sixb deploy` writes the new manifest, stops the unit, and starts it again. Reproduce: leave
  // out the stop in `shutdown`; the old process survives its supervisor and the check fails.
  test("a release that drops a service leaves no process of it behind", async () => {
    const root = await mkdtemp(join(tmpdir(), "sixb-supervisor-upgrade-"))
    const pidFile = join(root, "scheduler.pid")
    const service = (name: string, args: string[]) => ({
      name,
      processName: `northline-${name}`,
      command: process.execPath,
      args,
      env: {},
      instances: 1,
      killTimeoutMs: 2_000,
      restartDelayMs: 100,
    })
    const keepRunning = ["-e", "setInterval(() => {}, 1_000)"]
    const writesItsPid = [
      "-e",
      `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1_000)`,
    ]
    const manifest: ProcessManifest = {
      version: 1,
      name: "northline",
      cwd: root,
      runDir: join(root, "run"),
      logDir: join(root, "run", "logs"),
      releasePath: join(root, "release.json"),
      services: [service("orchestrator", keepRunning), service("scheduler", writesItsPid)],
    }
    const manifestPath = join(root, "processes.json")
    await writeFile(manifestPath, JSON.stringify(manifest))

    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const supervise = () =>
      Bun.spawn([process.execPath, helper, "supervise", "--manifest", manifestPath], {
        stdout: "ignore",
        stderr: "ignore",
      })

    const previous = supervise()
    let next: ReturnType<typeof supervise> | undefined
    cleanups.push(async () => {
      await killSupervisor(previous)
      await killSupervisor(next)
      await rm(root, { recursive: true, force: true })
    })

    const pid = await until(
      async () => Number(await readFile(pidFile, "utf8")),
      (value) => value > 0
    )
    expect(isAlive(pid)).toBe(true)

    await writeFile(
      manifestPath,
      JSON.stringify({ ...manifest, services: [service("orchestrator", keepRunning)] })
    )
    previous.kill("SIGTERM")
    await previous.exited
    expect(isAlive(pid)).toBe(false)

    next = supervise()
    const running = await until(
      () => status(manifestPath),
      (value) => value.processes.some((entry) => entry.status === "running")
    )

    expect(running.processes.map((entry) => entry.service)).toEqual(["orchestrator"])
  }, 20_000)

  test("runs every instance, restarts what exits, logs its output, and reports the release", async () => {
    const { manifestPath } = await startSupervisor()

    // The count rises before the restart is scheduled, so only a second exit proves a restarted
    // instance ran. Removal proof: empty the restart timer in the supervisor's `handleExit`.
    const report = await until(
      () => status(manifestPath),
      (value) => value.processes.some((entry) => entry.service === "workers" && entry.restarts > 1)
    )
    expect(report.running).toBe(true)
    expect(report.release?.commit).toBe("abc123")
    expect(report.processes.map((entry) => `${entry.service}#${entry.instance}`)).toEqual([
      "api#0",
      "workers#0",
      "workers#1",
    ])
    expect(report.processes[0]?.status).toBe("running")

    const check = await ctl(manifestPath, "status", "--check")
    expect(check.exitCode).toBe(1)
    expect(check.stderr).toContain("workers")
    expect(check.stderr).not.toContain("api")

    const logs = await until(
      () => ctl(manifestPath, "logs", "api"),
      (value) => value.stdout.includes("listening")
    )
    expect(logs.stdout).toMatch(/^\d\d:\d\d:\d\d api {1}listening$/m)
  })

  // Without a memory limit of their own, as here, workers take their part of the server.
  test("starts workers at a lower priority, and tells each process how many share the server", async () => {
    const report =
      'setInterval(() => console.log("share", process.env.SIXB_HOST_PROCESSES, "nice", require("os").getPriority(), "."), 50)'
    const reports = (name: string, kind: ProcessServiceKind, env = {}) => ({
      ...runs(name, kind),
      args: ["-e", report],
      env,
    })
    const { manifest } = await startSlot({
      services: [
        reports("web", "http"),
        { ...reports("workers", "workers"), instances: 2 },
        reports("stated", "singleton", { SIXB_HOST_PROCESSES: "6" }),
        reports("watcher", "script"),
      ],
    })

    const said = async (name: string) => {
      const log = await until(
        () => readFile(join(manifest.logDir, `northline-${name}.log`), "utf8"),
        (text) => /share .* \./.test(text)
      )
      return log
        .match(/share (\S+) nice (\S+) \./)
        ?.slice(1)
        .map(Number)
    }

    const usual = getPriority()
    expect(await said("web-0")).toEqual([4, usual])
    expect(await said("workers-0")).toEqual([4, usual + 10])
    expect(await said("workers-1")).toEqual([4, usual + 10])
    expect(await said("stated-0")).toEqual([6, usual])
  })

  test("stops, starts, and restarts one service on request", async () => {
    const { manifestPath } = await startSupervisor()
    await until(
      () => status(manifestPath),
      (value) => value.processes[0]?.status === "running"
    )

    expect((await ctl(manifestPath, "stop", "api")).stdout).toContain("stopped api")
    expect((await status(manifestPath)).processes[0]?.status).toBe("stopped")

    expect((await ctl(manifestPath, "start", "api")).exitCode).toBe(0)
    expect((await status(manifestPath)).processes[0]?.status).toBe("running")

    const unknown = await ctl(manifestPath, "restart", "sentinel")
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toContain("No service named 'sentinel'")
  })

  // Reproduce: stop the services one after another in handleRequest(). `workers` then starts again
  // while `web` takes its time to stop.
  test("stops a service that keeps crashing while another is stopping", async () => {
    const { manifest, manifestPath } = await startSlot({
      services: [
        {
          ...runs("web", "http"),
          args: ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1_000)'],
        },
        { ...runs("workers", "workers"), args: ["-e", "process.exit(1)"] },
      ],
    })
    await until(
      () => readFile(join(manifest.logDir, "northline-workers-0.log"), "utf8"),
      (text) => text.includes("exit code=1")
    )

    expect((await ctl(manifestPath, "stop")).stdout).toContain("stopped web, workers")

    const { processes } = await status(manifestPath)
    expect(processes.map((process) => process.status)).toEqual(["stopped", "stopped"])
  })

  // Reproduce: let startInstance() launch without looking at `starting`, which starts it twice in
  // about half the runs; or answer a request without looking at `answering`, which runs it twice and
  // can fail its answer.
  test("starts a service once when two requests ask for it at the same time", async () => {
    const { manifest, manifestPath } = await startSlot({ services: [runs("workers", "workers")] })
    await until(
      () => status(manifestPath),
      (value) => value.processes[0]?.status === "running"
    )
    await ctl(manifestPath, "stop", "workers")

    await Promise.all([
      sendSupervisorCommand(manifest, "start"),
      sendSupervisorCommand(manifest, "start"),
    ])

    const log = await readFile(join(manifest.logDir, "northline-workers-0.log"), "utf8")
    expect(log.match(/ start northline-workers#0 /g)).toHaveLength(2)
  })

  // Reproduce: remove the `managed.exited` check inside stopManaged()'s promise. The stop then
  // waits for an `exit` that already fired, until its give-up timer: killTimeoutMs plus 2s.
  test("finishes a stop at once when the process exits while it begins", async () => {
    const { manifestPath } = await startSupervisor("exit-during-stopping-state.ts")
    await until(
      () => status(manifestPath),
      (value) => value.processes[0]?.status === "running"
    )

    const started = performance.now()
    const stopped = await ctl(manifestPath, "stop", "api")
    expect(stopped.stdout).toContain("stopped api")
    // The api's killTimeoutMs; a stop that waited for its timer takes at least this long.
    expect(performance.now() - started).toBeLessThan(2_000)
  }, 10_000)

  // A deploy stops the previous workers this way, and must not cut their runs short. Reproduce: drop
  // the `drain` branch from `handleRequest`; each is then killed 200 ms in.
  test("lets workers finish what they run when a stop drains them", async () => {
    const slow = {
      ...runs("workers", "workers"),
      args: [
        "-e",
        'process.on("SIGTERM", () => setTimeout(() => { console.log("finished"); process.exit(0) }, 1_000)); setInterval(() => {}, 1_000); console.log("listening")',
      ],
      instances: 2,
      killTimeoutMs: 200,
    }
    const { manifest } = await startSlot({ services: [slow] })
    const logs = () =>
      Promise.all(
        [0, 1].map((index) =>
          readFile(join(manifest.logDir, `northline-workers-${index}.log`), "utf8")
        )
      )
    await until(logs, (texts) => texts.every((text) => text.includes("listening")))

    await sendSupervisorCommand(manifest, "stop", { service: "workers", drain: true })

    await until(logs, (texts) => texts.every((text) => text.includes("exit code=")))
    for (const text of await logs()) expect(text).toContain("exit code=0")
  })

  // Reproduce: remove the final awaited writeState() in stopManaged(). The stop response then
  // overtakes the held state write, leaving status at "stopping" after a successful command.
  test("publishes the stopped state before acknowledging stop", async () => {
    const { manifestPath, root } = await startSupervisor("hold-stopped-state.ts")
    await until(
      () => status(manifestPath),
      (value) => value.processes[0]?.status === "running"
    )

    let answered = false
    const stopped = ctl(manifestPath, "stop", "api").then((result) => {
      answered = true
      return result
    })
    try {
      await until(() => Bun.file(join(root, "run", "state-write-held")).exists(), Boolean)
      expect((await status(manifestPath)).processes[0]?.status).toBe("stopping")
      // An early acknowledgment is written within milliseconds of the exit, then either still
      // waits in run/responses or has already been read by the client.
      await Bun.sleep(100)
      expect(await readdir(join(root, "run", "responses"))).toEqual([])
      expect(answered).toBe(false)
    } finally {
      await writeFile(join(root, "run", "release-state-write"), "")
      await stopped
    }

    expect((await stopped).exitCode).toBe(0)
    expect((await status(manifestPath)).processes[0]?.status).toBe("stopped")
  }, 10_000)

  // Reproduce: write the response with a plain writeFile in the supervisor's writeResponse(). The
  // empty file then sits at its final path while held, and the polling client fails to parse it.
  test("never shows a response before its content", async () => {
    const { manifestPath, root } = await startSupervisor("hold-response-write.ts")
    await until(
      () => status(manifestPath),
      (value) => value.running
    )

    const answered = ctl(manifestPath, "restart", "sentinel")
    try {
      await until(() => Bun.file(join(root, "run", "response-write-held")).exists(), Boolean)
      const visible = await readdir(join(root, "run", "responses"))
      expect(visible.filter((name) => name.endsWith(".json"))).toEqual([])
    } finally {
      await writeFile(join(root, "run", "release-response-write"), "")
    }

    const unknown = await answered
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr).toContain("No service named 'sentinel'")
  }, 10_000)

  test("answers a command it does not know, so its client fails at once", async () => {
    const { manifestPath } = await startSupervisor()
    await until(
      () => status(manifestPath),
      (current) => current.running
    )

    const manifest = await loadProcessManifest(manifestPath)
    const error = await sendSupervisorCommand(manifest, "upgrade" as SupervisorCommand, {
      timeoutMs: 5_000,
    }).catch((failure: unknown) => failure)

    expect(String(error)).toContain('does not know the "upgrade" command')
  }, 15_000)

  // Reproduce: let the restart timer use the cohort the instance had when it exited; it then
  // looks for the candidate manifest that activation cleared, and green's API never comes back.
  // A deploy starts the new slot beside the live one, which still runs the singletons. Reproduce:
  // drop the `holdExclusive` check in `run`; two orchestrators then run at once.
  test("holds the singletons of a slot that isn't live yet until it is told to start them", async () => {
    const { manifest, manifestPath } = await startSlot({
      holdExclusive: true,
      services: [runs("api", "http"), runs("orchestrator", "singleton")],
    })

    const held = await until(
      () => status(manifestPath),
      (report) => report.processes.some((process) => process.status === "running")
    )
    expect(held.processes.map((process) => `${process.service} ${process.status}`)).toEqual([
      "api running",
      "orchestrator stopped",
    ])

    await sendSupervisorCommand(manifest, "start", { service: "orchestrator" })
    const started = await status(manifestPath)
    expect(started.processes.every((process) => process.status === "running")).toBe(true)
  })

  // A failed deploy left the release its web server alone. Reproduce: drop the `/ready` check from
  // `startHeldBack`; `restart` then runs the workers on a database they don't know.
  test("starts what a failed deploy left stopped only once `/ready` says it fits", async () => {
    let reason: string | null = "SixbPostgresStorage: ahead — newer than this Sixb version."
    const api = Bun.serve({
      port: 0,
      fetch: () => Response.json({ reason }, { status: reason === null ? 200 : 503 }),
    })
    cleanups.push(() => api.stop(true))
    const web = runs("web", "http")
    const { manifest, manifestPath } = await startSlot({
      services: [{ ...web, args: [...web.args, "--port", String(api.port)] }],
      heldBack: [runs("workers", "workers"), runs("orchestrator", "singleton")],
    })
    await until(
      () => status(manifestPath),
      (report) => report.processes.some((process) => process.status === "running")
    )
    const processes = async () =>
      (await status(manifestPath)).processes.map(({ service, status }) => `${service} ${status}`)

    const refused = await sendSupervisorCommand(manifest, "start", { service: "workers" }).catch(
      (error: unknown) => error
    )
    expect(String(refused)).toContain("'workers' stays stopped since a failed deploy")
    expect(await sendSupervisorCommand(manifest, "restart")).toContain(
      "workers, orchestrator stay stopped, because the database is newer than it knows"
    )
    expect(await processes()).toEqual(["web running", "workers stopped", "orchestrator stopped"])

    reason = null
    expect(await sendSupervisorCommand(manifest, "restart")).toContain(
      "started workers, orchestrator"
    )
    expect(await processes()).toEqual(["web running", "workers running", "orchestrator running"])
    // What systemd and a reboot start from then on.
    const kept = await loadProcessManifest(manifestPath)
    expect(kept.services.map(({ name }) => name)).toEqual(["web", "workers", "orchestrator"])
    expect(kept.heldBack).toBeUndefined()
  })
})

describe("log lines", () => {
  const path = "/home/deploy/northline/run/logs/northline-workers-0.log"
  const render = (line: string) =>
    renderProcessLogLine({ path, line }, { label: "workers", labelWidth: 8 })

  test("print compactly in local time", () => {
    const at = new Date(2026, 8, 30, 18, 13, 55).toISOString()
    expect(render(`[${at}] [stdout] sync running`)).toBe("18:13:55 workers  sync running")
    expect(render(`[${at}] [stderr] database failed`)).toBe(
      "18:13:55 workers  stderr database failed"
    )
    expect(render(`[${at}] start northline-workers#0 pid=20738`)).toBe(
      "18:13:55 workers  started pid=20738"
    )
    expect(render(`[${at}] exit code=1 signal=null`)).toBe("18:13:55 workers  exited code=1")
    expect(render(`[${at}] [stdout] `)).toBeNull()
    expect(render(`[${at}] [stdout] \x1B[2K\x1B[1A\x1B[2K\x1B[GSixb API started`)).toBe(
      "18:13:55 workers  Sixb API started"
    )
    expect(render(`[${at}] [stdout] \x1B[2K\x1B[1A`)).toBeNull()
  })
})
