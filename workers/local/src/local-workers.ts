import { readFileSync } from "node:fs"
import { availableParallelism, totalmem } from "node:os"
import {
  type RunningWorker,
  type StartedWorker,
  WORKER_SIZES,
  type WorkerProvider,
  type WorkerRequest,
  type WorkerSize,
} from "@sixb/core/workers"

export interface LocalWorkersOptions {
  /**
   * The CPUs its workers may take together, each its size's. Defaults to the container's limit,
   * else half the machine's, and never less than one `small` worker's.
   */
  readonly maxCpu?: number
  /**
   * The memory its workers may take together, in GB, each its size's. Defaults to the container's
   * limit, else half the machine's, and never less than one `small` worker's.
   */
  readonly maxMemoryGb?: number
  /**
   * The command that runs `sixb`, before a worker's arguments. Defaults to the one this process
   * runs: its runtime and script.
   */
  readonly sixb?: readonly string[]
}

/**
 * A worker gets 60 s to let what it holds finish, then hands the rest back and exits. Past this it
 * is killed.
 */
const KILL_AFTER_MS = 70_000

const GB = 1024 ** 3

interface LocalWorker extends StartedWorker {
  readonly process: Bun.Subprocess
}

/**
 * Runs workers as child processes of the orchestrator, while their sizes' CPU and memory fit its
 * budget beside the workers already running. Each one's output joins the orchestrator's, each
 * line prefixed with the worker's id. A worker whose orchestrator is gone stops on its own.
 */
export class LocalWorkers implements WorkerProvider {
  private readonly options: LocalWorkersOptions
  private readonly workers = new Map<string, LocalWorker>()
  /**
   * Workers asked to stop. One that exits by a signal was asked to, by SIGTERM before it listened
   * for it, or by SIGKILL past its drain, so its exit is not reported as out of memory.
   */
  private readonly stopping = new Set<string>()
  private closed = false
  private budget: { readonly cpu: number; readonly memoryGb: number } | null = null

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

  async stop(id: string): Promise<void> {
    const worker = this.workers.get(id)
    if (!worker || this.stopping.has(id)) return

    this.stopping.add(id)
    worker.process.kill("SIGTERM")

    const killer = setTimeout(() => {
      console.error(`[SixbLocalWorkers] ${id}: still running after its drain; killing it.`)
      worker.process.kill("SIGKILL")
    }, KILL_AFTER_MS)
    killer.unref()
    void worker.exited.finally(() => clearTimeout(killer))
  }

  async close(): Promise<void> {
    this.closed = true
    const workers = [...this.workers.values()]

    await Promise.all(workers.map((worker) => this.stop(worker.id)))
    await Promise.all(workers.map((worker) => worker.exited))
  }

  private fits(size: WorkerSize): boolean {
    const { cpu, memoryGb } = this.limits()
    let usedCpu = WORKER_SIZES[size].cpu
    let usedMemoryGb = WORKER_SIZES[size].memoryGb

    for (const worker of this.workers.values()) {
      usedCpu += WORKER_SIZES[worker.size].cpu
      usedMemoryGb += WORKER_SIZES[worker.size].memoryGb
    }
    return usedCpu <= cpu && usedMemoryGb <= memoryGb
  }

  private spawn(request: WorkerRequest): LocalWorker {
    const command = [...(this.options.sixb ?? thisSixb()), ...request.args]
    const child = Bun.spawn(command, {
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })

    const prefix = `[${request.id}] `
    const output = Promise.all([
      prefixLines(child.stdout, prefix, process.stdout),
      prefixLines(child.stderr, prefix, process.stderr),
    ])

    const exited = child.exited.then(async (code) => {
      await output.catch(() => {})
      this.workers.delete(request.id)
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

  /** Read on first use, not when built: only the orchestrator starts workers. */
  private limits(): { readonly cpu: number; readonly memoryGb: number } {
    // A machine too small for half to hold one small worker still runs one at a time.
    const { small } = WORKER_SIZES
    this.budget ??= {
      cpu: this.options.maxCpu ?? Math.max(defaultCpu(), small.cpu),
      memoryGb: this.options.maxMemoryGb ?? Math.max(defaultMemoryGb(), small.memoryGb),
    }
    return this.budget
  }
}

/** How this process was started, without its arguments: `sixb` under its runtime. */
function thisSixb(): readonly string[] {
  const script = process.argv[1]
  return script ? [process.execPath, script] : [process.execPath]
}

/** The container's CPU limit, else half the machine's CPUs. */
function defaultCpu(): number {
  return containerCpu() ?? availableParallelism() / 2
}

/** The container's memory limit, else half the machine's memory. */
function defaultMemoryGb(): number {
  const constrained = process.constrainedMemory?.() ?? 0
  // Without a limit, Bun reports none, or a number past the machine's memory.
  if (constrained > 0 && constrained < totalmem()) return constrained / GB
  return totalmem() / 2 / GB
}

/**
 * cgroup v2's `cpu.max`: `max 100000` for no limit, or a quota and its period, so `200000 100000`
 * is 2 CPUs. Nothing outside Linux.
 */
function containerCpu(): number | undefined {
  try {
    const [quota, period] = readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim().split(/\s+/)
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
