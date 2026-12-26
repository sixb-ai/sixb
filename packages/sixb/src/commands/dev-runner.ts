import { dirname, resolve } from "node:path"
import {
  AppPackagesMissingError,
  type CustomAppDevMount,
  type CustomAppInstance,
  type CustomAppMount,
  createCustomApp,
} from "@sixb/app/server"
import { createSixbServer, requestTimingOptionsFromEnv } from "@sixb/server"
import { assertBranchServing, unreachable } from "../lib/branch-runtime"
import {
  apiDocsUrl,
  apiEventsUrl,
  apiUrl,
  devAppApiBaseUrl,
  resolveBrowserTopology,
  servedUrl,
} from "../lib/browser-topology"
import type { DevChildMessage } from "../lib/dev-messages"
import { type LoadedSixbHost, loadSixbFromEntry } from "../lib/loadSixb"
import { stopQuietly } from "../lib/role-lifecycle"
import { startSixbRuntime, stopSixbProviders } from "../lib/runtime"
import { generateProjectTypes } from "../lib/typegen"
import { resolveSubagentConcurrency, resolveWorkerConcurrency } from "../lib/worker-concurrency"
import { devView, renderCliError, renderStatic, startTask } from "../ui"

export interface DevOptions {
  entry?: string
  port?: string
  host?: string
  publicOrigin?: string
  concurrency?: readonly string[]
  subagentConcurrency?: string
  subagentConcurrencyPerRun?: string
  /** Also open the app in a desktop window. The supervisor does, so the window outlives restarts. */
  desktop?: boolean
  /** Run on a branch's copy of production: the branch named, or `true` for the current git one. */
  branch?: string | true
  /** With `branch`: take a new copy of production first, and discard the one there is. */
  refresh?: boolean
}

export async function runDevRuntime(options: DevOptions = {}) {
  // A branch runs as production does, with production's NODE_ENV: whatever started it set it.
  if (!process.env.SIXB_BRANCH) process.env.NODE_ENV = "development"

  const workerConcurrency = resolveWorkerConcurrency(options.concurrency)
  const subagents = resolveSubagentConcurrency({
    perWorker: options.subagentConcurrency,
    perRun: options.subagentConcurrencyPerRun,
  })
  const entry = resolve(options.entry ?? "sixb.config.ts")

  const send = (message: DevChildMessage) => process.send?.(message)
  const task = startTask("dev", "Generating types")

  /** The dev bundle's watcher and compilers, stopped after the server that serves them. */
  let stopDevApp: (() => Promise<void>) | null = null
  let sixb: LoadedSixbHost | null = null
  let runtime: Awaited<ReturnType<typeof startSixbRuntime>> | null = null
  let runtimeOwnsProviders = false
  const abort = new AbortController()
  const stopped = new Promise<void>((resolve) => {
    abort.signal.addEventListener("abort", () => resolve(), { once: true })
  })
  const requestShutdown = () => abort.abort()
  process.on("SIGINT", requestShutdown)
  process.on("SIGTERM", requestShutdown)

  try {
    task.step("Generating types")
    await generateProjectTypes({ entry })
    abort.signal.throwIfAborted()
    task.step("Loading project")
    const projectRoot = dirname(resolve(entry))

    const topology = resolveBrowserTopology({
      role: "dev",
      host: options.host,
      port: options.port,
      publicOrigin: options.publicOrigin,
    })
    // `sixb dev --branch`: the project's `createSixb()` opens its providers on the copy as it loads.
    if (process.env.SIXB_BRANCH) assertBranchServing({ topology })

    const host: LoadedSixbHost = await loadSixbFromEntry(entry)
    sixb = host
    abort.signal.throwIfAborted()

    const apiBaseUrl = devAppApiBaseUrl(topology)
    const customApp = await createCustomApp({
      rootDir: projectRoot,
      authEnabled: host.auth.isEnabled(),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
    })
    const authExperience = (await customApp.prepareAuthExperience()) ?? {
      outdir: resolve(projectRoot, ".sixb", "generated", "auth"),
    }

    abort.signal.throwIfAborted()
    task.step("Preparing app")
    const devApp = await prepareDevApp(
      customApp,
      process.env.SIXB_BRANCH ? { builtIn: resolve(projectRoot, ".sixb", "branch", "app") } : {}
    )
    const { mount } = devApp
    if (mount && "stop" in mount) stopDevApp = () => mount.stop()
    abort.signal.throwIfAborted()

    const server = createSixbServer({
      host,
      port: topology.port,
      hostname: topology.host,
      quiet: true,
      // The orchestrator this process co-hosts owns it.
      ontologyMaintenance: false,
      // So does the lake worker.
      ingestFlush: false,
      browser: {
        publicOrigin: topology.publicOrigin,
        allowedOrigins: topology.allowedBrowserOrigins,
      },
      ...(devApp.mount ? { webApp: devApp.mount } : {}),
      authExperience,
      // Always on while developing, so a slow request can be read from the Network tab.
      timing: { ...requestTimingOptionsFromEnv(), header: true },
    })
    runtimeOwnsProviders = true
    // The runtime owns the server's lifecycle so agent turns run only while it listens.
    runtime = await startSixbRuntime(host, {
      cohostWorkers: true,
      api: {
        start: () => {
          task.step("Starting server")
          return server.start()
        },
        stop: () => server.stop({ timeoutMs: 0 }),
      },
      agentApiBaseUrl: topology.publicOrigin,
      workerConcurrency,
      ...subagents,
    })
    abort.signal.throwIfAborted()

    const view = {
      name: sixb.id,
      apiUrl: apiUrl(topology),
      apiDocsUrl: apiDocsUrl(topology),
      wsUrl: apiEventsUrl(topology),
      appUrl: devApp.mount ? servedUrl(topology) : null,
      workers: [
        { type: "agent", worker: runtime.agentWorker },
        { type: "projection", worker: runtime.projectionWorker },
        { type: "pipeline", worker: runtime.pipelineWorker },
        { type: "workflow", worker: runtime.workflowWorker },
        { type: "sync", worker: runtime.syncWorker },
        { type: "lake", worker: runtime.lakeWorker },
        { type: "render", worker: runtime.renderWorker },
      ].flatMap(({ type, worker }) => (worker ? [{ type, concurrency: worker.concurrency }] : [])),
      warnings: [
        ...(host.branch ? branchNotice(apiUrl(topology)) : []),
        ...(devApp.warning ? [devApp.warning] : []),
        ...runtime.warnings,
      ],
    }
    task.stop()
    await renderStatic(devView(view))

    process.env.SIXB_DEV_READY = "1"
    send({
      type: "ready",
      watchesApp: devApp.watchesSources,
      app: devApp.mount ? { url: servedUrl(topology), apiOrigin: topology.publicOrigin } : null,
    })

    await Promise.race([stopped, runtime.waitForWorkerFailure()])
  } catch (caught) {
    if (!abort.signal.aborted) {
      // On a branch, a connection the project cannot make is the developer's network.
      const error = process.env.SIXB_BRANCH ? (unreachable(caught) ?? caught) : caught
      send({ type: "startup-error" })
      task.stop()
      await renderCliError(error)
      process.exitCode = 1
    }
  } finally {
    process.env.SIXB_DEV_READY = ""
    task.stop()
    await stopQuietly(() => runtime?.stop() ?? Promise.resolve())
    await stopQuietly(() => stopDevApp?.() ?? Promise.resolve())
    if (sixb && !runtimeOwnsProviders) await stopSixbProviders(sixb)
    process.off("SIGINT", requestShutdown)
    process.off("SIGTERM", requestShutdown)
  }
}

/**
 * Prepares the app mount for the unified dev server. A project missing the packages the app is
 * bundled from still gets its API, with the install command as a warning; `sixb build` refuses
 * instead.
 *
 * On a branch (`builtIn`), the app is built and served as production serves it. A branch runs
 * with production's `NODE_ENV`, which Bun's dev bundler would inline into a page it compiles for
 * development: React's production `jsxDEV` is undefined, and the page fails before it renders.
 * The supervisor restarts the runtime when the app's sources change, which builds it again.
 */
export async function prepareDevApp(
  customApp: Pick<CustomAppInstance, "createDevMount" | "build" | "createHandler">,
  { builtIn }: { readonly builtIn?: string } = {}
): Promise<{
  readonly mount: CustomAppDevMount | CustomAppMount | null
  readonly watchesSources: boolean
  readonly warning?: string
}> {
  try {
    if (!builtIn) {
      const mount = await customApp.createDevMount()
      return { mount, watchesSources: mount.watchesSources }
    }

    const built = await customApp.build({ outdir: builtIn })
    if (!built.success) {
      throw new Error(`[SixbDev] Could not build the app: ${(built.logs ?? []).join("\n")}`)
    }

    const mount = await customApp.createHandler({ outdir: builtIn })
    return { mount, watchesSources: false }
  } catch (error) {
    if (!(error instanceof AppPackagesMissingError)) throw error
    return {
      mount: null,
      watchesSources: false,
      warning: error.message.replace("[SixbCustomApp] ", ""),
    }
  }
}

/** What the startup view says of a branch: what is off on it. */
function branchNotice(apiUrl: string): string[] {
  return [
    "Off on this branch: connectors outside a sync, action effects, inbound webhooks, emails, cron schedules and directory checks. Action writebacks are simulated. Your syncs, your project's own fetch calls and the agent's web tools still go out.",
    `Run a sync or a cron schedule on this branch: sixb syncs run <id> --api-url ${apiUrl}, sixb schedules run <id> --api-url ${apiUrl}`,
  ]
}
