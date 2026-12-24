import {
  type KeyValueItem,
  printStopping,
  renderCliError,
  renderStatic,
  roleView,
  startTask,
} from "../ui"
import type { LoadedSixbHost } from "./loadSixb"
import { loadProductionSixb } from "./production"
import { resolveDrainTimeoutMs, runUntilSignal, stopQuietly } from "./role-lifecycle"
import { stopSixbProviders } from "./runtime"
import type { RunningWorker } from "./start-worker"
import { migrateStorageForRole } from "./storage-migration"

/** Leaves 10 s inside the default 70 s kill timeout for abort finalization and provider shutdown. */
const DEFAULT_DRAIN_TIMEOUT_MS = 60_000

export interface BackgroundRoleOptions {
  readonly entry?: string
  readonly noMigrate?: boolean
  readonly publicOrigin?: string
}

export interface StartedBackgroundRole {
  readonly work: Pick<RunningWorker, "drain" | "stop" | "waitForFailure">
  readonly items: readonly KeyValueItem[]
  readonly warnings: readonly string[]
}

/**
 * Runs a role that takes work from storage and serves nothing, until it is told to stop: SIGTERM
 * finishes the work under way, for `SIXB_DRAIN_TIMEOUT_MS` at most, and Ctrl+C stops it.
 *
 * `prepare` refuses what cannot start, and returns how to start it. It runs before the migration,
 * the first thing here that changes something: a command that refuses leaves no schema behind.
 */
export async function runBackgroundRole(
  role: "agents" | "worker",
  options: BackgroundRoleOptions,
  prepare: (sixb: LoadedSixbHost) => () => Promise<StartedBackgroundRole>
): Promise<void> {
  process.env.NODE_ENV = "production"
  const task = startTask(role, "Loading runtime")

  let sixb: LoadedSixbHost | null = null
  let work: StartedBackgroundRole["work"] | null = null

  try {
    sixb = (await loadProductionSixb({ ...options, role })).sixb
    const start = prepare(sixb)

    const migration = await migrateStorageForRole(sixb, {
      role,
      noMigrate: options.noMigrate,
      onStart: () => task.step("Migrating storage"),
    })

    task.step(`Starting ${role}`)
    const started = await start()
    work = started.work

    task.stop()
    await renderStatic(
      roleView({
        command: role,
        name: sixb.id,
        items: started.items,
        storage: migration.summary,
        warnings: started.warnings,
      })
    )

    await Promise.race([
      runUntilSignal(
        async (signal) => {
          printStopping(role)
          await stopQuietly(() =>
            signal === "SIGTERM"
              ? started.work.drain(resolveDrainTimeoutMs(DEFAULT_DRAIN_TIMEOUT_MS))
              : started.work.stop()
          )
          if (sixb) await stopSixbProviders(sixb)
        },
        { onInterrupt: () => void stopQuietly(() => started.work.stop()) }
      ),
      started.work.waitForFailure(),
    ])
  } catch (error) {
    task.stop()
    await stopQuietly(() => work?.stop() ?? Promise.resolve())
    if (sixb) await stopSixbProviders(sixb)
    await renderCliError(error)
    process.exit(1)
  }
}
