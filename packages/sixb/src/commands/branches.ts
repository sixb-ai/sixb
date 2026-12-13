import type { BranchWorker } from "@sixb/branch-worker"
import { type LoadedSixbHost, loadSixbFromEntry } from "../lib/loadSixb"
import { resolveRuntimeEntry } from "../lib/production"
import { resolveDrainTimeoutMs, runUntilSignal, stopQuietly } from "../lib/role-lifecycle"
import { recordApiPublicOrigin, stopSixbProviders, waitForWorkerFailure } from "../lib/runtime"
import { assertShareableProviders } from "../lib/shareable-providers"
import { migrateStorageForRole } from "../lib/storage-migration"
import { configureRolePoolEnv, parsePositiveIntOption } from "../lib/worker-options"
import { createBranchWorker } from "../lib/worker-registry"
import { printStopping, renderCliError, renderStatic, roleView, startTask } from "../ui"

const DEFAULT_BRANCHES_DRAIN_TIMEOUT_MS = 60_000

export interface BranchesOptions {
  entry?: string
  noMigrate?: boolean
  publicOrigin?: string
  concurrency?: string
}

export async function runBranches(options: BranchesOptions = {}) {
  process.env.NODE_ENV = "production"

  const concurrency = parsePositiveIntOption(
    options.concurrency ?? process.env.SIXB_BRANCHES_WORKER_CONCURRENCY,
    "--concurrency or SIXB_BRANCHES_WORKER_CONCURRENCY"
  )
  const entry = await resolveRuntimeEntry({ entry: options.entry })
  configureRolePoolEnv(Math.min(10, Math.max(4, (concurrency ?? 4) + 2)))

  const app = startTask("branches", "Loading runtime")

  let sixb: LoadedSixbHost | null = null
  let worker: BranchWorker | null = null

  try {
    sixb = await loadSixbFromEntry(entry)
    recordApiPublicOrigin(sixb, options.publicOrigin)
    assertShareableProviders(sixb, "branches")

    // Validate before migrating storage so a missing branch requirement fails fast.
    worker = createBranchWorker(sixb, {
      concurrency,
      publicOrigin: options.publicOrigin,
    })

    const migration = await migrateStorageForRole(sixb, {
      role: "branches",
      noMigrate: options.noMigrate,
      onStart: () => app.step("Migrating storage"),
    })

    app.step("Starting branches controller")
    await worker.start()

    app.stop()
    await renderStatic(
      roleView({
        command: "branches",
        name: sixb.id,
        items: [
          { label: "role", value: "hosted preview branches" },
          { label: "concurrency", value: String(worker.concurrency) },
        ],
        storage: migration.summary,
      })
    )

    await Promise.race([
      runUntilSignal(
        async (signal) => {
          app.stop()
          printStopping("branches")
          if (signal === "SIGTERM") {
            const timeoutMs = resolveDrainTimeoutMs(DEFAULT_BRANCHES_DRAIN_TIMEOUT_MS)
            await stopQuietly(async () => {
              await worker?.drain(timeoutMs)
            })
          } else {
            await stopQuietly(() => worker?.stop() ?? Promise.resolve())
          }
          if (sixb) {
            await stopSixbProviders(sixb)
            sixb = null
          }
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
