import { MultiplexedWorker, WORKER_CLASS_OF } from "@sixb/core/internal/workers"
import { type LoadedSixbHost, loadSixbFromEntry } from "../lib/loadSixb"
import { resolveRuntimeEntry } from "../lib/production"
import { resolveDrainTimeoutMs, runUntilSignal, stopQuietly } from "../lib/role-lifecycle"
import { recordApiPublicOrigin, stopSixbProviders } from "../lib/runtime"
import { assertShareableProviders } from "../lib/shareable-providers"
import { migrateStorageForRole } from "../lib/storage-migration"
import { resolveSubagentConcurrency } from "../lib/worker-concurrency"
import { configureWorkerProcessEnv, resolveUnifiedWorkerOptions } from "../lib/worker-options"
import {
  assertWorkerKindsReady,
  createWorkSources,
  omittedWorkerWarnings,
  resolveApplicableWorkerKinds,
} from "../lib/worker-registry"
import { printStopping, renderCliError, renderStatic, roleView, startTask } from "../ui"

// Leaves 10 s inside the default 70 s kill timeout for abort finalization and provider shutdown.
const DEFAULT_WORKER_DRAIN_TIMEOUT_MS = 60_000

export interface WorkerOptions {
  entry?: string
  noMigrate?: boolean
  workerClass?: string
  kinds?: string
  size?: string
  publicOrigin?: string
  concurrency?: string
  realtimeConcurrency?: string
  computeConcurrency?: string
  idleTimeout?: string
  maxJobs?: string
  subagentConcurrency?: string
  subagentConcurrencyPerRun?: string
}

export async function runWorker(options: WorkerOptions = {}) {
  process.env.NODE_ENV = "production"

  const resolved = resolveUnifiedWorkerOptions({
    workerClass: options.workerClass,
    kinds: options.kinds,
    size: options.size,
    concurrency: options.concurrency,
    realtimeConcurrency: options.realtimeConcurrency,
    computeConcurrency: options.computeConcurrency,
    idleTimeout: options.idleTimeout,
    maxJobs: options.maxJobs,
  })
  const subagents = resolveSubagentConcurrency({
    perWorker: options.subagentConcurrency,
    perRun: options.subagentConcurrencyPerRun,
  })
  const entry = await resolveRuntimeEntry({ entry: options.entry })

  // Set default SIXB_WORKER_SIZE, SIXB_WORKER_DUCKDB_DEDICATED, and SIXB_PG_POOL_MAX before
  // importing sixb.config.ts so providers observe them on construction.
  configureWorkerProcessEnv(resolved)

  const app = startTask("worker", "Loading runtime")

  let sixb: LoadedSixbHost | null = null
  let worker: MultiplexedWorker | null = null

  async function stopWorkerAndProviders(drainTimeoutMs?: number) {
    await stopQuietly(async () => {
      if (!worker) return
      if (drainTimeoutMs !== undefined) {
        await worker.drain(drainTimeoutMs)
      } else {
        await worker.stop()
      }
    })
    if (sixb) {
      await stopSixbProviders(sixb)
      sixb = null
    }
  }

  try {
    sixb = await loadSixbFromEntry(entry)
    recordApiPublicOrigin(sixb, options.publicOrigin)

    assertShareableProviders(sixb, "worker")

    const autoSelected = resolved.kinds === undefined
    const selectedKinds = resolved.kinds ?? resolveApplicableWorkerKinds(sixb, resolved.workerClass)

    assertWorkerKindsReady({
      sixb,
      kinds: selectedKinds,
      options: { agentApiBaseUrl: options.publicOrigin, ...subagents },
      autoSelected,
      command: "sixb serve worker",
    })

    const migration = await migrateStorageForRole(sixb, {
      role: "worker",
      noMigrate: options.noMigrate,
      onStart: () => app.step("Migrating storage"),
    })

    app.step("Starting worker")
    const host = sixb
    const sources = createWorkSources(host, selectedKinds, {
      agentApiBaseUrl: options.publicOrigin,
      ...subagents,
    })

    worker = new MultiplexedWorker({
      sources,
      ...(resolved.sizes ? { sizes: resolved.sizes } : {}),
      realtimeConcurrency: resolved.realtimeConcurrency,
      computeConcurrency: resolved.computeConcurrency,
      ...(resolved.idleTimeoutMs !== undefined ? { idleTimeoutMs: resolved.idleTimeoutMs } : {}),
      ...(resolved.maxJobs !== undefined ? { maxJobs: resolved.maxJobs } : {}),
    })
    await worker.start()

    const activeKinds = worker.kinds
    const hasRealtime = activeKinds.some((kind) => WORKER_CLASS_OF[kind] === "realtime")
    const hasCompute = activeKinds.some((kind) => WORKER_CLASS_OF[kind] === "compute")
    const concurrencyLabel =
      hasRealtime && hasCompute
        ? `realtime=${resolved.realtimeConcurrency}, compute=${resolved.computeConcurrency}`
        : hasRealtime
          ? String(resolved.realtimeConcurrency)
          : hasCompute
            ? String(resolved.computeConcurrency)
            : "0"

    const warnings = [
      ...(activeKinds.length === 0
        ? ["No worker kinds are active for this selection; staying idle."]
        : []),
      ...(autoSelected && resolved.workerClass === "all" && !resolved.sizes
        ? omittedWorkerWarnings(host, activeKinds)
        : []),
    ]

    app.stop()
    await renderStatic(
      roleView({
        command: "worker",
        name: sixb.id,
        items: [
          { label: "class", value: resolved.workerClass },
          { label: "kinds", value: activeKinds.length > 0 ? activeKinds.join(", ") : "none" },
          ...(resolved.sizes ? [{ label: "size", value: resolved.sizes.join(", ") }] : []),
          { label: "concurrency", value: concurrencyLabel },
          ...(resolved.maxJobs !== undefined
            ? [{ label: "max jobs", value: String(resolved.maxJobs) }]
            : []),
          ...(options.idleTimeout ? [{ label: "idle timeout", value: options.idleTimeout }] : []),
        ],
        storage: migration.summary,
        warnings,
      })
    )

    const outcome = await Promise.race([
      runUntilSignal(
        async (signal) => {
          app.stop()
          printStopping("worker")
          await stopWorkerAndProviders(
            signal === "SIGTERM"
              ? resolveDrainTimeoutMs(DEFAULT_WORKER_DRAIN_TIMEOUT_MS)
              : undefined
          )
        },
        {
          onInterrupt: () => {
            void stopQuietly(() => worker?.stop() ?? Promise.resolve())
          },
        }
      ).then(() => "signal" as const),
      worker.wait().then(() => "finished" as const),
    ])

    if (outcome === "finished") {
      if (sixb) {
        await stopSixbProviders(sixb)
        sixb = null
      }
      process.exit(0)
    }
  } catch (error) {
    app.stop()
    await stopWorkerAndProviders()
    await renderCliError(error)
    process.exit(1)
  }
}
