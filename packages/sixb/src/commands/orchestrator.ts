import type { WorkerProvider } from "@sixb/core/workers"
import type { LoadedSixbHost } from "../lib/loadSixb"
import { loadProductionSixb } from "../lib/production"
import {
  exitAfter,
  resolveDrainTimeoutMs,
  runUntilSignal,
  stopQuietly,
} from "../lib/role-lifecycle"
import {
  type RunningOrchestratorRuntime,
  startOrchestratorRuntime,
  stopSixbProviders,
} from "../lib/runtime"
import { migrateStorageForRole } from "../lib/storage-migration"
import { onDemandWorkers } from "../lib/worker-kinds"
import { printStopping, renderCliError, renderStatic, roleView, startTask } from "../ui"

/** What `sixb worker` gives what it holds when stopped, unless `SIXB_DRAIN_TIMEOUT_MS` says. */
const WORKER_DRAIN_TIMEOUT_MS = 60_000

export interface OrchestratorOptions {
  entry?: string
  noMigrate?: boolean
}

export async function runOrchestrator(options: OrchestratorOptions = {}) {
  process.env.NODE_ENV = "production"

  const loaded = await loadProductionSixb({ entry: options.entry, role: "orchestrator" })
  const app = startTask("orchestrator", "Starting orchestrator")

  let sixb: LoadedSixbHost | null = loaded.sixb
  let runtime: RunningOrchestratorRuntime | null = null

  try {
    // Before the migration, the first thing here that changes anything.
    const workers = onDemandWorkers(sixb, { entry: loaded.entry })

    const migration = await migrateStorageForRole(sixb, {
      role: "orchestrator",
      noMigrate: options.noMigrate,
      onStart: () => app.step("Migrating storage"),
    })

    runtime = await startOrchestratorRuntime(sixb, { workers })

    app.stop()
    await renderStatic(
      roleView({
        command: "orchestrator",
        name: sixb.id,
        items: [
          { label: "role", value: "event dispatch, cron, upkeep and background jobs" },
          ...(workers ? [{ label: "workers", value: describeWorkers(workers.provider) }] : []),
        ],
        storage: migration.summary,
        warnings: runtime.warnings,
      })
    )

    await Promise.race([
      runUntilSignal(async () => {
        app.stop()
        printStopping("orchestrator")
        // Its workers drain, then get 5 s to exit; past 10 s more, so does it.
        exitAfter(resolveDrainTimeoutMs(WORKER_DRAIN_TIMEOUT_MS) + 15_000, "[SixbOrchestrator]")
        await stopQuietly(() => runtime?.stop() ?? Promise.resolve())
        if (sixb) {
          await stopSixbProviders(sixb)
        }
        sixb = null
      }),
      runtime.waitForWorkerFailure(),
    ])
    // A socket to a database that stopped answering keeps the process alive once all is closed.
    process.exit(0)
  } catch (error) {
    app.stop()
    await stopQuietly(() => runtime?.stop() ?? Promise.resolve())
    if (sixb) {
      await stopSixbProviders(sixb)
    }
    await renderCliError(error)
    process.exit(1)
  }
}

/** Started as work waits, within what its provider says it has room for. */
function describeWorkers(provider: WorkerProvider): string {
  const room = provider.describe?.()
  return room ? `started as work waits, within ${room}` : "started as work waits"
}
