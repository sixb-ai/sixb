import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir, totalmem } from "node:os"
import { join } from "node:path"
import {
  type RunningWorker,
  type StartedWorker,
  WORKER_MEMORY_ENV,
  WORKER_SIZES,
  type WorkerProvider,
  type WorkerRequest,
  type WorkerSize,
} from "@sixb/core/workers"

export interface LocalWorkersOptions {
  /**
   * The CPUs its workers may take together, each its size's. Defaults to every CPU of the machine,
   * or of its container.
   */
  readonly maxCpu?: number
  /**
   * The memory its workers may take together, in GB, each its size's. Defaults to the machine's,
   * or its container's, less a quarter (at least 1 GB, or half below 2 GB, and at most 4 GB) for
   * the orchestrator, the API and the database.
   */
  readonly maxMemoryGb?: number
  /**
   * The command that runs `sixb`, before a worker's arguments. Defaults to the one this process
   * runs: its runtime and script.
   */
  readonly sixb?: readonly string[]
}

/**
 * Stopping, a worker gets 60 s to let what it holds finish, then hands the rest back and exits.
 * Past this it is killed.
 */
const KILL_AFTER_MS = 70_000
/** How long a worker's last lines may take to arrive after it exits, before its exit is told. */
const OUTPUT_AFTER_EXIT_MS = 1_000
/** How often, on Linux, the orchestrator reads each worker's memory: see `watchMemory`. */
const MEMORY_WATCH_MS = 20
/** How far past its memory, as a share of it, a worker grows before the orchestrator kills it. */
const KILL_PAST_SHARE = 0.1
/** What `sixb worker` takes as "retire": finish what you hold, however long, and exit. */
const RETIRE_SIGNAL = process.platform === "win32" ? "SIGTERM" : "SIGUSR2"

const GB = 1024 ** 3
const MB = 1024 ** 2

interface LocalWorker extends StartedWorker {
  readonly process: Bun.Subprocess
}

interface Budget {
  readonly cpu: number
  readonly memoryGb: number
  /** The most memory one worker gets, below its size on a small machine. */
  readonly workerMemoryGb: number
}

/**
 * Runs workers as child processes of the orchestrator, while their sizes' CPU and memory fit its
 * budget beside the workers already running, its own and those any other orchestrator on this
 * machine left running. Each one's output joins the orchestrator's, each line prefixed with the
 * worker's id. A worker whose orchestrator is gone stops on its own.
 */
export class LocalWorkers implements WorkerProvider {
  private readonly options: LocalWorkersOptions
  private readonly workers = new Map<string, LocalWorker>()
  /**
   * Workers asked to stop or retire. One that exits by a signal was asked to, by a signal it was
   * not yet listening for, or by SIGKILL past its drain, so its exit is not reported as out of
   * memory.
   */
  private readonly stopping = new Set<string>()
  private closed = false
  private unrecorded = false
  private budget: Budget | null = null

  constructor(options: LocalWorkersOptions = {}) {
    for (const name of ["maxCpu", "maxMemoryGb"] as const) {
      const value = options[name]
      if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
        throw new Error(`[SixbLocalWorkers] ${name} is ${value}. Use a positive number.`)
      }
    }
    this.options = options
  }

  cannotRun(size: WorkerSize): string | null {
    const { cpu, memoryGb } = this.limits()
    const needs = WORKER_SIZES[size]
    if (needs.cpu <= cpu && needs.memoryGb <= memoryGb) return null

    return (
      `a ${size} worker needs ${needs.cpu} CPU and ${needs.memoryGb} GB, and LocalWorkers has ` +
      `${round(cpu)} CPU and ${round(memoryGb)} GB in all. Raise maxCpu and maxMemoryGb, or ask ` +
      "for a smaller size."
    )
  }

  describe(): string {
    const { cpu, memoryGb, workerMemoryGb } = this.limits()
    // Raised to one small worker's memory, it runs one at a time, held to what the machine spares.
    if (workerMemoryGb < memoryGb) {
      return `${round(cpu)} CPU · ${round(workerMemoryGb)} GB, one worker at a time`
    }
    return `${round(cpu)} CPU · ${round(memoryGb)} GB`
  }

  async start(request: WorkerRequest): Promise<StartedWorker | null> {
    if (this.closed) return null
    if (this.workers.has(request.id)) {
      throw new Error(`[SixbLocalWorkers] A worker named '${request.id}' is already running.`)
    }
    if (!this.fits(request.size)) return null

    const worker = this.spawn(request)
    this.workers.set(worker.id, worker)
    const { id, kind, size, startedAt, exited } = worker
    return { id, kind, size, startedAt, exited }
  }

  async running(): Promise<readonly RunningWorker[]> {
    return [...this.workers.values()].map(({ id, kind, size, startedAt }) => ({
      id,
      kind,
      size,
      startedAt,
    }))
  }

  async retire(id: string): Promise<void> {
    const worker = this.workers.get(id)
    if (!worker || this.stopping.has(id)) return

    this.stopping.add(id)
    worker.process.kill(RETIRE_SIGNAL)
  }

  async close(): Promise<void> {
    this.closed = true
    const workers = [...this.workers.values()]

    for (const worker of workers) this.stop(worker)
    await Promise.all(workers.map((worker) => worker.exited))
  }

  /** Drains one worker, retiring or not, and kills it past its drain. */
  private stop(worker: LocalWorker): void {
    this.stopping.add(worker.id)
    worker.process.kill("SIGTERM")

    const killer = setTimeout(() => {
      console.error(`[SixbLocalWorkers] ${worker.id}: still running after its drain; killing it.`)
      worker.process.kill("SIGKILL")
    }, KILL_AFTER_MS)
    killer.unref()
    void worker.exited.finally(() => clearTimeout(killer))
  }

  private fits(size: WorkerSize): boolean {
    const { cpu, memoryGb } = this.limits()
    const sizes = [size, ...[...this.workers.values()].map((worker) => worker.size)]
    sizes.push(...othersRunning(new Set([...this.workers.values()].map(pidOf))))

    const usedCpu = sizes.reduce((sum, each) => sum + WORKER_SIZES[each].cpu, 0)
    const usedMemoryGb = sizes.reduce((sum, each) => sum + WORKER_SIZES[each].memoryGb, 0)
    return usedCpu <= cpu && usedMemoryGb <= memoryGb
  }

  private spawn(request: WorkerRequest): LocalWorker {
    const command = [...(this.options.sixb ?? thisSixb()), ...request.args]
    const workerMemoryMb = Math.floor(this.limits().workerMemoryGb * 1024)
    const child = Bun.spawn(command, {
      env: { ...process.env, [WORKER_MEMORY_ENV]: String(workerMemoryMb) },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const record = this.record(child.pid, request.size)
    this.watchMemory(
      request.id,
      child,
      Math.min(WORKER_SIZES[request.size].memoryGb * GB, workerMemoryMb * MB)
    )

    const prefix = `[${request.id}] `
    const output = Promise.all([
      prefixLines(child.stdout, prefix, process.stdout),
      prefixLines(child.stderr, prefix, process.stderr),
    ]).catch(() => {})

    const exited = child.exited.then(async (code) => {
      // Gone from the count at once: a process it started may hold its output open for longer.
      this.workers.delete(request.id)
      if (record) removeQuietly(record)
      await Promise.race([output, Bun.sleep(OUTPUT_AFTER_EXIT_MS)])

      const asked = this.stopping.delete(request.id)
      if (!(asked && child.signalCode)) reportExit(request.id, code, child.signalCode)
      return child.signalCode ? null : code
    })

    return {
      id: request.id,
      kind: request.kind,
      size: request.size,
      startedAt: new Date(),
      process: child,
      exited,
    }
  }

  /**
   * Kills a worker grown a tenth past its memory. Over its memory, a worker aborts what it holds
   * itself; but a run allocating fast holds the worker's thread, so the worker cannot read its
   * memory in time, and the system's out-of-memory killer acts instead, which may take the API or
   * the database with it. The orchestrator's thread is free to read it. What the worker held is
   * claimed again once its lease lapses, as after any lost worker. Linux only: elsewhere nothing
   * reads another process's memory this cheaply, and nothing kills more than the worker.
   */
  private watchMemory(id: string, child: Bun.Subprocess, memoryBytes: number): void {
    if (process.platform !== "linux") return

    const limit = memoryBytes * (1 + KILL_PAST_SHARE)
    const timer = setInterval(() => {
      const rss = residentBytes(child.pid)
      if (rss === null || rss <= limit) return

      clearInterval(timer)
      // Its kill is told here, not again as a likely out-of-memory one.
      this.stopping.add(id)
      console.error(
        `[SixbLocalWorkers] ${id}: used ${Math.round(rss / MB)} MB of its ${Math.round(memoryBytes / MB)} MB; killing it before the system has to.`
      )
      child.kill("SIGKILL")
    }, MEMORY_WATCH_MS)
    timer.unref()
    void child.exited.finally(() => clearInterval(timer))
  }

  /**
   * Records a worker for every other `LocalWorkers` on this machine to count, and returns the
   * record's path. One that cannot be written is said once: the worker runs, counted here only.
   */
  private record(pid: number, size: WorkerSize): string | null {
    try {
      return recordWorker(pid, size)
    } catch (error) {
      if (!this.unrecorded) {
        console.warn(
          `[SixbLocalWorkers] Could not record workers in ${recordsDir()}, so another orchestrator on this machine won't count them.`,
          error
        )
      }
      this.unrecorded = true
      return null
    }
  }

  /** Read on first use, not when built: only the orchestrator starts workers. */
  private limits(): Budget {
    if (this.budget) return this.budget

    // A machine too small to spare one small worker's memory still runs one at a time, held to
    // what the machine can spare.
    const { small } = WORKER_SIZES
    const spareGb = spareMemoryGb()
    this.budget = {
      cpu: this.options.maxCpu ?? Math.max(machineCpu(), small.cpu),
      memoryGb: this.options.maxMemoryGb ?? Math.max(spareGb, small.memoryGb),
      workerMemoryGb: this.options.maxMemoryGb ?? spareGb,
    }
    return this.budget
  }
}

/** How this process was started, without its arguments: `sixb` under its runtime. */
function thisSixb(): readonly string[] {
  const script = process.argv[1]
  return script ? [process.execPath, script] : [process.execPath]
}

function pidOf(worker: LocalWorker): number {
  return worker.process.pid
}

/**
 * Where every `LocalWorkers` on this machine records the workers it starts, one file per process,
 * so each counts the others': two orchestrators, one restarting while the last one's workers
 * finish, never take the machine twice over. Read where it is used, as `TMPDIR` may change.
 */
function recordsDir(): string {
  return join(tmpdir(), "sixb-workers")
}

/** Records a worker this process started, and returns the record's path. */
function recordWorker(pid: number, size: WorkerSize): string {
  const dir = recordsDir()
  // Shared as the temporary folder itself is, so orchestrators running as other users can record
  // theirs too, each removing only its own.
  if (mkdirSync(dir, { recursive: true }) !== undefined) chmodSync(dir, 0o1777)
  const path = join(dir, `${pid}.json`)
  writeFileSync(path, JSON.stringify({ size }))
  return path
}

/** The sizes of the workers recorded by other processes that still run, stale records removed. */
function othersRunning(own: ReadonlySet<number>): WorkerSize[] {
  let names: string[]
  try {
    names = readdirSync(recordsDir())
  } catch {
    return []
  }

  return names.flatMap((name) => {
    const pid = Number.parseInt(name, 10)
    if (!Number.isSafeInteger(pid) || own.has(pid)) return []
    const path = join(recordsDir(), name)
    try {
      const { size } = JSON.parse(readFileSync(path, "utf8")) as { size?: unknown }
      if (isRunningWorker(pid) && typeof size === "string" && size in WORKER_SIZES) {
        return [size as WorkerSize]
      }
    } catch {
      // Being written or removed: counted at the next start.
      return []
    }
    removeQuietly(path)
    return []
  })
}

/** Removes a record, unless another user's process wrote it: that one is left. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {}
}

/** Whether `pid` still runs, and on Linux is still a `sixb worker`, not a process given its id. */
function isRunningWorker(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (error) {
    // Another user's process: it runs.
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false
  }
  if (process.platform !== "linux") return true
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes("worker")
  } catch {
    return false
  }
}

/** Every CPU of the machine this process may use, or its container's limit when that is lower. */
function machineCpu(): number {
  return Math.min(availableParallelism(), cgroupCpu() ?? Number.POSITIVE_INFINITY)
}

/**
 * The machine's memory, or its container's, less what the orchestrator, the API and the database
 * keep: a quarter, at least 1 GB, or half of a machine under 2 GB, and at most 4 GB. On 1 GB, a
 * worker gets 512 MB: held to it, it gives work back before the system kills anything.
 */
function spareMemoryGb(): number {
  const constrained = process.constrainedMemory?.() ?? 0
  // Without a limit, Bun reports none, or a number past the machine's memory.
  const total = (constrained > 0 && constrained < totalmem() ? constrained : totalmem()) / GB
  const kept = Math.min(Math.max(total / 4, Math.min(total / 2, 1)), 4)
  return total - kept
}

/**
 * The lowest cgroup v2 CPU limit over this process's cgroup and each one above it. Each level's
 * `cpu.max` is `max 100000` for no limit, or a quota and its period, so `200000 100000` is 2 CPUs.
 * Nothing outside Linux, or without a limit.
 */
function cgroupCpu(): number | undefined {
  let path: string
  try {
    // cgroup v2 has the one line `0::/system.slice/app.service`; in a container, often `0::/`.
    const line = readFileSync("/proc/self/cgroup", "utf8")
      .split("\n")
      .find((entry) => entry.startsWith("0::"))
    if (line === undefined) return undefined
    path = line.slice(3)
  } catch {
    return undefined
  }

  let lowest: number | undefined
  for (let dir = path; ; dir = dir.slice(0, dir.lastIndexOf("/"))) {
    const cpus = readCpuMax(join("/sys/fs/cgroup", dir, "cpu.max"))
    if (cpus !== undefined) lowest = Math.min(lowest ?? cpus, cpus)
    if (dir === "" || dir === "/") return lowest
  }
}

function readCpuMax(path: string): number | undefined {
  try {
    const [quota, period] = readFileSync(path, "utf8").trim().split(/\s+/)
    const cpus = Number(quota) / Number(period)
    return Number.isFinite(cpus) && cpus > 0 ? cpus : undefined
  } catch {
    return undefined
  }
}

/** Copies a worker's output line by line, each line behind its prefix. */
async function prefixLines(
  stream: ReadableStream<Uint8Array>,
  prefix: string,
  to: NodeJS.WriteStream
): Promise<void> {
  const decoder = new TextDecoder()
  let pending = ""

  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true })
    const lines = pending.split("\n")
    pending = lines.pop() ?? ""
    if (lines.length > 0) to.write(lines.map((line) => `${prefix}${line}\n`).join(""))
  }

  pending += decoder.decode()
  if (pending) to.write(`${prefix}${pending}\n`)
}

/** Exit 0 is a worker done, idle or full; anything else says why it went. */
/** A process's resident memory, from `/proc`, or null once it is gone. */
function residentBytes(pid: number): number | null {
  try {
    const kb = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "utf-8"))?.[1]
    return kb === undefined ? null : Number(kb) * 1024
  } catch {
    return null
  }
}

function reportExit(id: string, code: number, signal: Bun.Subprocess["signalCode"]): void {
  if (code === 0) return
  if (signal === "SIGKILL") {
    console.error(`[SixbLocalWorkers] ${id}: killed, likely out of memory.`)
    return
  }
  console.error(`[SixbLocalWorkers] ${id}: exited with ${signal ?? `code ${code}`}.`)
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}
