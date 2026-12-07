import { writeFile } from "node:fs/promises"
import {
  isWorkerSize,
  type KindWorker,
  WORKER_SIZE_ENV,
  WORKER_SIZES,
  type WorkerSize,
  workerBudget,
} from "@sixb/core/internal/workers"
import { SixbCliError } from "../lib/errors"
import { type LoadedSixbHost, loadSixbFromEntry } from "../lib/loadSixb"
import { resolveRuntimeEntry } from "../lib/production"
import { resolveDrainTimeoutMs, runUntilSignal, stopQuietly } from "../lib/role-lifecycle"
import { recordApiPublicOrigin, stopSixbProviders } from "../lib/runtime"
import { assertShareableProviders } from "../lib/shareable-providers"
import { migrateStorageForRole } from "../lib/storage-migration"
import { unmetWorkerRequirements, workerKindContext, workerKindNamed } from "../lib/worker-kinds"
import { printStopping, renderCliError, renderStatic, roleView, startTask } from "../ui"

// Leaves 10 s inside the default 70 s kill timeout for abort finalization and provider shutdown.
const DEFAULT_WORKER_DRAIN_TIMEOUT_MS = 60_000
/**
 * Past its drain, how long a stopping worker has to close its providers before it exits anyway: a
 * worker whose orchestrator is gone has no one to kill it.
 */
const EXIT_AFTER_DRAIN_MS = 5_000
/** What its orchestrator sends a worker to retire it: see `listenForRetire`. */
const RETIRE_SIGNAL = "SIGUSR2"
/** How often a worker checks that the process that started it is still there. */
const PARENT_CHECK_MS = 1_000

export interface WorkerOptions {
  entry?: string
  noMigrate?: boolean
  workerType?: string
  /** small, medium, large or xlarge. Defaults to small. */
  size?: string
  apiPublicOrigin?: string
}

/**
 * One kind of work at one size, in a process of its own: what the orchestrator starts when work
 * waits. It claims only its size, holds itself to its memory, and exits once it has been idle,
 * once it is over its memory, or once it is told to stop, letting what it holds finish.
 */
export async function runWorker(options: WorkerOptions = {}) {
  process.env.NODE_ENV = "production"

  const kind = workerKindNamed(options.workerType)
  const size = workerSizeNamed(options.size)
  // Set before anything loads, for what sizes itself to it: DuckDB's threads and memory.
  process.env[WORKER_SIZE_ENV] = size
  // Read before loading, which takes seconds: an orchestrator gone by then is gone already.
  const parent = process.ppid
  const retired = listenForRetire()
  let retiredEarly = false
  void retired.then(() => {
    retiredEarly = true
  })
  const entry = await resolveRuntimeEntry({ entry: options.entry })

  outliveOutput()
  await volunteerForOutOfMemoryKill()
  const app = startTask("worker", "Loading runtime")

  let sixb: LoadedSixbHost | null = null
  let worker: KindWorker | null = null

  try {
    sixb = await loadSixbFromEntry(entry)
    recordApiPublicOrigin(sixb, options.apiPublicOrigin)

    assertShareableProviders(sixb, "worker")

    // Before the migration, which is the first thing here that changes something: this used to
    // bring the schema up to date and then refuse to run.
    const context = workerKindContext(sixb, {
      apiPublicOrigin: options.apiPublicOrigin,
      budget: workerBudget(size),
    })
    const [unmet] = unmetWorkerRequirements(sixb, [kind], context)
    if (unmet) {
      throw new SixbCliError(
        `[SixbCLI] \`sixb worker ${kind.kind}\` cannot start: it ${unmet.reason}.`
      )
    }

    const migration = await migrateStorageForRole(sixb, {
      role: "worker",
      noMigrate: options.noMigrate,
      onStart: () => app.step("Migrating storage"),
    })

    // Retired, or orphaned, while it loaded: the room it was started for is wanted elsewhere.
    if (retiredEarly || process.ppid !== parent) {
      app.stop()
      await stopSixbProviders(sixb)
      process.exit(0)
    }

    app.step("Starting worker")

    const started = kind.create(sixb, context)
    worker = started
    await started.start()

    app.stop()
    await renderStatic(
      roleView({
        command: `worker ${kind.kind}`,
        name: sixb.id,
        items: [
          { label: "size", value: size },
          { label: "slots", value: String(started.concurrency) },
        ],
        storage: migration.summary,
      })
    )

    const parentGone = new AbortController()
    const watching = watchParent(parent, parentGone)
    try {
      await Promise.race([
        runUntilSignal(
          async (signal) => {
            printStopping("worker")
            exitAfterDrain()
            if (signal === "SIGTERM") await drain(started)
            else await stopQuietly(() => started.stop())
          },
          { onInterrupt: () => void stopQuietly(() => started.stop()) }
        ),
        // Done on its own: idle, or over its memory. It rejects once its restarts run out.
        started.wait(),
        // An orchestrator that is gone starts nothing more, so its workers drain and go.
        new Promise<void>((resolve) => {
          parentGone.signal.addEventListener(
            "abort",
            () => {
              printStopping("worker")
              exitAfterDrain()
              void drain(started).then(resolve)
            },
            { once: true }
          )
        }),
        // Retired to make room: what it holds finishes, however long that takes.
        retired.then(async () => {
          printStopping("worker")
          await stopQuietly(async () => {
            await started.drain()
          })
        }),
      ])
    } finally {
      clearInterval(watching)
    }

    await stopSixbProviders(sixb)
    sixb = null
    // Whatever a provider left open, the orchestrator counts this worker until it is gone.
    process.exit(0)
  } catch (error) {
    app.stop()
    await stopQuietly(() => worker?.stop() ?? Promise.resolve())
    if (sixb) {
      await stopSixbProviders(sixb)
    }
    await renderCliError(error)
    process.exit(1)
  }
}

function workerSizeNamed(name: string | undefined): WorkerSize {
  if (name === undefined) return "small"
  if (isWorkerSize(name)) return name
  throw new Error(
    `[SixbWorker] Unknown size '${name}'. Use one of ${Object.keys(WORKER_SIZES).join(", ")}.`
  )
}

/** Lets what the worker holds finish, and past the drain timeout hands the rest back. */
async function drain(worker: KindWorker): Promise<void> {
  const timeoutMs = resolveDrainTimeoutMs(DEFAULT_WORKER_DRAIN_TIMEOUT_MS)
  await stopQuietly(async () => {
    await worker.drain(timeoutMs)
  })
}

/**
 * Resolves once the orchestrator retires this worker to make room for older work: it claims
 * nothing more, lets what it holds finish without a deadline, and exits. Listened for before
 * anything loads, and for good, since the signal's default action ends the process. Windows has no
 * such signal; there the orchestrator sends SIGTERM, which drains.
 */
function listenForRetire(): Promise<void> {
  if (process.platform === "win32") return new Promise<void>(() => {})
  return new Promise<void>((resolve) => process.on(RETIRE_SIGNAL, () => resolve()))
}

/** Exits once the drain and a little more have passed, whatever is still open. */
function exitAfterDrain(): void {
  const ms = resolveDrainTimeoutMs(DEFAULT_WORKER_DRAIN_TIMEOUT_MS) + EXIT_AFTER_DRAIN_MS
  setTimeout(() => {
    console.error(`[SixbWorker] Still running ${ms / 1000} s after it was told to stop; exiting.`)
    process.exit(1)
  }, ms).unref()
}

/**
 * Aborts `gone` once this process is handed to another parent: the process that started it
 * exited, however it did.
 */
function watchParent(parent: number, gone: AbortController): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    if (process.ppid === parent) return
    clearInterval(timer)
    gone.abort()
  }, PARENT_CHECK_MS)
  timer.unref()
  return timer
}

/**
 * Keeps the worker running once nothing reads its output. Its output is a pipe to the orchestrator,
 * and after the orchestrator dies each write fails with EPIPE, which Bun answers by exiting at
 * once, quietly and mid-run, unless something listens. Output is best-effort here; finishing the
 * runs it holds is not.
 */
function outliveOutput(): void {
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {})
}

/**
 * Asks Linux to kill this process first when the machine runs out of memory, before the database
 * or the API: a worker's work is handed back and retried, theirs is not. Raising one's own score
 * needs no privilege; elsewhere there is nothing to set.
 */
async function volunteerForOutOfMemoryKill(): Promise<void> {
  if (process.platform !== "linux") return
  await writeFile("/proc/self/oom_score_adj", "1000").catch((error: unknown) => {
    console.warn("[SixbWorker] Could not raise this worker's out-of-memory score.", error)
  })
}
