import { getDatasetIngestRuntime, getLakeRetentionRuntime } from "@sixb/core/internal/runtime"
import type { KindWorker, WorkerKind } from "@sixb/core/internal/workers"
import { SixbCliError } from "../lib/errors"
import { type LoadedSixbHost, loadSixbFromEntry } from "../lib/loadSixb"
import { resolveRuntimeEntry } from "../lib/production"
import { resolveDrainTimeoutMs, runUntilSignal, stopQuietly } from "../lib/role-lifecycle"
import { recordApiPublicOrigin, stopSixbProviders, waitForWorkerFailure } from "../lib/runtime"
import { assertShareableProviders } from "../lib/shareable-providers"
import { migrateStorageForRole } from "../lib/storage-migration"
import {
  requiredWorkerKinds,
  unmetWorkerRequirements,
  workerKindContext,
  workerKindNamed,
} from "../lib/worker-kinds"
import {
  printStopping,
  renderCliError,
  renderStatic,
  roleView,
  startTask,
  workerItems,
} from "../ui"

// Leaves 10 s inside the default 70 s kill timeout for abort finalization and provider shutdown.
const DEFAULT_WORKER_DRAIN_TIMEOUT_MS = 60_000

export interface WorkerGroupOptions {
  entry?: string
  noMigrate?: boolean
  workerTypes?: readonly string[]
  apiPublicOrigin?: string
}

export async function runWorkerGroup(options: WorkerGroupOptions = {}) {
  process.env.NODE_ENV = "production"

  // An unknown kind fails before the runtime loads, as it does for `sixb serve worker`.
  const requested = (options.workerTypes ?? []).map(workerKindNamed)
  const entry = await resolveRuntimeEntry({ entry: options.entry })

  const app = startTask("worker-group", "Loading runtime")

  let sixb: LoadedSixbHost | null = null
  let workers: KindWorker[] = []

  async function stopWorkersAndProviders(drainTimeoutMs?: number) {
    await Promise.all(
      workers.map((worker) =>
        stopQuietly(async () => {
          if (drainTimeoutMs !== undefined) {
            await worker.drain(drainTimeoutMs)
          } else {
            await worker.stop()
          }
        })
      )
    )
    if (sixb) {
      await stopSixbProviders(sixb)
    }
  }

  try {
    sixb = await loadSixbFromEntry(entry)
    recordApiPublicOrigin(sixb, options.apiPublicOrigin)

    assertShareableProviders(sixb, "worker-group")

    const kinds = requested.length > 0 ? requested : requiredWorkerKinds(sixb)
    const context = workerKindContext(sixb, { apiPublicOrigin: options.apiPublicOrigin })

    // Before any worker is built, and before the migration: one that cannot run used to take the
    // others down after the schema had already changed.
    assertWorkerInputs(kinds, unmetWorkerRequirements(sixb, kinds, context), {
      autoSelected: requested.length === 0,
    })

    const migration = await migrateStorageForRole(sixb, {
      role: "worker-group",
      noMigrate: options.noMigrate,
      onStart: () => app.step("Migrating storage"),
    })

    app.step("Starting workers")

    const host = sixb
    workers = kinds.map((kind) => kind.create(host, context))
    await Promise.all(workers.map((worker) => worker.start()))

    const warnings = [
      ...(kinds.length === 0
        ? ["No worker kinds are registered; the worker group process is idle."]
        : []),
      ...omittedWorkerWarnings(
        host,
        kinds.map((kind) => kind.kind)
      ),
    ]

    app.stop()
    await renderStatic(
      roleView({
        command: "worker-group",
        name: sixb.id,
        items: workerItems(
          kinds.map((kind, index) => ({
            type: kind.kind,
            concurrency: workers[index]?.concurrency ?? kind.slots,
          }))
        ),
        storage: migration.summary,
        warnings,
      })
    )

    await Promise.race([
      runUntilSignal(
        async (signal) => {
          app.stop()
          printStopping("worker-group")
          const drainTimeoutMs =
            signal === "SIGTERM"
              ? resolveDrainTimeoutMs(DEFAULT_WORKER_DRAIN_TIMEOUT_MS)
              : undefined
          await stopWorkersAndProviders(drainTimeoutMs)
          sixb = null
        },
        {
          onInterrupt: () => {
            for (const worker of workers) {
              void stopQuietly(() => worker.stop())
            }
          },
        }
      ),
      ...workers.map(waitForWorkerFailure),
    ])
  } catch (error) {
    app.stop()
    await stopWorkersAndProviders()
    await renderCliError(error)
    process.exit(1)
  }
}

/**
 * Refuses a worker group that cannot start whole, naming every reason at once. Five of six
 * workers means work piling up that nobody claims, which looks exactly like an idle system.
 */
export function assertWorkerInputs(
  kinds: readonly WorkerKind[],
  unmet: readonly { readonly kind: string; readonly reason: string }[],
  options: { readonly autoSelected: boolean }
): void {
  if (unmet.length === 0) return

  const blocked = unmet.map((entry) => `${entry.kind} ${entry.reason}`).join("; ")
  const ready = kinds
    .map((kind) => kind.kind)
    .filter((name) => !unmet.some((entry) => entry.kind === name))
  const readyNote =
    ready.length > 0
      ? ` No worker started, including the ${ready.length} that were ready (${ready.join(", ")}).`
      : ""
  // Only when there is something to name: with every auto-selected worker blocked, this offered
  // the command that had just failed as the way out of its own failure.
  const remediation =
    options.autoSelected && ready.length > 0
      ? `These were selected automatically from what the project registers. Fix the above, or ` +
        `name the workers you want: \`sixb serve worker-group ${ready.join(" ")}\`.`
      : undefined

  throw new SixbCliError(
    `[SixbCLI] \`sixb serve worker-group\` cannot start: ${blocked}.${readyNote}`,
    { remediation }
  )
}

/** Work stays queued while no worker claims it, which looks like an idle system. */
export function omittedWorkerWarnings(
  sixb: LoadedSixbHost,
  kinds: readonly string[]
): readonly string[] {
  const omitted = (kind: string) => !kinds.includes(kind)

  return [
    ...(omitted("lake") && getLakeRetentionRuntime(sixb).automatic
      ? [
          "Lake cleanup needs a lake worker and this group has none: run `sixb serve worker lake`, or the lake keeps growing.",
        ]
      : []),
    ...(omitted("lake") && getDatasetIngestRuntime(sixb).enabled
      ? [
          "Ingested changes need a lake worker and this group has none: run `sixb serve worker lake`, or they wait and never reach their dataset.",
        ]
      : []),
    ...(omitted("render") && sixb.sandboxes !== undefined
      ? [
          "Documents print to PDF and videos render to MP4 in a render worker, and this group has none: run `sixb serve worker render`, or a PDF or an MP4 someone asks for never comes.",
        ]
      : []),
  ]
}
