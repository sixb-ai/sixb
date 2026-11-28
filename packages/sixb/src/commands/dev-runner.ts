import { dirname, relative, resolve, sep } from "node:path"
import {
  AppPackagesMissingError,
  type CustomAppDevOptions,
  type CustomAppDevServer,
  createCustomApp,
} from "@sixb/app/server"
import { createSixbServer, requestTimingOptionsFromEnv } from "@sixb/server"
import {
  type BranchFromProduction,
  type CopyLoadReport,
  hostedBranchFromProduction,
} from "../lib/branch-from-production"
import { hostedBranchDatabase, hostedBranchStorage } from "../lib/branch-providers"
import {
  apiDocsUrl,
  apiEventsUrl,
  apiUrl,
  resolveBrowserTopology,
  servedUrl,
} from "../lib/browser-topology"
import type { DevChildMessage } from "../lib/dev-messages"
import { errorMessage, errorRemediation } from "../lib/errors"
import { type HostedBranchRuntime, hostedBranchRuntime } from "../lib/hosted-branch"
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
}

export async function runDevRuntime(options: DevOptions = {}) {
  process.env.NODE_ENV = "development"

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
  let branchBase: LoadedSixbHost | null = null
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
    const loaded: LoadedSixbHost = await loadSixbFromEntry(entry)
    sixb = loaded
    abort.signal.throwIfAborted()

    // A branch production runs: this runtime in branch mode, on the copy production delivered to
    // it and the database production made for it.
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
    // The supervisor's startup deadline waits while the copy loads, and says so.
    const onLoading: CopyLoadReport = (done, progress) => send({ type: "loading", done, progress })
    const branch = hosted ? await openHostedBranch(loaded, projectRoot, hosted, onLoading) : null
    const host = branch?.host ?? loaded
    if (branch) {
      // The project's own providers serve nothing on the branch, but the runtime stops only its host's.
      branchBase = loaded
      sixb = host
    }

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
      host: sixb,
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
    const devApp = await startDevApp(customApp, { host: topology.host, port: topology.appPort })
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
        ...(branch ? branchNotice(branch, apiUrl(topology)) : []),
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
  } catch (error) {
    if (!abort.signal.aborted) {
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
    if (branchBase) await stopSixbProviders(branchBase)
    process.off("SIGINT", requestShutdown)
    process.off("SIGTERM", requestShutdown)
  }
}

/**
 * Starts the app's dev server. A project missing the packages the app is bundled from still gets
 * its API, with the install command as a warning; `sixb build` refuses instead.
 */
export async function startDevApp(
  customApp: { dev(options: CustomAppDevOptions): Promise<CustomAppDevServer> },
  options: CustomAppDevOptions
): Promise<{ readonly server: CustomAppDevServer | null; readonly warning?: string }> {
  try {
    return { server: await customApp.dev(options) }
  } catch (error) {
    if (!(error instanceof AppPackagesMissingError)) throw error
    return { server: null, warning: error.message.replace("[SixbCustomApp] ", "") }
  }
}

/** A branch production runs: its copy, delivered to it, in the database production made for it. */
async function openHostedBranch(
  host: LoadedSixbHost,
  projectRoot: string,
  hosted: HostedBranchRuntime,
  onLoading: CopyLoadReport
): Promise<BranchFromProduction> {
  if (!host.branch) {
    throw new Error("[SixbDev] A branch production runs starts from its git branch's checkout.")
  }

  return hostedBranchFromProduction({
    host,
    projectRoot,
    storage: await hostedBranchStorage(projectRoot, host.branch.name),
    database: hostedBranchDatabase(),
    hosted: {
      key: hosted.key,
      origin: hosted.publicOrigin,
      productionOrigin: hosted.productionOrigin,
    },
    onLoading,
  })
}

/** What the startup view says of a branch: where its data comes from, and what is off on it. */
function branchNotice(branch: BranchFromProduction, apiUrl: string): string[] {
  const age = Math.max(0, Math.round((Date.now() - Date.parse(branch.takenAt)) / 60_000))
  const when = age < 60 ? `${age} min ago` : `${Math.round(age / 60)} h ago`
  return [
    `Branch: production's data, ${branch.copied ? "copied now" : `copied ${when}`} (${branch.takenAt}). Refresh it from production for a new copy.`,
    "Off on this branch: connectors, action writebacks and effects, syncs, inbound webhooks, emails, cron schedules and directory checks. Your project's own fetch calls and the agent's web tools still go out.",
    `Run a cron schedule on this branch: sixb schedules run <id> --api-url ${apiUrl}`,
    ...(branch.lake === "in place" ? [] : [`Datasets: ${branch.lake}.`]),
    ...copyNotice(branch.copy),
  ]
}

/** What the copy left out, what it couldn't check, and the migrations it ran. */
export function copyNotice(copy: BranchFromProduction["copy"]): string[] {
  const named = (ids: readonly string[]) => ids.map((id) => `'${id}'`).join(", ")
  const indented = (lines: readonly string[]) => lines.map((line) => `  ${line}`)

  return [
    // What a deploy would refuse says so as the deploy does, a line per change, counted.
    ...copy.skipped.flatMap(({ objectTypeId, reason, findings }) => [
      `Not copied: ${objectTypeId}: ${reason}.`,
      ...indented(findings),
    ]),
    ...copy.refusedByDeploy.flatMap(({ objectTypeId, findings }) => [
      `Left out of ${objectTypeId}: what this branch removed, which a deploy would refuse:`,
      ...indented(findings),
    ]),
    ...copy.unchecked.flatMap(({ objectTypeId, lines }) => [
      `Not checked on ${objectTypeId}: the copy doesn't hold its values as production does.`,
      ...indented(lines),
    ]),
    ...copy.migrated.map(
      ({ objectTypeId, migrationIds }) =>
        `Migrated on the copy: ${objectTypeId}, by ${named(migrationIds)}.`
    ),
  ]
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
