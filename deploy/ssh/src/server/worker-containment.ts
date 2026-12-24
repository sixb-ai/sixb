import { mkdir, readFile, writeFile } from "node:fs/promises"
import { totalmem } from "node:os"
import { join } from "node:path"
import { isWorker, type ProcessServiceManifest } from "./manifest"

/**
 * Keeps a worker's memory and CPU use away from the web server and the orchestrator beside it.
 *
 * Each worker instance runs in its own cgroup with a memory limit. One that reaches it is stopped by
 * the kernel and restarted by the supervisor; nothing outside that cgroup can be picked. The worker
 * reads the limit as it starts, and sizes DuckDB from it (`readMachine` in `@sixb/core`).
 *
 * A cgroup with a limited child holds no process itself, so the supervisor moves to one of its own,
 * where the other services start too:
 *
 *   sixb-<name>@blue.service/
 *     main/        the supervisor, web, the orchestrator, scripts
 *     workers-0/   memory.max
 *
 * This needs cgroup v2 and `Delegate=yes` in the slot's unit.
 */
export interface WorkerCgroups {
  /** The memory every service shares: the unit's own limit, as a preview's has, or the server's. */
  readonly memoryBytes: number
  /** Makes an instance's cgroup with this limit, or updates it. Returns its directory. */
  readonly limit: (name: string, memoryBytes: number) => Promise<string>
}

const MIB = 1024 * 1024
const CGROUP_ROOT = "/sys/fs/cgroup"

/** What each process beside the workers is left. Live ones use between 190 MB and 1.4 GB. */
const OTHER_PROCESS_MEMORY = 750 * MIB

/** Below the web server and the orchestrator, which stay at 0. */
const WORKER_NICE = 10

/**
 * The highest score: when the whole server runs out of memory, as it can while a deploy runs the old
 * and the new workers, the kernel stops a worker first. The other services have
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
    async limit(name, memoryBytes) {
      const directory = join(unit, name)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, "memory.max"), String(memoryBytes))
      return directory
    },
  }
}

/**
 * A worker instance's memory: what the other processes leave, and at least half of what they all
 * share for the workers together. `maxMemory` replaces it.
 */
export function workerMemoryBytes(
  service: ProcessServiceManifest,
  services: readonly ProcessServiceManifest[],
  sharedBytes: number
): number {
  const stated = service.maxMemory ? parseMemoryLimit(service.maxMemory) : null
  if (stated) return stated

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

/** How many times the kernel has killed a process of this cgroup for want of memory. */
export async function outOfMemoryKills(cgroup: string): Promise<number> {
  try {
    const events = await readFile(join(cgroup, "memory.events"), "utf8")
    return Number(events.match(/^oom_kill (\d+)$/m)?.[1] ?? 0)
  } catch {
    return 0
  }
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
