import type { KindWorker } from "@sixb/core/internal/workers"
import { SixbCliError } from "../lib/errors"
import { type LoadedSixbHost, loadSixbFromEntry } from "../lib/loadSixb"
import { resolveRuntimeEntry } from "../lib/production"
import { resolveDrainTimeoutMs, runUntilSignal, stopQuietly } from "../lib/role-lifecycle"

// Leaves 10 s inside the default 70 s kill timeout for abort finalization and provider shutdown.
const DEFAULT_WORKER_DRAIN_TIMEOUT_MS = 60_000

import { recordApiPublicOrigin, stopSixbProviders, waitForWorkerFailure } from "../lib/runtime"
import { assertShareableProviders } from "../lib/shareable-providers"
import { migrateStorageForRole } from "../lib/storage-migration"
import { unmetWorkerRequirements, workerKindContext, workerKindNamed } from "../lib/worker-kinds"
import { printStopping, renderCliError, renderStatic, roleView, startTask } from "../ui"

export interface WorkerOptions {
  entry?: string
  noMigrate?: boolean
  workerType?: string
  apiPublicOrigin?: string
}

export async function runWorker(options: WorkerOptions = {}) {
  process.env.NODE_ENV = "production"

  const kind = workerKindNamed(options.workerType)
  const entry = await resolveRuntimeEntry({ entry: options.entry })

  const app = startTask("worker", "Loading runtime")

  let sixb: LoadedSixbHost | null = null
  let worker: KindWorker | null = null

  try {
    sixb = await loadSixbFromEntry(entry)
    recordApiPublicOrigin(sixb, options.apiPublicOrigin)

    assertShareableProviders(sixb, "worker")

    // Before the migration, which is the first thing here that changes something: this used to
    // bring the schema up to date and then refuse to run.
    const context = workerKindContext(sixb, { apiPublicOrigin: options.apiPublicOrigin })
    const [unmet] = unmetWorkerRequirements(sixb, [kind], context)
    if (unmet) {
      throw new SixbCliError(
        `[SixbCLI] \`sixb serve worker ${kind.kind}\` cannot start: it ${unmet.reason}.`
      )
    }

    const migration = await migrateStorageForRole(sixb, {
      role: "worker",
      noMigrate: options.noMigrate,
      onStart: () => app.step("Migrating storage"),
    })

    app.step("Starting worker")

    worker = kind.create(sixb, context)
    await worker.start()

    const workerId = `${kind.kind}-worker-${sixb.id}`
    app.stop()
    await renderStatic(
      roleView({
        command: `worker ${kind.kind}`,
        name: sixb.id,
        items: [
          { label: "worker", value: workerId },
          { label: "slots", value: String(worker.concurrency) },
        ],
        storage: migration.summary,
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
