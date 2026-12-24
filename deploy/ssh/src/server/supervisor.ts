import { type ChildProcess, spawn } from "node:child_process"
import type { WriteStream } from "node:fs"
import { mkdir, readdir, readFile, rm } from "node:fs/promises"
import { resolve } from "node:path"
import type { Readable } from "node:stream"
import { openProcessLog, processLogPath, rotateLogIfLarge } from "./logs"
import {
  controlDir,
  finishesItsWork,
  isExclusiveService,
  isWorker,
  loadProcessManifest,
  type ProcessManifest,
  type ProcessServiceManifest,
  responseDir,
  saveProcessManifest,
  statePath,
  withEveryService,
} from "./manifest"
import { askReadiness, readyUrl, unreadyReason, waitUntilReady } from "./readiness"
import {
  isMissing,
  isPidRunning,
  type ProcessInstanceState,
  type ProcessInstanceStatus,
  type ProcessState,
  readProcessState,
  writeFileAtomically,
  writeProcessState,
} from "./state"
import {
  containedCommand,
  countSixbProcesses,
  type MemoryKills,
  openWorkerCgroups,
  parseMemoryLimit,
  readMemoryKills,
  type WorkerCgroups,
  workerMemoryBytes,
} from "./worker-containment"

export type SupervisorCommand = "restart" | "start" | "stop"

const LINUX_CLOCK_TICKS_PER_SECOND = 100
/** How often memory, CPU, and log sizes are checked. */
const SAMPLE_INTERVAL_MS = 5_000
const MAX_RESTART_DELAY_MS = 30_000
/** How often a restarted web server is asked whether the rest may start, once a second. */
const HELD_BACK_READY_ATTEMPTS = 15
/** How long a retiring release's web server, agents and workers may finish their work. */
const DRAIN_TIMEOUT_MS = 300_000
/** SIGINT comes this long before SIGKILL, so a draining role can still record its partial work. */
export const INTERRUPT_LEAD_MS = 10_000

/** A draining process gets the drain window, or its own kill timeout when longer. */
export function drainKillTimeoutMs(killTimeoutMs: number): number {
  return Math.max(killTimeoutMs, DRAIN_TIMEOUT_MS)
}

interface SupervisorRequest {
  readonly id: string
  readonly type: SupervisorCommand
  readonly service?: string
  /** For a stop: whether its processes get the whole drain window, as when their slot retires. */
  readonly drain?: boolean
}

interface SupervisorResponse {
  readonly id: string
  readonly ok: boolean
  readonly message?: string
}

interface ManagedInstance {
  readonly key: string
  readonly service: ProcessServiceManifest
  readonly instance: number
  readonly child: ChildProcess
  readonly logPath: string
  /** A worker's own cgroup, where the kernel enforces its memory limit. */
  readonly memory?: WorkerMemory
  log: WriteStream
  startedAt: string
  stoppedAt?: string
  status: ProcessInstanceStatus
  restarts: number
  stopping: boolean
  exited: boolean
  /** Whether the child's output streams have ended. */
  closed: boolean
  cpuPercent?: number
  cpuSample?: CpuSample
  memoryBytes?: number
  restartTimer?: ReturnType<typeof setTimeout>
  lastExitCode?: number | null
  lastSignal?: NodeJS.Signals | null
  lastError?: string
}

interface WorkerMemory {
  readonly cgroup: string
  readonly limitBytes: number
  /** The kills its cgroup had counted when this process started. */
  readonly killsBefore: MemoryKills
}

interface CpuSample {
  readonly processSeconds: number
  readonly sampledAtMs: number
}

/**
 * Runs every process one slot's manifest lists, restarting any that exit, and answers control
 * requests. One per slot, started by the slot's `systemd --user` service; stopping that service
 * lets the web server, the agents and the workers finish their work for up to five minutes.
 *
 * Requests arrive as files in `run/control` followed by `SIGUSR2`, so a caller needs nothing but
 * the file system and the supervisor's pid from `run/state.json`. The supervisor answers in
 * `run/responses`.
 */
export async function runSupervisor(manifestPath: string): Promise<void> {
  await new Supervisor(manifestPath, await loadProcessManifest(manifestPath)).run()
}

/** Asks a slot's running supervisor to restart, start or stop services. */
export async function sendSupervisorCommand(
  manifest: Pick<ProcessManifest, "runDir">,
  type: SupervisorCommand,
  options: {
    readonly service?: string
    readonly drain?: boolean
    readonly timeoutMs?: number
  } = {}
): Promise<string> {
  const state = await readProcessState(statePath(manifest))
  if (!state || !isPidRunning(state.supervisorPid)) {
    throw new Error("[SshTarget] The deployment's supervisor is not running.")
  }

  const id = `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}`
  await mkdir(controlDir(manifest), { recursive: true })
  await writeFileAtomically(
    resolve(controlDir(manifest), `${id}.json`),
    `${JSON.stringify({
      id,
      type,
      ...(options.service ? { service: options.service } : {}),
      ...(options.drain ? { drain: true } : {}),
    })}\n`
  )
  process.kill(state.supervisorPid, "SIGUSR2")

  const response = await waitForResponse(
    resolve(responseDir(manifest), `${id}.json`),
    options.timeoutMs ?? 90_000
  )
  if (!response.ok) throw new Error(response.message ?? "[SshTarget] The supervisor refused.")
  return response.message ?? type
}

class Supervisor {
  private readonly managed = new Map<string, ManagedInstance>()
  /** Instances on their way into `managed`. */
  private readonly starting = new Map<string, Promise<void>>()
  /** The control requests being answered. */
  private readonly answering = new Set<string>()
  private readonly restartCounts = new Map<string, number>()
  private shuttingDown = false
  private sampleTimer: ReturnType<typeof setInterval> | null = null
  private resolveStopped: (() => void) | null = null
  private stateWrites: Promise<void> = Promise.resolve()
  private workerCgroups: WorkerCgroups | null = null

  constructor(
    private readonly manifestPath: string,
    private manifest: ProcessManifest
  ) {}

  async run(): Promise<void> {
    await mkdir(this.manifest.logDir, { recursive: true })
    await mkdir(controlDir(this.manifest), { recursive: true })
    await mkdir(responseDir(this.manifest), { recursive: true })
    process.once("SIGINT", () => void this.shutdown())
    process.once("SIGTERM", () => void this.shutdown())
    process.on("SIGUSR2", () => void this.handleControlRequests())
    this.workerCgroups = await this.openWorkerCgroups()

    for (const desired of desiredInstances(this.manifest)) {
      if (this.manifest.holdExclusive && isExclusiveService(desired.service)) continue
      await this.startInstance(desired.service, desired.instance)
    }
    // Requests written while the supervisor was starting would otherwise wait for a signal.
    await this.handleControlRequests()
    this.sampleTimer = setInterval(() => void this.sample(), SAMPLE_INTERVAL_MS)

    await new Promise<void>((resolveStopped) => {
      this.resolveStopped = resolveStopped
    })
  }

  /** Null where a worker can't have its own memory limit: it then shares the server's. */
  private async openWorkerCgroups(): Promise<WorkerCgroups | null> {
    if (!this.allServices().some(isWorker)) return null
    try {
      return await openWorkerCgroups()
    } catch (error) {
      console.warn(`[SshTarget] Workers run without a memory limit: ${errorMessage(error)}`)
      return null
    }
  }

  /** The release's services, with those a failed deploy left stopped. */
  private allServices(): readonly ProcessServiceManifest[] {
    return withEveryService(this.manifest).services
  }

  private async limitWorkerMemory(
    service: ProcessServiceManifest,
    instance: number
  ): Promise<WorkerMemory | undefined> {
    if (!this.workerCgroups || !isWorker(service)) return undefined
    const { memoryBytes } = this.workerCgroups
    const limitBytes = workerMemoryBytes(service, this.allServices(), memoryBytes)
    try {
      const cgroup = await this.workerCgroups.prepare(`${service.name}-${instance}`, limitBytes)
      return { cgroup, limitBytes, killsBefore: await readMemoryKills(cgroup) }
    } catch (error) {
      console.warn(
        `[SshTarget] ${service.name}#${instance} runs without a memory limit: ${errorMessage(error)}`
      )
      return undefined
    }
  }

  /** Starts an instance unless it runs or is starting: a crash and a request can both ask for it. */
  private startInstance(service: ProcessServiceManifest, instance: number): Promise<void> {
    const key = instanceKey(service.processName, instance)
    if (this.managed.has(key)) return Promise.resolve()

    const underWay = this.starting.get(key)
    if (underWay) return underWay

    const start = this.launch(key, service, instance).finally(() => this.starting.delete(key))
    this.starting.set(key, start)
    return start
  }

  private async launch(
    key: string,
    service: ProcessServiceManifest,
    instance: number
  ): Promise<void> {
    const logPath = processLogPath(this.manifest, service.processName, instance)
    const log = await openProcessLog(logPath)
    const memory = await this.limitWorkerMemory(service, instance)
    // A restart already under way when shutdown began must not leave a process behind.
    if (this.shuttingDown) {
      log.end()
      return
    }
    const { command, args } = isWorker(service)
      ? containedCommand(service, memory?.cgroup)
      : { command: service.command, args: [...service.args] }
    // A limit is this process's alone. Without one, it takes its part of the server.
    const hostProcesses = memory ? 1 : countSixbProcesses(this.allServices())
    const child = spawn(command, args, {
      cwd: this.manifest.cwd,
      env: { ...process.env, SIXB_HOST_PROCESSES: String(hostProcesses), ...service.env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const managed: ManagedInstance = {
      key,
      service,
      instance,
      child,
      log,
      logPath,
      ...(memory ? { memory } : {}),
      startedAt: new Date().toISOString(),
      status: "running",
      restarts: this.restartCounts.get(key) ?? 0,
      stopping: false,
      exited: false,
      closed: false,
    }

    this.managed.set(key, managed)
    log.write(
      `[${managed.startedAt}] start ${service.processName}#${instance} pid=${child.pid ?? "unknown"}\n`
    )
    this.pipeOutput(managed, child.stdout, "stdout")
    this.pipeOutput(managed, child.stderr, "stderr")
    child.on("error", (error) => {
      managed.lastError = error.message
      managed.status = "exited"
      void this.writeState()
    })
    // Lifecycle follows `exit`: Bun does not always emit `close` for a child killed right after
    // it started. `close` only decides when the log may end; see `endLog`.
    child.once("close", () => {
      managed.closed = true
    })
    child.on("exit", (code, signal) => void this.handleExit(managed, code, signal))

    await this.writeState()
  }

  private async handleExit(
    managed: ManagedInstance,
    code: number | null,
    signal: NodeJS.Signals | null
  ): Promise<void> {
    managed.exited = true
    managed.lastExitCode = code
    managed.lastSignal = signal
    managed.stoppedAt = new Date().toISOString()
    managed.status = managed.stopping ? "stopped" : "exited"
    managed.log.write(
      `[${managed.stoppedAt}] exit code=${code ?? "null"} signal=${signal ?? "null"}\n`
    )
    await this.explainMemoryKill(managed)
    void endLog(managed)

    if (this.shuttingDown || managed.stopping) {
      if (this.managed.get(managed.key) === managed) this.managed.delete(managed.key)
      await this.writeState()
      return
    }

    // Back off a process that keeps exiting: each restart waits one delay longer, up to 30s.
    const restarts = (this.restartCounts.get(managed.key) ?? 0) + 1
    this.restartCounts.set(managed.key, restarts)
    managed.restarts = restarts
    const delay = Math.min(managed.service.restartDelayMs * restarts, MAX_RESTART_DELAY_MS)
    managed.restartTimer = setTimeout(() => {
      if (this.managed.get(managed.key) !== managed) return
      this.managed.delete(managed.key)
      void this.startInstance(managed.service, managed.instance)
    }, delay)
    await this.writeState()
  }

  /** Says why a worker the kernel killed at its limit is gone: its own log ends without a word. */
  private async explainMemoryKill(managed: ManagedInstance): Promise<void> {
    const { memory } = managed
    if (!memory || managed.lastSignal !== "SIGKILL") return
    const kills = await readMemoryKills(memory.cgroup)
    if (kills.count === memory.killsBefore.count) return

    const limit = formatBytes(memory.limitBytes)
    managed.lastError =
      kills.atOwnLimit > memory.killsBefore.atOwnLimit
        ? `ran out of memory: its limit is ${limit}`
        : `stopped because the whole deployment or server ran out of memory, below its own limit of ${limit}`
    managed.log.write(`[${new Date().toISOString()}] ${managed.lastError}\n`)
  }

  private async stopManaged(
    managed: ManagedInstance,
    timeoutMs = managed.service.killTimeoutMs
  ): Promise<void> {
    if (managed.restartTimer) clearTimeout(managed.restartTimer)
    managed.stopping = true

    const remove = () => {
      if (this.managed.get(managed.key) === managed) this.managed.delete(managed.key)
    }

    // Tracked here rather than read from `child.exitCode`, which Bun does not always set.
    if (managed.exited) {
      remove()
      await this.writeState()
      return
    }

    managed.status = "stopping"
    await this.writeState()
    await new Promise<void>((resolveStop) => {
      // The child can exit during the state write above, and its `exit` has then already fired.
      if (managed.exited) {
        resolveStop()
        return
      }
      // Give draining roles 10s before SIGKILL to escalate via SIGINT and record partial work.
      const interruptTimer =
        timeoutMs > 15_000
          ? setTimeout(() => {
              if (!managed.exited) managed.child.kill("SIGINT")
            }, timeoutMs - INTERRUPT_LEAD_MS)
          : undefined
      const killTimer = setTimeout(() => {
        if (!managed.exited) managed.child.kill("SIGKILL")
      }, timeoutMs)
      // A child killed as it started may never report its exit; stopping must still finish.
      const giveUp = setTimeout(done, timeoutMs + 2_000)
      function done() {
        if (interruptTimer) clearTimeout(interruptTimer)
        clearTimeout(killTimer)
        clearTimeout(giveUp)
        resolveStop()
      }
      managed.child.once("exit", done)
      managed.child.kill("SIGTERM")
    })
    remove()
    // The exit listener queues its state write asynchronously. Publish the final state before
    // the control request can acknowledge the stop, including when the exit event never arrives.
    await this.writeState()
  }

  private async handleControlRequests(): Promise<void> {
    let entries: string[]
    try {
      entries = await readdir(controlDir(this.manifest))
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }

    for (const entry of entries.filter((name) => name.endsWith(".json"))) {
      // Two signals can both find a request: only one of them answers it.
      if (this.answering.has(entry)) continue
      this.answering.add(entry)
      const path = resolve(controlDir(this.manifest), entry)

      // The id is read first: a request this supervisor cannot run, such as a command newer than
      // it, still gets an answer, so its client fails at once instead of waiting out its timeout.
      let id: string | null = null
      try {
        const body: unknown = JSON.parse(await readFile(path, "utf8"))
        id = requestId(body)

        const request = parseRequest(body)
        await rm(path, { force: true })
        await this.writeResponse(request.id, true, await this.handleRequest(request))
      } catch (error) {
        await rm(path, { force: true })
        if (id) await this.writeResponse(id, false, errorMessage(error))
      } finally {
        this.answering.delete(entry)
      }
    }
  }

  private async handleRequest(request: SupervisorRequest): Promise<string> {
    const services = this.manifest.services.filter(
      (service) => !request.service || service.name === request.service
    )
    if (services.length === 0) {
      if (this.manifest.heldBack?.some(({ name }) => name === request.service)) {
        throw new Error(
          `[SshTarget] '${request.service}' stays stopped since a failed deploy. Restarting the ` +
            "whole deployment starts it, if this release still fits the database."
        )
      }
      throw new Error(
        `[SshTarget] No service named '${request.service}'. ` +
          `Services: ${this.manifest.services.map((service) => service.name).join(", ")}.`
      )
    }
    const names = new Set(services.map((service) => service.name))
    // One that is just starting has to be stopped too.
    await Promise.allSettled(this.starting.values())
    const running = [...this.managed.values()].filter((managed) => names.has(managed.service.name))

    if (request.drain) {
      await this.drain(running)
    } else if (request.type !== "start") {
      // Together: one that crashed would otherwise start again while another is still stopping.
      await Promise.all(running.map((managed) => this.stopManaged(managed)))
    }
    if (request.type !== "stop") {
      for (const desired of desiredInstances(this.manifest)) {
        if (!names.has(desired.service.name) || this.managed.has(desired.key)) continue
        this.restartCounts.delete(desired.key)
        await this.startInstance(desired.service, desired.instance)
      }
    }

    const done = `${request.type === "stop" ? "stopped" : `${request.type}ed`} ${[...names].join(", ")}`
    if (request.type === "stop" || request.service || !this.manifest.heldBack) return done
    return `${done}\n${await this.startHeldBack(this.manifest.heldBack)}`
  }

  /** Starts what a failed deploy left stopped, once the web server says the release still fits. */
  private async startHeldBack(heldBack: readonly ProcessServiceManifest[]): Promise<string> {
    const names = heldBack.map(({ name }) => name).join(", ")
    const url = readyUrl(this.manifest)
    const readiness =
      url &&
      (await waitUntilReady(url, HELD_BACK_READY_ATTEMPTS, {
        readiness: askReadiness,
        sleep: Bun.sleep,
      }))
    if (!readiness || readiness.status !== "ready") {
      return `${names} stay stopped, because ${unreadyReason(readiness || null)}`
    }

    // From here on, systemd and a reboot start them too.
    this.manifest = withEveryService(this.manifest)
    await saveProcessManifest(this.manifestPath, this.manifest)
    for (const desired of desiredInstances({ ...this.manifest, services: heldBack })) {
      await this.startInstance(desired.service, desired.instance)
    }
    return `started ${names}`
  }

  private async writeResponse(id: string, ok: boolean, message: string): Promise<void> {
    await mkdir(responseDir(this.manifest), { recursive: true })
    await writeFileAtomically(
      resolve(responseDir(this.manifest), `${id}.json`),
      `${JSON.stringify({ id, ok, message } satisfies SupervisorResponse)}\n`
    )
  }

  private async sample(): Promise<void> {
    for (const managed of [...this.managed.values()]) {
      const pid = managed.child.pid
      if (!pid || managed.status !== "running") continue
      await this.rotateLog(managed)
      const cpuSample = await readLinuxCpuSample(pid)
      if (cpuSample) {
        managed.cpuPercent = cpuPercent(managed.cpuSample, cpuSample)
        managed.cpuSample = cpuSample
      }
      const memory = await readLinuxRssBytes(pid)
      if (!memory) continue
      managed.memoryBytes = memory

      // The kernel enforces a worker's limit where it has its own cgroup.
      if (managed.memory) continue
      const limit = managed.service.maxMemory ? parseMemoryLimit(managed.service.maxMemory) : null
      if (limit && memory > limit) {
        managed.lastError = `memory limit exceeded: ${formatBytes(memory)} > ${managed.service.maxMemory}`
        managed.log.write(`[${new Date().toISOString()}] ${managed.lastError}\n`)
        await this.stopManaged(managed)
        this.restartCounts.set(managed.key, managed.restarts + 1)
        await this.startInstance(managed.service, managed.instance)
      }
    }
    await this.writeState()
  }

  private async rotateLog(managed: ManagedInstance): Promise<void> {
    if (!(await rotateLogIfLarge(managed.logPath))) return
    const previous = managed.log
    managed.log = await openProcessLog(managed.logPath)
    previous.end()
  }

  private async shutdown(): Promise<void> {
    if (this.shuttingDown) return
    this.shuttingDown = true
    if (this.sampleTimer) clearInterval(this.sampleTimer)

    // A slot stops when it retires: what runs in it finishes first.
    await this.drain([...this.managed.values()])
    await this.writeState()
    this.resolveStopped?.()
  }

  /** Stops them together, those that take work with the whole drain window to finish it. */
  private async drain(running: readonly ManagedInstance[]): Promise<void> {
    await Promise.all(
      running.map((managed) => {
        const { killTimeoutMs } = managed.service
        return this.stopManaged(
          managed,
          finishesItsWork(managed.service) ? drainKillTimeoutMs(killTimeoutMs) : killTimeoutMs
        )
      })
    )
  }

  /**
   * Queues a snapshot write. Writes run one at a time, each taking its snapshot when it starts,
   * and a failed one is reported rather than stopping the processes it describes.
   */
  private writeState(): Promise<void> {
    this.stateWrites = this.stateWrites
      .then(() => writeProcessState(statePath(this.manifest), this.snapshotState()))
      .catch((error) => console.error(`[SshTarget] Could not write state: ${errorMessage(error)}`))
    return this.stateWrites
  }

  private snapshotState(): ProcessState {
    return {
      version: 1,
      name: this.manifest.name,
      supervisorPid: process.pid,
      updatedAt: new Date().toISOString(),
      ...(this.manifest.slot ? { slot: this.manifest.slot } : {}),
      instances: desiredInstances(withEveryService(this.manifest)).map((desired) =>
        snapshotDesired(this.manifest, desired, this.managed, this.restartCounts)
      ),
    }
  }

  private pipeOutput(
    managed: ManagedInstance,
    stream: Readable | null,
    streamName: "stdout" | "stderr"
  ): void {
    if (!stream) return
    let buffer = ""
    const write = (line: string) => {
      if (managed.log.writableEnded) return
      managed.log.write(`[${new Date().toISOString()}] [${streamName}] ${line}\n`)
    }

    stream.setEncoding("utf8")
    stream.on("data", (chunk: string) => {
      buffer += chunk
      const lines = buffer.split(/\r?\n|\r/)
      buffer = lines.pop() ?? ""
      for (const line of lines) write(line)
    })
    stream.on("end", () => {
      if (buffer) write(buffer)
      buffer = ""
    })
  }
}

function desiredInstances(manifest: ProcessManifest): {
  readonly key: string
  readonly service: ProcessServiceManifest
  readonly instance: number
}[] {
  return manifest.services.flatMap((service) =>
    Array.from({ length: service.instances }, (_, instance) => ({
      key: instanceKey(service.processName, instance),
      service,
      instance,
    }))
  )
}

function snapshotDesired(
  manifest: ProcessManifest,
  desired: {
    readonly key: string
    readonly service: ProcessServiceManifest
    readonly instance: number
  },
  instances: ReadonlyMap<string, ManagedInstance>,
  restarts: ReadonlyMap<string, number>
): ProcessInstanceState {
  const managed = instances.get(desired.key)
  if (managed) return snapshot(managed)
  return {
    service: desired.service.name,
    processName: desired.service.processName,
    instance: desired.instance,
    status: "stopped",
    restarts: restarts.get(desired.key) ?? 0,
    logPath: processLogPath(manifest, desired.service.processName, desired.instance),
  }
}

/** Ends a log once the child's output has drained, or two seconds after it exited. */
async function endLog(managed: ManagedInstance): Promise<void> {
  for (let waited = 0; !managed.closed && waited < 2_000; waited += 50) {
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 50))
  }
  managed.log.end()
}

function snapshot(managed: ManagedInstance): ProcessInstanceState {
  return {
    service: managed.service.name,
    processName: managed.service.processName,
    instance: managed.instance,
    ...(managed.child.pid ? { pid: managed.child.pid } : {}),
    status: managed.status,
    startedAt: managed.startedAt,
    ...(managed.stoppedAt ? { stoppedAt: managed.stoppedAt } : {}),
    restarts: managed.restarts,
    ...(managed.cpuPercent === undefined ? {} : { cpuPercent: managed.cpuPercent }),
    ...(managed.memoryBytes ? { memoryBytes: managed.memoryBytes } : {}),
    ...(managed.lastExitCode === undefined ? {} : { lastExitCode: managed.lastExitCode }),
    ...(managed.lastSignal === undefined ? {} : { lastSignal: managed.lastSignal }),
    ...(managed.lastError ? { lastError: managed.lastError } : {}),
    logPath: managed.logPath,
  }
}

async function waitForResponse(path: string, timeoutMs: number): Promise<SupervisorResponse> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const response = JSON.parse(await readFile(path, "utf8")) as SupervisorResponse
      await rm(path, { force: true })
      return response
    } catch (error) {
      if (!isMissing(error)) throw error
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 100))
  }
  throw new Error("[SshTarget] Timed out waiting for the supervisor to answer.")
}

const VALID_COMMANDS: readonly SupervisorCommand[] = ["restart", "start", "stop"]

function requestId(value: unknown): string | null {
  const id = (value as { readonly id?: unknown } | null)?.id
  return typeof id === "string" ? id : null
}

function parseRequest(value: unknown): SupervisorRequest {
  const request = value as Partial<SupervisorRequest> | null
  if (!request || typeof request.id !== "string") {
    throw new Error("[SshTarget] Invalid supervisor request.")
  }

  if (!VALID_COMMANDS.includes(request.type as SupervisorCommand)) {
    throw new Error(
      `[SshTarget] This supervisor does not know the "${String(request.type)}" command: it is ` +
        "older than the deploy that sent it. Restarting the deployment starts the new one."
    )
  }
  return {
    id: request.id,
    type: request.type as SupervisorCommand,
    ...(typeof request.service === "string" ? { service: request.service } : {}),
    ...(request.type === "stop" && request.drain === true ? { drain: true } : {}),
  }
}

function instanceKey(processName: string, instance: number): string {
  return `${processName}:${instance}`
}

async function readLinuxRssBytes(pid: number): Promise<number | null> {
  try {
    const rssPages = Number((await readFile(`/proc/${pid}/statm`, "utf8")).trim().split(/\s+/)[1])
    return Number.isFinite(rssPages) ? rssPages * 4096 : null
  } catch {
    return null
  }
}

async function readLinuxCpuSample(pid: number): Promise<CpuSample | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8")
    const end = stat.lastIndexOf(") ")
    if (end === -1) return null
    const fields = stat
      .slice(end + 2)
      .trim()
      .split(/\s+/)
    const ticks = Number(fields[11]) + Number(fields[12])
    if (!Number.isFinite(ticks)) return null
    return { processSeconds: ticks / LINUX_CLOCK_TICKS_PER_SECOND, sampledAtMs: Date.now() }
  } catch {
    return null
  }
}

function cpuPercent(previous: CpuSample | undefined, current: CpuSample): number | undefined {
  if (!previous) return undefined
  const processSeconds = current.processSeconds - previous.processSeconds
  const wallSeconds = (current.sampledAtMs - previous.sampledAtMs) / 1000
  if (processSeconds < 0 || wallSeconds <= 0) return undefined
  return Math.max(0, Math.round((processSeconds / wallSeconds) * 1000) / 10)
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}G`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)}M`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}K`
  return `${bytes}B`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
