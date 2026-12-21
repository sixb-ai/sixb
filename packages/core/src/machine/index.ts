import { readFileSync } from "node:fs"
import { availableParallelism, totalmem } from "node:os"

export {
  CATALOG_CONNECTIONS_PER_LAKE_OPERATION,
  type ConnectionBudget,
  connectionsFor,
  type ProcessRole,
  readApplicationName,
  readConnectionBudget,
  STORAGE_CONNECTIONS_OUTSIDE_POOL,
} from "./connections"

/** What this process may use of the machine it runs on. */
export interface Machine {
  /** Cores: the host's, or its cgroup's CPU quota when lower, rounded up. */
  readonly cpus: number
  /** Memory in MiB, once divided between the processes that share it. */
  readonly memoryMb: number
}

/** Where `readMachine` looks: the host's own numbers, the cgroup files and the environment. */
export interface MachineProbe {
  readonly cores: number
  readonly memoryBytes: number
  readonly env: Readonly<Record<string, string | undefined>>
  /** A file's text, or `undefined` when it cannot be read. */
  readonly readFile: (path: string) => string | undefined
}

const MIB = 1024 * 1024
const CGROUP_ROOT = "/sys/fs/cgroup"

/**
 * Sixb processes on one host when nothing says otherwise: the web server, the orchestrator and a
 * worker group, as a project deployed on one machine runs.
 */
const DEFAULT_HOST_PROCESSES = 3

/**
 * The cores and memory this process may use.
 *
 * A container, or a systemd unit, limits a process through its cgroup, which the host's numbers
 * ignore: a 2-CPU container on a 16-core host reports 16 cores. Every cgroup from the process's
 * own up to the root is read, and the lowest limit wins; a host without cgroups (macOS, Windows)
 * reports its own numbers.
 *
 * Processes divide memory, which runs out, and not cores, which the system shares between them. A
 * cgroup's memory belongs to this process: one container runs one service. The host's is shared by
 * the project's services. `SIXB_HOST_PROCESSES` says otherwise, in both cases.
 */
export function readMachine(probe: MachineProbe = hostProbe()): Machine {
  const limits = cgroupLimits(probe.readFile)
  const cpus = Math.max(1, Math.min(probe.cores, limits.cpus))

  const memoryBytes = Math.min(probe.memoryBytes, limits.memoryBytes)
  const limited = limits.memoryBytes < probe.memoryBytes
  const processes = statedHostProcesses(probe.env) ?? (limited ? 1 : DEFAULT_HOST_PROCESSES)

  return { cpus, memoryMb: Math.max(1, Math.floor(memoryBytes / processes / MIB)) }
}

function hostProbe(): MachineProbe {
  return {
    cores: availableParallelism(),
    memoryBytes: totalmem(),
    env: process.env,
    readFile: (path) => {
      try {
        return readFileSync(path, "utf8")
      } catch {
        // No such cgroup file: no limit there, or no cgroups at all.
        return undefined
      }
    },
  }
}

function statedHostProcesses(env: MachineProbe["env"]): number | undefined {
  const stated = env.SIXB_HOST_PROCESSES?.trim()
  if (!stated) {
    return undefined
  }

  const processes = Number(stated)
  if (!Number.isSafeInteger(processes) || processes < 1) {
    throw new Error(`[Sixb] SIXB_HOST_PROCESSES must be a positive integer, got '${stated}'.`)
  }

  return processes
}

/** The lowest CPU quota and memory limit on the way from this process's cgroup to the root. */
function cgroupLimits(readFile: MachineProbe["readFile"]): Limits {
  let cpus = Number.POSITIVE_INFINITY
  let memoryBytes = Number.POSITIVE_INFINITY

  // cgroup v2: one hierarchy, `0::/path` in /proc/self/cgroup.
  for (const directory of cgroupV2Directories(readFile)) {
    cpus = Math.min(cpus, cpuQuota(readFile(`${directory}/cpu.max`)))
    memoryBytes = Math.min(memoryBytes, byteLimit(readFile(`${directory}/memory.max`)))
  }

  // cgroup v1: a container sees its own cgroup at the root of each controller.
  const quota = readFile(`${CGROUP_ROOT}/cpu/cpu.cfs_quota_us`)?.trim()
  const period = readFile(`${CGROUP_ROOT}/cpu/cpu.cfs_period_us`)?.trim()
  cpus = Math.min(cpus, cpuQuota(`${quota} ${period}`))
  memoryBytes = Math.min(
    memoryBytes,
    byteLimit(readFile(`${CGROUP_ROOT}/memory/memory.limit_in_bytes`))
  )

  return { cpus, memoryBytes }
}

interface Limits {
  readonly cpus: number
  readonly memoryBytes: number
}

function cgroupV2Directories(readFile: MachineProbe["readFile"]): readonly string[] {
  const line = readFile("/proc/self/cgroup")
    ?.split("\n")
    .find((entry) => entry.startsWith("0::"))
  if (line === undefined) return []

  const parts = line.slice(3).trim().split("/").filter(Boolean)

  return [
    CGROUP_ROOT,
    ...parts.map((_, index) => `${CGROUP_ROOT}/${parts.slice(0, index + 1).join("/")}`),
  ]
}

/** A `<quota> <period>` pair, as `cpu.max` holds it. A fractional quota rounds up. */
function cpuQuota(text: string | undefined): number {
  const [quota, period] = (text ?? "").trim().split(/\s+/).map(Number)
  if (quota === undefined || period === undefined || !(quota > 0) || !(period > 0)) {
    return Number.POSITIVE_INFINITY
  }

  return Math.ceil(quota / period)
}

/** A limit in bytes, or none for `max`, a missing file or anything unreadable. */
function byteLimit(text: string | undefined): number {
  const value = Number(text?.trim())
  return Number.isFinite(value) && value > 0 ? value : Number.POSITIVE_INFINITY
}
