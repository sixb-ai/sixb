import { mkdir, readFile, writeFile } from "node:fs/promises"
import { totalmem } from "node:os"
import { join } from "node:path"
import { isWorker, type ProcessServiceManifest } from "./manifest"
import { isMissing } from "./state"

/**
 * Keeps a worker's memory and CPU use away from the web server, the orchestrator and the agents
 * beside it.
 *
 * Each worker instance runs in its own cgroup with a memory limit. One that reaches it is stopped by
 * the kernel and restarted by the supervisor; nothing outside that cgroup can be picked. The worker
 * reads the limit as it starts, and sizes DuckDB from it (`readMachine` in `@sixb/core`).
 *
 * A cgroup with a limited child holds no process itself, so the supervisor moves to one of its own,
 * where the other services start too:
 *
 *   sixb-<name>@blue.service/
 *     main/        the supervisor, web, the orchestrator, agents, scripts
 *     workers-0/   memory.max
 *
 * This needs cgroup v2 and `Delegate=yes` in the slot's unit.
 */
export interface WorkerCgroups {
  /** The memory every service shares: the unit's own limit, as a preview's has, or the server's. */
  readonly memoryBytes: number
  /**
   * Makes an instance's cgroup ready for a new process, with this limit and nothing left of the
   * process before it. Returns its directory.
   */
  readonly prepare: (name: string, memoryBytes: number) => Promise<string>
}

/** How often the kernel has killed a process of a cgroup for want of memory. */
export interface MemoryKills {
  readonly count: number
  /** Times the cgroup reached its own limit, rather than the server or the unit reaching theirs. */
  readonly atOwnLimit: number
}

const MIB = 1024 * 1024
const CGROUP_ROOT = "/sys/fs/cgroup"

/** What each process beside the workers is left. Live ones use between 190 MB and 1.4 GB. */
const OTHER_PROCESS_MEMORY = 750 * MIB

/** Below the web server and the orchestrator, which stay at 0. */
const WORKER_NICE = 10

/**
 * The highest score: when the whole server runs out of memory, as it can while a deploy runs two web
 * servers, the kernel stops a worker first. The other services have
 * systemd's default, 200 at most.
 */
const WORKER_OOM_SCORE = 1000

/** Moves the supervisor aside and lets its cgroup's children have a memory limit. */
export async function openWorkerCgroups(
  host: {
    readonly root: string
    readonly self: string
    readonly pid: number
    readonly memoryBytes: number
  } = {
    root: CGROUP_ROOT,
    self: "/proc/self/cgroup",
    pid: process.pid,
    memoryBytes: totalmem(),
  }
): Promise<WorkerCgroups> {
  const path = (await readFile(host.self, "utf8")).match(/^0::(\/.+)$/m)?.[1]
  if (!path) throw new Error("this process has no cgroup v2 of its own")

  const unit = join(host.root, path)
  const controllers = (await readFile(join(unit, "cgroup.controllers"), "utf8")).split(/\s+/)
  if (!controllers.includes("memory")) throw new Error("its cgroup has no memory controller")

  await mkdir(join(unit, "main"), { recursive: true })
  await writeFile(join(unit, "main", "cgroup.procs"), String(host.pid))
  await writeFile(join(unit, "cgroup.subtree_control"), "+memory")

  // Without a limit it reads `max`.
  const unitLimit = Number(await readFile(join(unit, "memory.max"), "utf8"))

  return {
    memoryBytes: Number.isNaN(unitLimit) ? host.memoryBytes : Math.min(host.memoryBytes, unitLimit),
    async prepare(name, memoryBytes) {
      const directory = join(unit, name)
      await mkdir(directory, { recursive: true })
      // The kernel kills one process at the limit. What that one started, such as a shell
      // command, runs on, and its memory would count against the next worker.
      await setIfSupported(join(directory, "cgroup.kill"), "1")
      await writeFile(join(directory, "memory.max"), String(memoryBytes))
      // With swap, a worker past its limit would slow down the whole server instead of stopping.
      await setIfSupported(join(directory, "memory.swap.max"), "0")
      return directory
    },
  }
}

/** Writes a cgroup setting, unless this kernel lacks it: `cgroup.kill` came with Linux 5.14. */
async function setIfSupported(path: string, value: string): Promise<void> {
  try {
    await writeFile(path, value, { flag: "r+" })
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

/**
 * A worker instance's memory: what the other processes leave, and at least half of what they all
 * share for the workers together. `maxMemory` replaces it, up to all of what they share: a preview
 * takes production's, and can have less memory than that.
 */
export function workerMemoryBytes(
  service: ProcessServiceManifest,
  services: readonly ProcessServiceManifest[],
  sharedBytes: number
): number {
  const stated = service.maxMemory ? parseMemoryLimit(service.maxMemory) : null
  if (stated) return Math.min(stated, sharedBytes)

  const others = countInstances(services.filter((other) => !isWorker(other)))
  const together = Math.max(sharedBytes / 2, sharedBytes - others * OTHER_PROCESS_MEMORY)

  return Math.floor(together / countInstances(services.filter(isWorker)))
}

/** The processes that divide the server's memory between them. A project's own scripts don't. */
export function countSixbProcesses(services: readonly ProcessServiceManifest[]): number {
  return countInstances(services.filter(({ kind }) => kind !== "script"))
}

/**
 * The command that starts a worker: enters its cgroup, then becomes the worker, so the limit holds
 * from its first allocation and the pid stays the one the supervisor signals.
 */
export function containedCommand(
  service: Pick<ProcessServiceManifest, "command" | "args">,
  cgroup: string | undefined
): { readonly command: string; readonly args: string[] } {
  const enter = cgroup ? ['echo $$ > "$0/cgroup.procs" || exit 1'] : []
  const script = [
    ...enter,
    `{ echo ${WORKER_OOM_SCORE} > /proc/self/oom_score_adj; } 2> /dev/null`,
    `exec nice -n ${WORKER_NICE} "$@"`,
  ].join("\n")

  return {
    command: "/bin/sh",
    args: ["-c", script, cgroup ?? "sh", service.command, ...service.args],
  }
}

export async function readMemoryKills(cgroup: string): Promise<MemoryKills> {
  const events = await readFile(join(cgroup, "memory.events"), "utf8").catch(() => "")
  const count = (event: string) =>
    Number(events.match(new RegExp(`^${event} (\\d+)$`, "m"))?.[1] ?? 0)

  return { count: count("oom_kill"), atOwnLimit: count("oom") }
}

export function parseMemoryLimit(value: string): number | null {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(b|k|kb|m|mb|g|gb)?$/i)
  if (!match) return null
  const unit = (match[2] ?? "b").toLowerCase()[0]
  const multiplier = unit === "g" ? 1024 ** 3 : unit === "m" ? 1024 ** 2 : unit === "k" ? 1024 : 1
  return Math.round(Number(match[1]) * multiplier)
}

function countInstances(services: readonly ProcessServiceManifest[]): number {
  return services.reduce((total, { instances }) => total + instances, 0)
}
