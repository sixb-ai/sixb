import { SixbCliError } from "../lib/errors"
import type { LoadedSixbHost } from "../lib/loadSixb"
import { loadProductionSixb } from "../lib/production"
import { resolveDrainTimeoutMs, runUntilSignal, stopQuietly } from "../lib/role-lifecycle"

// Leaves 10 s inside the default 70 s kill timeout for abort finalization and provider shutdown.
const DEFAULT_WORKER_DRAIN_TIMEOUT_MS = 60_000

import { stopSixbProviders, waitForWorkerFailure } from "../lib/runtime"
import { separateBrokerWarnings } from "../lib/shareable-providers"
import { migrateStorageForRole } from "../lib/storage-migration"
import {
  resolveSingleWorkerConcurrency,
  resolveSubagentConcurrency,
} from "../lib/worker-concurrency"
import {
  agentRuntimeRequired,
  createWorkerForType,
  resolveWorkerTypeToStart,
  unmetWorkerRequirement,
  type WorkerProcess,
} from "../lib/worker-registry"
import { withWorkerSlots } from "../lib/worker-slots"
import { printStopping, renderCliError, renderStatic, roleView, startTask } from "../ui"

export interface WorkerOptions {
  entry?: string
  noMigrate?: boolean
  workerType?: string
  publicOrigin?: string
  concurrency?: string
  subagentConcurrency?: string
  subagentConcurrencyPerRun?: string
}

export async function runWorker(options: WorkerOptions = {}) {
  process.env.NODE_ENV = "production"

  const workerType = resolveWorkerTypeToStart(options.workerType)
  const workerConcurrency = resolveSingleWorkerConcurrency(workerType, options.concurrency)
  const subagents = resolveSubagentConcurrency({
    perWorker: options.subagentConcurrency,
    perRun: options.subagentConcurrencyPerRun,
  })
  const app = startTask("worker", "Loading runtime")

  let sixb: LoadedSixbHost | null = null
  let worker: WorkerProcess | null = null

  try {
    const loaded = await loadProductionSixb({
      entry: options.entry,
      role: "worker",
      publicOrigin: options.publicOrigin,
    })
    sixb = loaded.sixb

    // Before the migration, which is the first thing here that changes something: this used to
    // bring the schema up to date and then refuse to run.
    const unmet = unmetWorkerRequirement(
      workerType,
      {
        agentApiBaseUrl: options.publicOrigin,
      },
      agentRuntimeRequired(sixb.definitions),
      sixb
    )
    if (unmet) {
      throw new SixbCliError(
        `[SixbCLI] \`sixb serve worker ${workerType}\` cannot start: it ${unmet}.`
      )
    }

    const migration = await migrateStorageForRole(sixb, {
      role: "worker",
      noMigrate: options.noMigrate,
      onStart: () => app.step("Migrating storage"),
    })

    app.step("Starting worker")

    worker = createWorkerForType(sixb, workerType, {
      agentApiBaseUrl: options.publicOrigin,
      workerConcurrency: withWorkerSlots(workerConcurrency, sixb),
      ...subagents,
    })
    await worker.start()

    const workerId = `${workerType}-worker-${sixb.id}`
    app.stop()
    await renderStatic(
      roleView({
        command: `worker ${workerType}`,
        name: sixb.id,
        items: [
          { label: "worker", value: workerId },
          { label: "concurrency", value: String(worker.concurrency) },
        ],
        storage: migration.summary,
        warnings: separateBrokerWarnings(sixb, [workerType]),
      })
    )

    await Promise.race([
      runUntilSignal(
        async (signal) => {
          app.stop()
          printStopping("worker")
          if (signal === "SIGTERM") {
            const timeoutMs = resolveDrainTimeoutMs(DEFAULT_WORKER_DRAIN_TIMEOUT_MS)
            await stopQuietly(async () => {
              await worker?.drain(timeoutMs)
            })
          } else {
            await stopQuietly(() => worker?.stop() ?? Promise.resolve())
          }
          if (sixb) {
            await stopSixbProviders(sixb)
          }
          sixb = null
        },
        {
          onInterrupt: () => {
            void stopQuietly(() => worker?.stop() ?? Promise.resolve())
          },
        }
      ),
      waitForWorkerFailure(worker),
    ])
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
