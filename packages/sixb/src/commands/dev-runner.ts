import { dirname, relative, resolve, sep } from "node:path"
import {
  AppPackagesMissingError,
  type CustomAppDevOptions,
  type CustomAppDevServer,
  type CustomAppInstance,
  createCustomApp,
} from "@sixb/app/server"
import { branchRuntimeOf } from "@sixb/core/internal/branches"
import { createSixbServer, requestTimingOptionsFromEnv } from "@sixb/server"
import { assertBranchServing, unreachable } from "../lib/branch-runtime"
import {
  apiDocsUrl,
  apiEventsUrl,
  apiUrl,
  resolveBrowserTopology,
  servedUrl,
} from "../lib/browser-topology"
import type { DevChildMessage } from "../lib/dev-messages"
import { errorMessage, errorRemediation } from "../lib/errors"
import { hostedBranchRuntime } from "../lib/hosted-branch"
import { type LoadedSixbHost, loadSixbFromEntry } from "../lib/loadSixb"
import { stopQuietly } from "../lib/role-lifecycle"
import { startSixbRuntime, stopSixbProviders } from "../lib/runtime"
import { generateProjectTypes } from "../lib/typegen"
import {
  resolveSubagentConcurrency,
  resolveVectorConcurrency,
  resolveWorkerConcurrency,
} from "../lib/worker-concurrency"
import { devView, renderCliError, renderStatic, startTask } from "../ui"

export interface DevOptions {
  entry?: string
  port?: string
  host?: string
  apiPort?: string
  apiHost?: string
  apiPublicOrigin?: string
  appPublicOrigin?: string
  concurrency?: readonly string[]
  vectorConcurrency?: string
  subagentConcurrency?: string
  subagentConcurrencyPerRun?: string
  /** Also open the app in a desktop window. The supervisor does, so the window outlives restarts. */
  desktop?: boolean
  /** Run on a branch's copy of production: the branch named, or `true` for the current git one. */
  branch?: string | true
  /** With `branch`: end another computer's run of it, and take it. */
  takeOver?: boolean
}

export async function runDevRuntime(options: DevOptions = {}) {
  // A branch runs as production does, with production's NODE_ENV: whatever started it set it.
  if (!process.env.SIXB_BRANCH) process.env.NODE_ENV = "development"

  const workerConcurrency = resolveWorkerConcurrency(options.concurrency)
  const vectorConcurrency = resolveVectorConcurrency(options.vectorConcurrency)
  const subagents = resolveSubagentConcurrency({
    perWorker: options.subagentConcurrency,
    perRun: options.subagentConcurrencyPerRun,
  })
  const entry = resolve(options.entry ?? "sixb.config.ts")

  const send = (message: DevChildMessage) => process.send?.(message)
  const task = startTask("dev", "Generating types")

  let customAppServer: CustomAppDevServer | null = null
  let sixb: LoadedSixbHost | null = null
  /** `sixb dev --branch`: a connection the project cannot make is the developer's network. */
  let laptopBranch = false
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

    // A branch production runs: this runtime in branch mode, with production's values.
    const hosted = hostedBranchRuntime()
    // A hosted branch's API and app listen only where its front, on the port, forwards to; the
    // app reaches the API through the front, as a browser does.
    const topology = resolveBrowserTopology(
      hosted
        ? {
            role: "dev",
            host: "127.0.0.1",
            apiHost: "127.0.0.1",
            port: String(hosted.ports.app),
            apiPort: String(hosted.ports.api),
            apiPublicOrigin: hosted.publicOrigin,
            appPublicOrigin: hosted.publicOrigin,
          }
        : {
            role: "dev",
            host: options.host,
            apiHost: options.apiHost,
            port: options.port,
            apiPort: options.apiPort,
            apiPublicOrigin: options.apiPublicOrigin,
            appPublicOrigin: options.appPublicOrigin,
          }
    )
    // Or `sixb dev --branch`: this computer runs a branch production runs otherwise. Either way,
    // the project's `createSixb()` opens its providers on the branch as it loads.
    if (process.env.SIXB_BRANCH) {
      assertBranchServing({ hosted, topology })
      laptopBranch = hosted === null
    }

    const host: LoadedSixbHost = await loadSixbFromEntry(entry)
    sixb = host
    const branch = host.branch ? branchRuntimeOf(host) : null
    abort.signal.throwIfAborted()

    const customApp = await createCustomApp({
      rootDir: projectRoot,
      apiBaseUrl: topology.apiPublicOrigin,
      authEnabled: host.auth.isEnabled(),
    })
    const authExperience = (await customApp.prepareAuthExperience()) ?? {
      outdir: resolve(projectRoot, ".sixb", "generated", "auth"),
    }

    abort.signal.throwIfAborted()
    const server = createSixbServer({
      host,
      port: topology.apiPort,
      hostname: topology.apiHost,
      quiet: true,
      // The orchestrator this process co-hosts owns it.
      ontologyMaintenance: false,
      // So does the lake worker.
      ingestFlush: false,
      browser: {
        publicOrigin: topology.apiPublicOrigin,
        allowedOrigins: topology.allowedBrowserOrigins,
      },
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
      agentApiBaseUrl: topology.apiPublicOrigin,
      workerConcurrency,
      vectorConcurrency,
      ...subagents,
    })
    abort.signal.throwIfAborted()

    task.step("Starting app")
    const devApp = await startDevApp(
      customApp,
      { host: topology.host, port: topology.appPort },
      process.env.SIXB_BRANCH ? { builtIn: resolve(projectRoot, ".sixb", "branch", "app") } : {}
    )
    customAppServer = devApp.server
    abort.signal.throwIfAborted()

    const view = {
      name: sixb.id,
      apiUrl: apiUrl(topology),
      apiDocsUrl: apiDocsUrl(topology),
      wsUrl: apiEventsUrl(topology),
      appUrl: customAppServer ? servedUrl(topology) : null,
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
        ...(branch
          ? branchNotice(branch.takenAt, apiUrl(topology), { header: hosted !== null })
          : []),
        ...(devApp.warning ? [devApp.warning] : []),
        ...runtime.warnings,
      ],
    }
    task.stop()
    await renderStatic(devView(view))

    process.env.SIXB_DEV_READY = "1"
    send({
      type: "ready",
      watchesApp: customAppServer?.watchesSources ?? false,
      app: customAppServer
        ? { url: servedUrl(topology), apiOrigin: topology.apiPublicOrigin }
        : null,
    })

    await Promise.race([stopped, runtime.waitForWorkerFailure()])
  } catch (caught) {
    if (!abort.signal.aborted) {
      const error = laptopBranch ? (unreachable(caught) ?? caught) : caught
      // The supervisor passes it on to a hosted branch's front, which tells production.
      const remediation = errorRemediation(error)
      const file = projectFileOf(error, dirname(entry))
      send({
        type: "startup-error",
        error: {
          message: errorMessage(error),
          ...(remediation ? { remediation } : {}),
          ...(file ? { file } : {}),
        },
      })
      task.stop()
      await renderCliError(error)
      process.exitCode = 1
    }
  } finally {
    process.env.SIXB_DEV_READY = ""
    task.stop()
    await stopQuietly(() => customAppServer?.stop() ?? Promise.resolve())
    await stopQuietly(() => runtime?.stop() ?? Promise.resolve())
    if (sixb && !runtimeOwnsProviders) await stopSixbProviders(sixb)
    process.off("SIGINT", requestShutdown)
    process.off("SIGTERM", requestShutdown)
  }
}

/**
 * Starts the app's dev server. A project missing the packages the app is bundled from still gets
 * its API, with the install command as a warning; `sixb build` refuses instead.
 *
 * On a branch (`builtIn`), the app is built and served as production serves it. A branch runs
 * with production's `NODE_ENV`, which Bun's dev bundler would inline into a page it compiles for
 * development: React's production `jsxDEV` is undefined, and the page fails before it renders.
 * The supervisor restarts the runtime when the app's sources change, which builds it again.
 */
export async function startDevApp(
  customApp: Pick<CustomAppInstance, "dev" | "build" | "start">,
  options: CustomAppDevOptions,
  { builtIn }: { readonly builtIn?: string } = {}
): Promise<{ readonly server: CustomAppDevServer | null; readonly warning?: string }> {
  try {
    if (!builtIn) return { server: await customApp.dev(options) }

    const built = await customApp.build({ outdir: builtIn })
    if (!built.success) {
      throw new Error(`[SixbDev] Could not build the app: ${(built.logs ?? []).join("\n")}`)
    }

    const server = await customApp.start({ ...options, outdir: builtIn })
    return { server: Object.assign(server, { watchesSources: false }) }
  } catch (error) {
    if (!(error instanceof AppPackagesMissingError)) throw error
    return { server: null, warning: error.message.replace("[SixbCustomApp] ", "") }
  }
}

/**
 * What the startup view says of a branch: where its data comes from, and what is off on it. Under
 * `sixb dev --branch` the supervisor's header says the first part already.
 */
function branchNotice(
  takenAt: string | null,
  apiUrl: string,
  options: { readonly header: boolean }
): string[] {
  return [
    ...(options.header
      ? [`Branch: ${copiedLine(takenAt)}. Refresh it from production for newer data.`]
      : []),
    "Off on this branch: connectors, action writebacks and effects, syncs, inbound webhooks, emails, cron schedules and directory checks. Your project's own fetch calls and the agent's web tools still go out.",
    `Run a cron schedule on this branch: sixb schedules run <id> --api-url ${apiUrl}`,
  ]
}

function copiedLine(takenAt: string | null): string {
  if (!takenAt) return "production's data"

  const age = Math.max(0, Math.round((Date.now() - Date.parse(takenAt)) / 60_000))
  const when = age < 60 ? `${age} min ago` : `${Math.round(age / 60)} h ago`
  return `production's data from ${when} (${takenAt})`
}

/**
 * The project file a startup error points at, relative to the project: the first frame of its
 * stack inside the project and outside its dependencies, so a broken branch names what to fix.
 */
export function projectFileOf(error: unknown, root: string): string | undefined {
  // A loader's error wraps the module's own: its cause holds the frame inside the project.
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth += 1) {
    const file = projectFileInStack(current.stack, root)
    if (file) return file
    current = current.cause
  }
  return undefined
}

function projectFileInStack(stack: string | undefined, root: string): string | undefined {
  if (!stack) return undefined
  for (const match of stack.matchAll(/(?:\(|at |file:\/\/)(\/[^():\s]+):\d+/g)) {
    const path = match[1]!
    if (!path.startsWith(root + sep) || path.includes(`${sep}node_modules${sep}`)) continue
    if (path.includes(`${sep}.sixb${sep}`)) continue
    return relative(root, path).split(sep).join("/")
  }
  return undefined
}
