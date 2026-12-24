import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { getPriority, tmpdir } from "node:os"
import { join } from "node:path"
import type { ProcessServiceKind, ProcessServiceManifest } from "../src/server/manifest"
import {
  containedCommand,
  countSixbProcesses,
  openWorkerCgroups,
  readMemoryKills,
  workerMemoryBytes,
} from "../src/server/worker-containment"

const GIB = 1024 ** 3
const MIB = 1024 ** 2
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function service(
  name: string,
  kind: ProcessServiceKind,
  extra: Partial<ProcessServiceManifest> = {}
): ProcessServiceManifest {
  return {
    name,
    kind,
    processName: `northline-${name}`,
    command: "bun",
    args: ["serve"],
    env: {},
    instances: 1,
    killTimeoutMs: 1_000,
    restartDelayMs: 1_000,
    ...extra,
  }
}

const web = service("web", "http")
const orchestrator = service("orchestrator", "singleton")
const workers = service("workers", "workers")

/** A folder that looks like the cgroup systemd gives a slot's unit. */
async function fakeCgroup(controllers: string, memoryMax = "max") {
  const root = await mkdtemp(join(tmpdir(), "sixb-cgroup-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const unit = join(root, "app.slice", "sixb-northline@blue.service")
  await mkdir(unit, { recursive: true })
  await writeFile(join(unit, "cgroup.controllers"), `${controllers}\n`)
  await writeFile(join(unit, "memory.max"), `${memoryMax}\n`)
  const self = join(root, "self")
  await writeFile(self, "0::/app.slice/sixb-northline@blue.service\n")
  return { unit, host: { root, self, pid: 4242, memoryBytes: 8 * GIB } }
}

describe("a worker's memory limit", () => {
  test("is what the other processes leave, shared by the instances", () => {
    const pair = service("workers", "workers", { instances: 2 })
    const script = service("watcher", "script")

    expect(workerMemoryBytes(workers, [web, orchestrator, workers], 8 * GIB)).toBe(6_692 * MIB)
    expect(workerMemoryBytes(pair, [web, orchestrator, pair], 8 * GIB)).toBe(3_346 * MIB)
    expect(workerMemoryBytes(workers, [web, orchestrator, workers, script], 8 * GIB)).toBe(
      5_942 * MIB
    )
  })

  test("is at least half of the server", () => {
    const agents = service("agents", "agents")

    expect(workerMemoryBytes(workers, [web, orchestrator, agents, workers], 4 * GIB)).toBe(2 * GIB)
    expect(workerMemoryBytes(workers, [web, orchestrator, workers], 2 * GIB)).toBe(GIB)
  })

  test("is `maxMemory` when the project sets it", () => {
    const stated = service("workers", "workers", { maxMemory: "1.5G" })
    expect(workerMemoryBytes(stated, [web, orchestrator, stated], 8 * GIB)).toBe(1.5 * GIB)
  })

  // A preview takes production's `maxMemory`, and has less memory than production.
  test("is never more than what there is to share", () => {
    const stated = service("workers", "workers", { maxMemory: "6G" })
    expect(workerMemoryBytes(stated, [web, orchestrator, stated], 2 * GIB)).toBe(2 * GIB)
  })

  test("counts the processes that share the server, without the project's scripts", () => {
    const pair = service("workers", "workers", { instances: 2 })
    expect(countSixbProcesses([web, orchestrator, pair, service("watcher", "script")])).toBe(4)
  })
})

describe("worker cgroups", () => {
  test("move the supervisor aside, then limit each worker in its own", async () => {
    const { unit, host } = await fakeCgroup("cpu memory pids")

    const cgroups = await openWorkerCgroups(host)
    const directory = await cgroups.prepare("workers-0", GIB)

    expect(await readFile(join(unit, "main", "cgroup.procs"), "utf8")).toBe("4242")
    expect(await readFile(join(unit, "cgroup.subtree_control"), "utf8")).toBe("+memory")
    expect(directory).toBe(join(unit, "workers-0"))
    expect(await readFile(join(directory, "memory.max"), "utf8")).toBe(String(GIB))
  })

  // A preview's unit has a limit of its own: workers sized from the server would pass it together.
  test("share the server's memory, or their unit's when it has a limit", async () => {
    const production = await fakeCgroup("memory")
    const preview = await fakeCgroup("memory", String(2 * GIB))

    expect((await openWorkerCgroups(production.host)).memoryBytes).toBe(8 * GIB)
    expect((await openWorkerCgroups(preview.host)).memoryBytes).toBe(2 * GIB)
  })

  test("refuse a system that can't limit memory, and leave it alone", async () => {
    const { unit, host } = await fakeCgroup("cpu pids")

    const error = await openWorkerCgroups(host).catch((cause) => cause)

    expect(String(error)).toContain("no memory controller")
    expect(await Bun.file(join(unit, "main", "cgroup.procs")).exists()).toBe(false)
  })

  // Linux keeps these files in every cgroup; here they have to exist before they are written.
  test("clear what the last worker left, and keep the next one out of swap", async () => {
    const { unit, host } = await fakeCgroup("memory")
    const cgroups = await openWorkerCgroups(host)
    const directory = join(unit, "workers-0")
    await mkdir(directory)
    await writeFile(join(directory, "cgroup.kill"), "")
    await writeFile(join(directory, "memory.swap.max"), "max")

    await cgroups.prepare("workers-0", GIB)

    expect(await readFile(join(directory, "cgroup.kill"), "utf8")).toStartWith("1")
    expect(await readFile(join(directory, "memory.swap.max"), "utf8")).toStartWith("0")
  })

  test("count the kernel's kills, and those at the cgroup's own limit", async () => {
    const { unit } = await fakeCgroup("memory")
    expect(await readMemoryKills(unit)).toEqual({ count: 0, atOwnLimit: 0 })

    await writeFile(join(unit, "memory.events"), "low 0\nmax 12\noom 3\noom_kill 2\n")
    expect(await readMemoryKills(unit)).toEqual({ count: 2, atOwnLimit: 3 })
  })
})

describe("a worker's command", () => {
  async function run(cgroup: string | undefined) {
    const worker = { command: process.execPath, args: ["-e", PRINT_SELF, "with space"] }
    const { command, args } = containedCommand(worker, cgroup)
    const child = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" })
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
    return { pid: child.pid, exitCode, stdout }
  }
  const PRINT_SELF =
    'console.log(JSON.stringify([process.pid, require("os").getPriority(), process.argv.at(-1)]))'

  // The supervisor signals the pid it started: a shell left in between would take the signal.
  test("becomes the worker under the same pid, at a lower priority, inside its cgroup", async () => {
    const { unit } = await fakeCgroup("memory")

    const { pid, stdout } = await run(unit)

    expect(JSON.parse(stdout)).toEqual([pid, getPriority() + 10, "with space"])
    expect((await readFile(join(unit, "cgroup.procs"), "utf8")).trim()).toBe(String(pid))
  })

  test("starts without a cgroup too", async () => {
    const { pid, stdout } = await run(undefined)
    expect(JSON.parse(stdout)).toEqual([pid, getPriority() + 10, "with space"])
  })

  // It would size itself for a limit that isn't there.
  test("does not start outside the cgroup it was given", async () => {
    const { exitCode, stdout } = await run("/nowhere")
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" })
  })
})
