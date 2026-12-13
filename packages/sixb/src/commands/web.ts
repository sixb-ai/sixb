import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import { createCustomApp } from "@sixb/app/server"
import { ACTION_RUN_DRAIN_TIMEOUT_MS } from "@sixb/core/internal/actions"
import {
  createSixbServer,
  requestTimingOptionsFromEnv,
  type SixbServer,
  type SixbWebAppMount,
} from "@sixb/server"
import {
  apiDocsUrl,
  apiEventsUrl,
  apiUrl,
  resolveBrowserTopology,
  servedUrl,
} from "../lib/browser-topology"
import { SixbCliError } from "../lib/errors"
import type { LoadedSixbHost } from "../lib/loadSixb"
import { builtAppOutdir, hasBuiltApp, loadProductionSixb } from "../lib/production"
import { resolveDrainTimeoutMs, runUntilSignal, stopQuietly } from "../lib/role-lifecycle"
import { stopSixbProviders } from "../lib/runtime"
import { migrateStorageForRole } from "../lib/storage-migration"
import { configureRolePoolEnv } from "../lib/worker-options"
import { printStopping, renderCliError, renderStatic, roleView, startTask } from "../ui"

export interface WebOptions {
  entry?: string
  noMigrate?: boolean
  port?: string
  host?: string
  publicOrigin?: string
  apiOnly?: boolean
  trustedProxies?: string
}

export async function runWeb(options: WebOptions = {}) {
  process.env.NODE_ENV = "production"
  configureRolePoolEnv(10)

  const loaded = await loadProductionSixb({ entry: options.entry, role: "web" })
  const app = startTask("web", "Preparing runtime")

  let sixb: LoadedSixbHost | null = loaded.sixb
  let server: SixbServer | null = null

  try {
    const topology = resolveBrowserTopology({
      role: "web",
      host: options.host,
      port: options.port,
      publicOrigin: options.publicOrigin,
      apiOnly: options.apiOnly,
    })

    const appOutdir = builtAppOutdir(loaded.buildOutdir)
    let webApp: SixbWebAppMount | undefined
    if (!options.apiOnly) {
      if (!(await hasBuiltApp(appOutdir))) {
        throw new SixbCliError(
          `[SixbCLI] No built app found in ${appOutdir}. Run \`sixb build\` before \`sixb serve web\`, or pass \`--api-only\` to serve the API without the app.`
        )
      }
      const customApp = await createCustomApp({
        rootDir: loaded.projectRoot,
        apiBaseUrl: topology.publicOrigin,
        authEnabled: sixb.auth.isEnabled(),
      })
      webApp = await customApp.createHandler({
        outdir: appOutdir,
        apiBaseUrl: topology.publicOrigin,
        authEnabled: sixb.auth.isEnabled(),
        ...(topology.sharePublicOrigin ? { shareOrigin: topology.sharePublicOrigin } : {}),
      })
    }

    // Ahead of `server.start()`, which is what kicks off the read-only schema probe
    // behind `/ready`. Migrating after it would leave the probe racing the change it
    // reports on, and the first `/ready` answer would be stale by construction.
    const migration = await migrateStorageForRole(sixb, {
      role: "web",
      noMigrate: options.noMigrate,
      onStart: () => app.step("Migrating storage"),
    })

    const authExperienceOutdir = resolve(appOutdir, "auth")
    const hasAuthExperience = await stat(resolve(authExperienceOutdir, "index.html"))
      .then(() => true)
      .catch(() => false)

    const trustedProxies = (options.trustedProxies ?? process.env.SIXB_TRUSTED_PROXIES ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)

    server = createSixbServer({
      host: sixb,
      port: topology.port,
      hostname: topology.host,
      quiet: true,
      // `sixb serve orchestrator` owns it.
      ontologyMaintenance: false,
      // A lake worker owns it. Without one, changes wait where `sixb check` and the Console show.
      ingestFlush: false,
      browser: {
        publicOrigin: topology.publicOrigin,
        allowedOrigins: topology.allowedBrowserOrigins,
        ...(topology.sharePublicOrigin ? { shareOrigin: topology.sharePublicOrigin } : {}),
      },
      ...(webApp ? { webApp } : {}),
      ...(hasAuthExperience ? { authExperience: { outdir: authExperienceOutdir } } : {}),
      ...(trustedProxies.length > 0 ? { trustedProxies } : {}),
      timing: requestTimingOptionsFromEnv(),
    })
    await server.start()

    app.stop()
    await renderStatic(
      roleView({
        command: "web",
        name: sixb.id,
        items: [
          ...(webApp ? [{ label: "app", value: servedUrl(topology) }] : []),
          { label: "api", value: apiUrl(topology) },
          { label: "docs", value: apiDocsUrl(topology) },
          { label: "events", value: apiEventsUrl(topology) },
        ],
        storage: migration.summary,
        warnings: [
          "This process runs no upkeep. Keep `sixb serve orchestrator` running, even with no schedules: it delivers events left undelivered, purges expired records, and runs cron.",
        ],
      })
    )

    await runUntilSignal(
      async (signal) => {
        app.stop()
        printStopping("web")
        const timeoutMs =
          signal === "SIGTERM" ? resolveDrainTimeoutMs(ACTION_RUN_DRAIN_TIMEOUT_MS) : 0
        await stopQuietly(() => server?.stop({ timeoutMs }) ?? Promise.resolve())
        if (sixb) {
          await stopSixbProviders(sixb)
        }
        sixb = null
      },
      {
        onInterrupt: () => {
          void stopQuietly(() => server?.stop({ timeoutMs: 0 }) ?? Promise.resolve())
        },
      }
    )
  } catch (error) {
    app.stop()
    await stopQuietly(() => server?.stop({ timeoutMs: 0 }) ?? Promise.resolve())
    if (sixb) {
      await stopSixbProviders(sixb)
    }
    await renderCliError(error)
    process.exit(1)
  }
}
