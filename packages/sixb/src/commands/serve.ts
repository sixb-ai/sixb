import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import { createCustomApp } from "@sixb/app/server"
import { ACTION_RUN_DRAIN_TIMEOUT_MS } from "@sixb/core/internal/actions"
import {
  DEFAULT_COMPUTE_CONCURRENCY,
  DEFAULT_REALTIME_CONCURRENCY,
  MultiplexedWorker,
  type WorkerKind,
} from "@sixb/core/internal/workers"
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
import {
  checkRuntimeLakeDefinitions,
  checkRuntimePipelineMarkings,
  type RunningOrchestratorRuntime,
  recordApiPublicOrigin,
  startOrchestratorRuntime,
  stopSixbProviders,
  waitForWorkerFailure,
} from "../lib/runtime"
import { migrateStorageForRole } from "../lib/storage-migration"
import { resolveSubagentConcurrency } from "../lib/worker-concurrency"
import { configureRolePoolEnv, parsePositiveIntOption } from "../lib/worker-options"
import {
  assertWorkerKindsReady,
  createWorkSources,
  resolveApplicableWorkerKinds,
} from "../lib/worker-registry"
import { printStopping, renderCliError, renderStatic, roleView, startTask } from "../ui"

const API_DEPENDENT_KINDS: ReadonlySet<WorkerKind> = new Set(["agent", "render"])

export interface ServeAllInOneOptions {
  entry?: string
  noMigrate?: boolean
  port?: string
  host?: string
  publicOrigin?: string
  apiOnly?: boolean
  trustedProxies?: string
  realtimeConcurrency?: string
  computeConcurrency?: string
  subagentConcurrency?: string
  subagentConcurrencyPerRun?: string
}

/**
 * Runs web, orchestrator, and all applicable workers in one production process (`sixb serve`).
 * Starts non-API workers and orchestrator first, then opens the web server, then starts
 * API-dependent workers (`agent` and `render`). On shutdown, drains API-dependent workers before
 * closing the web server.
 */
export async function runServe(options: ServeAllInOneOptions = {}) {
  process.env.NODE_ENV = "production"

  const realtimeConcurrency =
    parsePositiveIntOption(options.realtimeConcurrency, "--realtime-concurrency") ??
    DEFAULT_REALTIME_CONCURRENCY
  const computeConcurrency =
    parsePositiveIntOption(options.computeConcurrency, "--compute-concurrency") ??
    DEFAULT_COMPUTE_CONCURRENCY
  const subagents = resolveSubagentConcurrency({
    perWorker: options.subagentConcurrency,
    perRun: options.subagentConcurrencyPerRun,
  })
  configureRolePoolEnv(10)

  const loaded = await loadProductionSixb({ entry: options.entry, role: "serve" })
  const app = startTask("serve", "Preparing runtime")

  let sixb: LoadedSixbHost | null = loaded.sixb
  let server: SixbServer | null = null
  let orchestrator: RunningOrchestratorRuntime | null = null
  let coreWorker: MultiplexedWorker | null = null
  let apiWorker: MultiplexedWorker | null = null

  async function stopAll(drainTimeoutMs?: number) {
    const drainOrStop = async (target: MultiplexedWorker | null) => {
      if (!target) return
      if (drainTimeoutMs !== undefined) await target.drain(drainTimeoutMs)
      else await target.stop()
    }
    await stopQuietly(() => drainOrStop(apiWorker))
    await stopQuietly(
      () =>
        server?.stop(drainTimeoutMs !== undefined ? { timeoutMs: drainTimeoutMs } : undefined) ??
        Promise.resolve()
    )
    await stopQuietly(() => orchestrator?.stop() ?? Promise.resolve())
    await stopQuietly(() => drainOrStop(coreWorker))
    if (sixb) {
      await stopSixbProviders(sixb)
      sixb = null
    }
  }

  try {
    const topology = resolveBrowserTopology({
      role: "web",
      host: options.host,
      port: options.port,
      publicOrigin: options.publicOrigin,
      apiOnly: options.apiOnly,
    })
    recordApiPublicOrigin(sixb, topology.publicOrigin)

    const appOutdir = builtAppOutdir(loaded.buildOutdir)
    let webApp: SixbWebAppMount | undefined
    if (!options.apiOnly) {
      if (!(await hasBuiltApp(appOutdir))) {
        throw new SixbCliError(
          `[SixbCLI] No built app found in ${appOutdir}. Run \`sixb build\` before \`sixb serve\`, or pass \`--api-only\` to serve the API without the app.`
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

    const applicableKinds = resolveApplicableWorkerKinds(sixb, "all")
    assertWorkerKindsReady({
      sixb,
      kinds: applicableKinds,
      options: { agentApiBaseUrl: topology.publicOrigin, ...subagents },
      autoSelected: true,
      command: "sixb serve",
    })

    const migration = await migrateStorageForRole(sixb, {
      role: "serve",
      noMigrate: options.noMigrate,
      onStart: () => app.step("Migrating storage"),
    })
    await checkRuntimeLakeDefinitions(sixb)
    await checkRuntimePipelineMarkings(sixb)

    const coreKinds = applicableKinds.filter((kind) => !API_DEPENDENT_KINDS.has(kind))
    const apiKinds = applicableKinds.filter((kind) => API_DEPENDENT_KINDS.has(kind))

    if (coreKinds.length > 0) {
      app.step("Starting workers")
      coreWorker = new MultiplexedWorker({
        sources: createWorkSources(sixb, coreKinds, {
          agentApiBaseUrl: topology.publicOrigin,
          ...subagents,
        }),
        realtimeConcurrency,
        computeConcurrency,
      })
      await coreWorker.start()
    }

    app.step("Starting orchestrator")
    orchestrator = await startOrchestratorRuntime(sixb)

    const authExperienceOutdir = resolve(appOutdir, "auth")
    const hasAuthExperience = await stat(resolve(authExperienceOutdir, "index.html"))
      .then(() => true)
      .catch(() => false)

    const trustedProxies = (options.trustedProxies ?? process.env.SIXB_TRUSTED_PROXIES ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)

    app.step("Starting web server")
    server = createSixbServer({
      host: sixb,
      port: topology.port,
      hostname: topology.host,
      quiet: true,
      ontologyMaintenance: false,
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

    if (apiKinds.length > 0) {
      apiWorker = new MultiplexedWorker({
        sources: createWorkSources(sixb, apiKinds, {
          agentApiBaseUrl: topology.publicOrigin,
          ...subagents,
        }),
        realtimeConcurrency,
        computeConcurrency,
      })
      await apiWorker.start()
    }

    app.stop()
    await renderStatic(
      roleView({
        command: "serve",
        name: sixb.id,
        items: [
          ...(webApp ? [{ label: "app", value: servedUrl(topology) }] : []),
          { label: "api", value: apiUrl(topology) },
          { label: "docs", value: apiDocsUrl(topology) },
          { label: "events", value: apiEventsUrl(topology) },
          {
            label: "workers",
            value: applicableKinds.length > 0 ? applicableKinds.join(", ") : "none",
          },
        ],
        storage: migration.summary,
        warnings: orchestrator.warnings,
      })
    )

    await Promise.race([
      runUntilSignal(async (signal) => {
        app.stop()
        printStopping("serve")
        await stopAll(
          signal === "SIGTERM" ? resolveDrainTimeoutMs(ACTION_RUN_DRAIN_TIMEOUT_MS) : undefined
        )
      }),
      orchestrator.waitForWorkerFailure(),
      waitForWorkerFailure(coreWorker),
      waitForWorkerFailure(apiWorker),
    ])
  } catch (error) {
    app.stop()
    await stopAll()
    await renderCliError(error)
    process.exit(1)
  }
}
