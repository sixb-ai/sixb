import {
  chmod,
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { dirname, join, posix, relative } from "node:path"
import type { DeployCommand, DeployRelease } from "@sixb/core/deploy"
import {
  type DeploymentLayout,
  deploymentLayout,
  type DeploySlot,
  legacyLayout,
  otherSlot,
  type ReleaseLayout,
  releaseLayout,
  SLOT_PORTS,
  type SlotLayout,
  slotLayout,
  type SlotPorts,
} from "../layout"
import { commandLabel, event, type ReleasePlan } from "../plan"
import {
  releaseForSlot,
  renderCaddySnippet,
  renderCtl,
  renderLauncher,
  renderProcessManifest,
  renderSlotLimits,
  renderSlotUnit,
} from "../render"
import { assertKeepsBrowserDomain } from "./browser-domain"
import {
  controlDir,
  finishesItsWork,
  isExclusiveService,
  isWorker,
  loadProcessManifest,
  type ProcessManifest,
  type ProcessServiceManifest,
  responseDir,
  saveProcessManifest,
  statePath,
  takesQueuedWork,
  withEveryService,
  withWebOnly,
} from "./manifest"
import { assertRoomForPreview, claimPreviewPorts } from "./previews"
import { optionOf, type Readiness, readyUrl, unreadyReason, waitUntilReady } from "./readiness"
import { isMissing, isPidRunning, type ProcessState, writeFileAtomically } from "./state"
import { drainKillTimeoutMs, type SupervisorCommand } from "./supervisor"

export interface SuperviseOptions {
  /** For a stop: gives the service the whole drain window to finish what it runs. */
  readonly drain?: boolean
  readonly timeoutMs?: number
}

/** What the rollout does to the server beyond its own files, so a test can stand in for it. */
export interface ReleaseHost {
  /** Runs a command with its output in the release's log; resolves with its exit code. */
  run(
    command: readonly string[],
    options?: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> }
  ): Promise<number>
  systemctl(...args: string[]): Promise<number>
  /** Whether a unit runs anything: started, starting, or still stopping while it drains. */
  isActive(unit: string): Promise<boolean>
  /** Whether a unit starts at boot. */
  isEnabled(unit: string): Promise<boolean>
  readRoutes(path: string): Promise<string | null>
  /** Writes the deployment's routes, or removes them with null. */
  writeRoutes(path: string, routes: string | null): Promise<void>
  /** Validates the whole Caddy configuration; resolves with Caddy's complaint, or null. */
  validateCaddy(): Promise<string | null>
  reloadCaddy(): Promise<boolean>
  /** What a web server's `/ready` says. */
  readiness(url: string): Promise<Readiness>
  supervise(
    runDir: string,
    command: SupervisorCommand,
    service: string,
    options?: SuperviseOptions
  ): Promise<void>
  readState(runDir: string): Promise<ProcessState | null>
  /** The entry of the project's own `@sixb/sixb` package, which its services and release steps run on. */
  projectSixb(project: string): string
  sleep(ms: number): Promise<void>
  /** Whether nothing listens on a loopback port. */
  isPortFree(port: number): Promise<boolean>
  /** The loopback ports Caddy sends people to but for `ownRoutes`, every account's deployments'. */
  routedPorts(ownRoutes: string): Promise<ReadonlySet<number>>
  print(line: string): void
}

const READY_ATTEMPTS = 90
/** A process that exits in its first seconds fails the check: services that start must stay up. */
const QUIET_MS = 5_000
const SUPERVISOR_START_MS = 15_000
/** How long the orchestrator, alone, gets to read what the processes before it reported last. */
const LAST_EVENTS_MS = 2_000
/** What a supervisor takes to answer past the kill timeouts of what it stops. */
const STOP_MARGIN_MS = 20_000
/** How long a service left draining by an earlier deploy gets before it is killed for this one. */
const LEFTOVER_STOP_MS = 10_000

type Undo = () => Promise<void>

/** The live release: a slot, a deployment from before slots, or nothing running. */
type Live =
  | { readonly kind: "slot"; readonly slot: DeploySlot; readonly manifest: ProcessManifest }
  | { readonly kind: "legacy"; readonly slot: DeploySlot; readonly manifest: ProcessManifest }

/**
 * Rolls a release out beside the live one, under the deploy lock the bootstrap holds. The live
 * release keeps serving until the new one has passed its checks after the routes move; any
 * failure before that leaves it serving, and one after it moves the routes back.
 *
 * Moving the routes is the commit point: `live-slot` names the new slot from then on, so a deploy
 * that dies before it retires the previous release never leads the next one to stop what serves.
 */
export async function runRelease(
  plan: ReleasePlan,
  host: ReleaseHost,
  account: { readonly home: string; readonly user: string }
) {
  // Without the services the project turns out not to need, once it has been loaded.
  let { release } = plan
  const { name, preview } = release
  const layout = deploymentLayout({ ...account, name, ...(preview ? { preview } : {}) })
  const next = releaseLayout(layout, {
    id: plan.releaseId,
    projectPath: plan.projectPath,
    bunVersion: release.bunVersion,
  })
  const step = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
    host.print(event({ step: label, status: "running" }))
    const result = await work()
    host.print(event({ step: label, status: "done" }))
    return result
  }
  const env = { ...release.env, PATH: `${next.bunDir}:${process.env.PATH ?? ""}` }
  const sixb = (args: readonly string[], extra: Record<string, string> = {}) =>
    host.run([next.bun, host.projectSixb(next.project), ...args], {
      cwd: next.project,
      env: { ...env, ...extra },
    })
  const mustRun = async (command: DeployCommand, extra: Record<string, string> = {}) => {
    const code =
      command.program === "sixb"
        ? await sixb(command.args, extra)
        : await host.run([next.bun, ...command.args], {
            cwd: next.project,
            env: { ...env, ...extra },
          })
    if (code !== 0)
      throw new Error(`[SshTarget] ${commandLabel(command)} exited with code ${code}.`)
  }

  // What was live when the deploy began, and what still serves: nothing, once it has stopped for
  // a storage migration.
  const live = await findLive(layout, host)
  // Before anything is built or stopped: the release has to keep answering where people go.
  if (live) assertKeepsBrowserDomain(live.manifest, release)
  if (preview) await assertRoomForPreview(layout, preview)

  let ports: SlotPorts = SLOT_PORTS
  let serving = live
  const slot = slotLayout(layout, live ? otherSlot(live.slot) : await idleSlot(layout))
  const undo: Undo[] = []
  let committed = false
  /** An ontology migration got past its point of no return: the previous release can't come back. */
  let rolledForward = false
  /**
   * What the previous release said, stopped for the migrations and started again: "ready", and every
   * service runs, or anything else, and its web server runs alone.
   */
  let restarted: Readiness | null = null

  if (release.steps.env) {
    const pull = release.steps.env
    await step(commandLabel(pull), async () => {
      // On an outage, the pull keeps the `.env` it finds: the live release's.
      await copyIfPresent(join(layout.code, plan.projectPath, ".env"), join(next.project, ".env"))
      await mustRun({ ...pull, args: [...pull.args, "--token-file", layout.envToken] })
    })
  } else if (await exists(layout.envToken)) {
    // A project with a source, deploying a commit from before it had one: the values the live
    // release has, not an older `shared/.env`.
    await copyIfPresent(join(layout.code, plan.projectPath, ".env"), join(next.project, ".env"))
  } else if (await exists(layout.sharedEnv)) {
    await symlink(layout.sharedEnv, join(next.project, ".env")).catch(ignoreExisting)
  }

  for (const [index, command] of release.steps.build.entries()) {
    await step(commandLabel(command), async () => {
      await mustRun(command)
      if (index === release.steps.build.length - 1) {
        await carryAssets(join(layout.code, plan.projectPath), next.project)
      }
    })
  }

  // Whether the live release must stop first: a schema or shape change (3), or a run under way (4).
  const pendingMigrations = async (): Promise<boolean> => {
    const code = await sixb(["db", "migrate", "--check"])
    if (code === 0) return false
    if (code === MIGRATIONS_PENDING || code === ONTOLOGY_MIGRATION_APPLYING) return true
    throw new Error(`[SshTarget] sixb db migrate --check exited with code ${code}.`)
  }

  const neededServices = join(next.project, NEEDED_SERVICES)

  try {
    for (const command of release.steps.beforeStart) {
      await step(commandLabel(command), async () => {
        // The live release was built for the schema before this one's migrations, so it stops
        // while they run, and the new release starts cold. A deploy without any keeps serving.
        const services = { [NEEDED_SERVICES_ENV_VAR]: neededServices }
        if (!(migrates(command) && serving && (await pendingMigrations()))) {
          await mustRun(command, services)
          return
        }

        const stopped = serving
        const restart: Undo = async () => {
          restarted = await startLive(layout, stopped, host)
        }
        host.print("Stopping the services while the storage schema migrates.")
        undo.push(restart)
        await stopLive(layout, stopped, host)
        serving = null

        // The command writes the marker once an ontology migration run is past its point of no
        // return. Read whatever the command's outcome: a run that applied and a command that then
        // failed or was killed leave the previous release unable to start again all the same.
        const marker = join(next.project, MIGRATION_RUN_MARKER)
        await rm(marker, { force: true })
        try {
          await mustRun(command, { ...services, [MIGRATION_RUN_MARKER_ENV_VAR]: marker })
        } finally {
          if (await exists(marker)) {
            const at = undo.indexOf(restart)
            if (at >= 0) undo.splice(at, 1)
            rolledForward = true
            // Stopped for good: a reboot would start it on objects it no longer knows.
            await host.systemctl("disable", liveUnit(layout, stopped))
            host.print(
              "An ontology migration ran: the deploy only goes forward. If it stopped, run " +
                `\`sixb db migrate\` in ${next.project} to finish it.`
            )
          }
        }
      })
    }

    release = await withNeededServices(release, neededServices)
    const singletons = release.services.filter(
      ({ kind }) => kind === "singleton" || kind === "script"
    )
    const workers = release.services.filter(({ kind }) => kind === "workers")
    const holdExclusive = serving !== null

    await step("Start new release", async () => {
      await stopDraining(slot.unit, host)
      // An adopted service an earlier deploy left draining may hold this slot's ports. Retiring it
      // for good waits for the commit, so a release that fails here leaves it as it was.
      if (live?.kind !== "legacy") await stopDraining(legacyLayout(layout).unit, host)
      // Only now: this slot's previous release may have been draining on them.
      if (preview) {
        // A stopped deployment listens on nothing, and its address still leads to its port.
        const routed = await host.routedPorts(layout.caddySnippet)
        ports = await claimPreviewPorts(
          layout,
          slot.slot,
          async (port) => !routed.has(port) && (await host.isPortFree(port))
        )
      }
      await writeServiceFiles({ layout, slot, next, release, ports, holdExclusive, host })
      await host.systemctl("daemon-reload")
      // A supervisor that was killed leaves its state and unanswered requests behind.
      await rm(statePath(slot), { force: true })
      await rm(controlDir(slot), { recursive: true, force: true })
      await rm(responseDir(slot), { recursive: true, force: true })
      undo.push(() => host.systemctl("stop", slot.unit).then(() => undefined))
      if ((await host.systemctl("start", slot.unit)) !== 0) {
        throw new Error(`[SshTarget] systemd did not start ${slot.unit}.`)
      }
    })

    await step("Check services", async () => {
      const startedAt = Date.now()
      await waitForReadiness(release, slot, ports, host)
      const quiet = QUIET_MS - (Date.now() - startedAt)
      if (quiet > 0) await host.sleep(quiet)
      await assertHealthy(slot, host, holdExclusive ? isExclusiveService : undefined)
    })

    await step("Update routes", async () => {
      const routes = renderCaddySnippet(releaseForSlot(release, ports[slot.slot]))
      const previous = await switchRoutes(layout.caddySnippet, routes, host)
      undo.push(async () => {
        await host.writeRoutes(layout.caddySnippet, previous)
        if (!(await host.reloadCaddy())) {
          host.print("Caddy did not reload the previous routes: run sudo systemctl reload caddy.")
        }
      })
      const recorded = await readText(layout.liveSlotFile)
      await writeFileAtomically(layout.liveSlotFile, `${slot.slot}\n`)
      undo.push(() =>
        recorded === null
          ? rm(layout.liveSlotFile, { force: true })
          : writeFileAtomically(layout.liveSlotFile, recorded)
      )
    })

    await step("Move singletons", async () => {
      if (!serving) return
      const previous = serving
      const running = previous.manifest.services.filter(
        (service) => isExclusiveService(service) && !isWorker(service)
      )
      // Each undo is in place before the work it reverses, so a failure halfway is undone too:
      // the new slot's singletons stop before the previous release's start again.
      undo.push(async () => {
        for (const service of running) {
          await controlLive(previous, layout, "start", service.name, host)
        }
      })
      for (const service of running) await controlLive(previous, layout, "stop", service.name, host)
      undo.push(async () => {
        for (const service of singletons) await host.supervise(slot.runDir, "stop", service.name)
      })
      for (const service of singletons) await host.supervise(slot.runDir, "start", service.name)
      if (singletons.length > 0) await host.sleep(2_000)
      await assertHealthy(slot, host, isWorker)
    })

    // The previous workers finish what they run before the new ones start, so the server and its
    // database never hold both. Queued work waits meanwhile.
    await step("Move workers", async () => {
      if (!serving) return
      const previous = serving
      const running = previous.manifest.services.filter(isWorker)
      if (running.length > 0) {
        host.print("The previous workers get up to 5 minutes to finish what they run.")
      }
      undo.push(async () => {
        for (const service of running) {
          await controlLive(previous, layout, "start", service.name, host)
        }
      })
      for (const service of running) {
        await controlLive(previous, layout, "stop", service.name, host, {
          drain: true,
          timeoutMs: stopTimeoutMs(service, { drain: true }),
        })
      }
      undo.push(async () => {
        for (const service of workers) await host.supervise(slot.runDir, "stop", service.name)
      })
      for (const service of workers) await host.supervise(slot.runDir, "start", service.name)
      if (workers.length > 0) await host.sleep(QUIET_MS)
      await assertHealthy(slot, host)
    })

    await step("Retire previous release", async () => {
      await makeLive({ layout, slot, next, release, ports, plan, host, undo })
      committed = true
      await cleanUp({ layout, slot, next, previous: live, host })
    })
  } catch (error) {
    // Past `makeLive`, the new release is the one that starts at boot and that `ctl` runs: only
    // stopping and pruning what came before failed, and undoing would take down what serves.
    if (committed) {
      throw new Error(
        `${errorMessage(error)}\nThe new release is serving; cleaning up after the previous one failed.`,
        { cause: error }
      )
    }
    for (const back of undo.reverse()) {
      await back().catch((failure: unknown) => host.print(errorMessage(failure)))
    }
    // One an earlier deploy left with its web server alone: why may have changed since.
    const servingUrl = serving?.manifest.heldBack ? readyUrl(serving.manifest) : null
    const readiness = servingUrl ? await host.readiness(servingUrl) : restarted
    throw new Error(
      `${errorMessage(error)}${afterRollback({ live, serving, forwardOnly: rolledForward, readiness })}`,
      { cause: error }
    )
  }
}

/** What serves once a failed deploy has been undone. */
function afterRollback(input: {
  readonly live: Live | null
  readonly serving: Live | null
  readonly forwardOnly: boolean
  /** What the previous release's `/ready` said, when it was asked. */
  readonly readiness: Readiness | null
}): string {
  const { live, serving, forwardOnly, readiness } = input
  if (serving) {
    return `\nThe previous release is still serving.${webOnlyNotice(serving.manifest, readiness)}`
  }
  if (!live) return ""

  if (forwardOnly) {
    return (
      "\nThe previous release stays stopped: an ontology migration ran on its objects. Fix this " +
      "release and deploy again."
    )
  }
  if (!readiness) {
    return (
      "\nThe previous release, stopped for the migration, didn't start again: see why above. Fix " +
      "that and deploy again."
    )
  }
  const runs = readiness.status === "ready" ? withEveryService : withWebOnly
  return (
    "\nThe previous release, stopped for the migration, has started again." +
    webOnlyNotice(runs(live.manifest), readiness)
  )
}

/** What a release that serves its web server alone leaves undone, why, and the way out. */
function webOnlyNotice({ heldBack = [] }: ProcessManifest, readiness: Readiness | null): string {
  if (heldBack.length === 0) return ""

  const stopped = heldBack.map(({ name }) => name).join(", ")
  if (readiness?.status === "outdated") {
    return (
      ` It serves the app only: the database is newer than it knows, so ${stopped} stay stopped. ` +
      "Pages open, but saving a change can fail, and queued work waits. Fix this release and " +
      "deploy again: that starts everything. Going back to the previous one takes a backup from " +
      "before the migration, then a deploy of its commit."
    )
  }
  return (
    ` It serves the app only: ${stopped} stay stopped, because ${unreadyReason(readiness)}. Queued ` +
    "work waits. Check that the database answers, then deploy again: that starts everything."
  )
}

/** Reads the live release from the services that run, not from files a crash could leave. */
async function findLive(layout: DeploymentLayout, host: ReleaseHost): Promise<Live | null> {
  const recorded = (await readText(layout.liveSlotFile))?.trim()
  if (recorded === "blue" || recorded === "green") {
    const slot = slotLayout(layout, recorded)
    if (await host.isActive(slot.unit)) {
      return { kind: "slot", slot: recorded, manifest: await loadProcessManifest(slot.manifest) }
    }
  }
  const legacy = legacyLayout(layout)
  if (await host.isActive(legacy.unit)) {
    const manifest = await loadProcessManifest(legacy.manifest)
    return { kind: "legacy", slot: manifest.slot ?? slotOfPorts(manifest), manifest }
  }
  return null
}

/**
 * The slot whose ports a deployment from before slots listens on, from its services' `--port`, so
 * the new release takes the other pair. One on ports of its own leaves both slots free.
 */
function slotOfPorts(manifest: ProcessManifest): DeploySlot {
  const green = new Set<string>(Object.values(SLOT_PORTS.green).map(String))
  const ports = manifest.services.map((service) => optionOf(service, "--port"))
  return ports.some((port) => green.has(port ?? "")) ? "green" : "blue"
}

/** With nothing live, the slot after the last one used, so a stopped deployment alternates too. */
async function idleSlot(layout: DeploymentLayout): Promise<DeploySlot> {
  const recorded = (await readText(layout.liveSlotFile))?.trim()
  return recorded === "blue" ? "green" : "blue"
}

/** A service an earlier deploy left draining gets a few seconds, then goes, for this release. */
async function stopDraining(unit: string, host: ReleaseHost): Promise<void> {
  if (!(await host.isActive(unit))) return
  host.print(`Stopping ${unit}, which an earlier release left draining.`)
  await host.systemctl("stop", "--no-block", unit)
  for (let waited = 0; waited < LEFTOVER_STOP_MS; waited += 500) {
    if (!(await host.isActive(unit))) return
    await host.sleep(500)
  }
  await host.systemctl("kill", "--signal=SIGKILL", unit)
  await host.systemctl("stop", unit)
}

/**
 * Retires a deployment from before slots so it never starts again: its unit goes at once, and its
 * files once it has stopped, since it reads them while it drains. A deploy beside it lets it
 * drain; any later deploy stops it, since its ports may be the ones that deploy takes.
 */
async function retireLegacy(
  layout: DeploymentLayout,
  host: ReleaseHost,
  { drain }: { readonly drain: boolean }
): Promise<void> {
  const legacy = legacyLayout(layout)
  if (drain) await host.systemctl("stop", "--no-block", legacy.unit)
  else await stopDraining(legacy.unit, host)
  if (await exists(legacy.unitPath)) {
    await host.systemctl("disable", legacy.unit)
    await rm(legacy.unitPath, { force: true })
    await host.systemctl("daemon-reload")
  }
  if (await host.isActive(legacy.unit)) return
  for (const leftover of LEGACY_FILES) {
    await rm(join(layout.root, leftover), { force: true, recursive: true })
  }
}

async function writeServiceFiles(input: {
  readonly layout: DeploymentLayout
  readonly slot: SlotLayout
  readonly next: ReleaseLayout
  readonly release: DeployRelease
  readonly ports: SlotPorts
  readonly holdExclusive: boolean
  readonly host: ReleaseHost
}): Promise<void> {
  const { layout, slot, next, release, ports, holdExclusive, host } = input
  const manifest = renderProcessManifest(releaseForSlot(release, ports[slot.slot]), {
    layout,
    slot,
    release: next,
    projectSixb: host.projectSixb(next.project),
    holdExclusive,
  })
  await mkdir(layout.unitDir, { recursive: true })
  await mkdir(layout.deployDir, { recursive: true })
  await mkdir(slot.logDir, { recursive: true })
  await saveProcessManifest(slot.manifest, manifest)
  await writeExecutable(slot.launcher, renderLauncher(next, slot))
  await writeFileAtomically(layout.unitTemplate, renderSlotUnit(release, layout))
  if (release.preview) {
    await mkdir(dirname(slot.limits), { recursive: true })
    await writeFileAtomically(slot.limits, renderSlotLimits(release.preview))
  }
}

async function waitForReadiness(
  release: DeployRelease,
  slot: SlotLayout,
  ports: SlotPorts,
  host: ReleaseHost
): Promise<void> {
  const api = releaseForSlot(release, ports[slot.slot]).services.find(
    (service) => service.http?.readinessPath
  )?.http
  if (!api) return
  const url = `http://${api.host}:${api.port}${api.readinessPath}`
  if ((await waitUntilReady(url, READY_ATTEMPTS, host)).status === "ready") return

  await printLogTail(slot, `${release.name}-web-0.log`, host)
  throw new Error(`[SshTarget] The API did not answer ${url} within ${READY_ATTEMPTS} seconds.`)
}

/**
 * Every process the slot runs is up, and none has exited since it started. `isHeld` names those that
 * still run in the previous release's slot, and not here yet.
 */
async function assertHealthy(
  slot: SlotLayout,
  host: ReleaseHost,
  isHeld: (service: ProcessServiceManifest) => boolean = () => false
) {
  let state: ProcessState | null = null
  for (let waited = 0; waited < SUPERVISOR_START_MS; waited += 250) {
    state = await host.readState(slot.runDir)
    if (state && isPidRunning(state.supervisorPid)) break
    await host.sleep(250)
  }
  if (!state || !isPidRunning(state.supervisorPid)) {
    throw new Error(`[SshTarget] The ${slot.slot} slot's supervisor did not start.`)
  }
  const manifest = await loadProcessManifest(slot.manifest)
  const waiting = [...manifest.services.filter(isHeld), ...(manifest.heldBack ?? [])]
  const held = new Set(waiting.map(({ name }) => name))
  const down = state.instances.filter(
    (instance) =>
      !held.has(instance.service) && (instance.status !== "running" || instance.restarts > 0)
  )
  if (down.length > 0) {
    for (const instance of down) {
      host.print(
        `${instance.service}#${instance.instance} ${instance.status === "running" ? `restarted ${instance.restarts}x` : instance.status}${instance.lastError ? `: ${instance.lastError}` : ""}`
      )
      await printLogTail(slot, `${instance.processName}-${instance.instance}.log`, host)
    }
    throw new Error(
      `[SshTarget] ${down.map((instance) => instance.service).join(", ")} did not stay up.`
    )
  }
}

/**
 * Points Caddy at the new slot, and resolves with the routes it replaced. Caddy has to accept the
 * whole configuration before it reloads; otherwise the previous routes come back.
 */
async function switchRoutes(path: string, routes: string, host: ReleaseHost) {
  const previous = await host.readRoutes(path)
  if (previous === routes) return previous
  await host.writeRoutes(path, routes)

  const rejected = await host.validateCaddy()
  if (rejected !== null) {
    await host.writeRoutes(path, previous)
    host.print(rejected)
    throw new Error("[SshTarget] Caddy rejected the routes; the previous ones are back in place.")
  }
  if (!(await host.reloadCaddy())) {
    await host.writeRoutes(path, previous)
    throw new Error("[SshTarget] Caddy did not reload; the previous routes are back in place.")
  }
  return previous
}

/** A deployment from before slots answers through its own `ctl`; a slot through its supervisor. */
async function controlLive(
  live: Live,
  layout: DeploymentLayout,
  command: "start" | "stop",
  service: string,
  host: ReleaseHost,
  options: SuperviseOptions = {}
): Promise<void> {
  if (live.kind === "slot") {
    await host.supervise(slotLayout(layout, live.slot).runDir, command, service, options)
  } else if ((await host.run([layout.ctl, command, service])) !== 0) {
    throw new Error(`[SshTarget] The previous release did not ${command} ${service}.`)
  }
}

/**
 * For a storage migration. Whatever starts this release from here on, `startLive`, systemd or a
 * reboot, starts its web server alone: its workers would fail for good the queued work they can no
 * longer do on the migrated database.
 */
async function stopLive(layout: DeploymentLayout, live: Live, host: ReleaseHost): Promise<void> {
  await writeLiveManifest(layout, live, withWebOnly(live.manifest))
  await stopServices(layout, live, host)
}

/**
 * Stops the live release's services, the orchestrator last. A release that hears of events from its
 * broker forgets its place there once it stops: what a worker finished after its orchestrator would
 * start nothing. The unit goes once nothing runs, since stopping it signals every service at once.
 *
 * The agents and the workers stop together: nothing serves meanwhile, so a chat and a sync that each
 * take a minute to stop must not take two.
 */
async function stopServices(
  layout: DeploymentLayout,
  live: Live,
  host: ReleaseHost
): Promise<void> {
  const stop = (service: ProcessServiceManifest, timeoutMs: number) =>
    controlLive(live, layout, "stop", service.name, host, { timeoutMs }).catch((error: unknown) =>
      host.print(errorMessage(error))
    )

  for (const services of inStopOrder(live.manifest.services)) {
    if (services.some(({ name }) => name === ORCHESTRATOR)) await host.sleep(LAST_EVENTS_MS)

    // Requests that reach the supervisor in one signal are answered in turn: each may wait for all.
    const timeoutMs = services.reduce((total, service) => total + stopTimeoutMs(service), 0)
    await Promise.all(services.map((service) => stop(service, timeoutMs)))
  }
  await host.systemctl("stop", liveUnit(layout, live))
}

/**
 * What a supervisor may take to stop a service. Its instances stop one after the other, each with
 * its own kill timeout, or together when they drain. A supervisor older than that drain does the
 * first either way.
 */
function stopTimeoutMs(
  { instances, killTimeoutMs }: ProcessServiceManifest,
  { drain = false } = {}
): number {
  const inTurn = instances * killTimeoutMs
  return Math.max(inTurn, drain ? drainKillTimeoutMs(killTimeoutMs) : 0) + STOP_MARGIN_MS
}

const ORCHESTRATOR = "orchestrator"

/**
 * What takes requests first, then what takes queued work, all of it together, then the project's
 * scripts, then the orchestrator.
 */
function inStopOrder(
  services: readonly ProcessServiceManifest[]
): readonly (readonly ProcessServiceManifest[])[] {
  const queued = services.filter(takesQueuedWork)
  const others = services.filter((service) => !takesQueuedWork(service))
  const web = others.filter(finishesItsWork)
  const orchestrator = others.filter(({ name }) => name === ORCHESTRATOR)
  const scripts = others.filter(
    (service) => !web.includes(service) && !orchestrator.includes(service)
  )

  const alone = (group: typeof services) => group.map((service) => [service])
  return [...alone(web), queued, ...alone(scripts), ...alone(orchestrator)]
}

function liveUnit(layout: DeploymentLayout, live: Live): string {
  return live.kind === "legacy" ? legacyLayout(layout).unit : slotLayout(layout, live.slot).unit
}

function writeLiveManifest(
  layout: DeploymentLayout,
  live: Live,
  manifest: ProcessManifest
): Promise<void> {
  const path =
    live.kind === "legacy" ? legacyLayout(layout).manifest : slotLayout(layout, live.slot).manifest
  return saveProcessManifest(path, manifest)
}

/**
 * Undoes `stopLive` when the deploy fails after it. The migrations may have run or not, so the web
 * server starts alone, and says whether the release still fits the database; the rest starts only
 * if it does. The supervisor is that release's own, and knows only the services it started with:
 * it starts over to run them all.
 */
async function startLive(
  layout: DeploymentLayout,
  live: Live,
  host: ReleaseHost
): Promise<Readiness> {
  const web = { ...live, manifest: withWebOnly(live.manifest) }
  const url = readyUrl(web.manifest)
  if (!url) {
    throw new Error(
      "[SshTarget] The previous release stays stopped: it has no web server to tell whether it " +
        "still fits the database."
    )
  }
  await startUnit(layout, web, host)
  const readiness = await waitUntilReady(url, READY_ATTEMPTS, host)
  if (readiness.status !== "ready") return readiness

  const whole = { ...live, manifest: withEveryService(live.manifest) }
  await stopServices(layout, web, host)
  await writeLiveManifest(layout, whole, whole.manifest)
  await startUnit(layout, whole, host)
  return readiness
}

/**
 * Starts the live release's unit, and checks a slot stays up as `Check services` does: its roles
 * refuse to start on stored objects they no longer fit, as after a deploy that retyped a property
 * both ways.
 */
async function startUnit(layout: DeploymentLayout, live: Live, host: ReleaseHost): Promise<void> {
  const unit = liveUnit(layout, live)
  if ((await host.systemctl("start", unit)) !== 0) {
    throw new Error(`[SshTarget] systemd did not start the previous release, ${unit}.`)
  }
  if (live.kind === "slot") {
    await host.sleep(QUIET_MS)
    await assertHealthy(slotLayout(layout, live.slot), host)
  }
}

/**
 * Makes the new release the one that starts at boot, that `current` names and that `ctl` runs,
 * each step with its undo, so a failure here still rolls the whole deploy back. The previous
 * release's unit is disabled first: a service from before slots starts through `ctl`, which then
 * names the new slot.
 */
async function makeLive(input: {
  readonly layout: DeploymentLayout
  readonly slot: SlotLayout
  readonly next: ReleaseLayout
  readonly release: DeployRelease
  readonly ports: SlotPorts
  readonly plan: ReleasePlan
  readonly host: ReleaseHost
  readonly undo: Undo[]
}): Promise<void> {
  const { layout, slot, next, release, ports, plan, host, undo } = input

  // Restarted by systemd, the slot runs everything: it is live now.
  const manifest = renderProcessManifest(releaseForSlot(release, ports[slot.slot]), {
    layout,
    slot,
    release: next,
    projectSixb: host.projectSixb(next.project),
    holdExclusive: false,
  })
  await saveProcessManifest(slot.manifest, manifest)

  // Anything else that starts at boot goes, live or not: a slot or service that had stopped would
  // otherwise come back at the next boot beside this one, with its own singletons.
  for (const unit of [slotLayout(layout, otherSlot(slot.slot)).unit, legacyLayout(layout).unit]) {
    if (!(await host.isEnabled(unit))) continue
    undo.push(() => systemctlOrThrow(host, "enable", unit))
    await systemctlOrThrow(host, "disable", unit)
  }
  undo.push(() => systemctlOrThrow(host, "disable", slot.unit))
  await systemctlOrThrow(host, "enable", slot.unit)

  // A deployment from before releases kept its code in `code/` itself.
  if ((await lstat(layout.code).catch(() => null))?.isDirectory()) {
    const legacyCode = join(layout.releasesDir, "legacy")
    await mkdir(layout.releasesDir, { recursive: true })
    await rm(legacyCode, { recursive: true, force: true })
    undo.push(async () => {
      await rm(layout.code, { force: true })
      await rename(legacyCode, layout.code)
    })
    await rename(layout.code, legacyCode)
  }
  const previousCurrent = await readlink(layout.currentLink).catch(() => null)
  undo.push(() =>
    previousCurrent === null
      ? rm(layout.currentLink, { force: true })
      : replaceLink(layout.currentLink, previousCurrent)
  )
  await replaceLink(layout.currentLink, posix.join("releases", next.id))
  await replaceLink(layout.code, "current")

  undo.push(await restorer(layout.releaseRecord))
  await writeFileAtomically(layout.releaseRecord, `${JSON.stringify(plan.record)}\n`)
  undo.push(await restorer(layout.ctl, writeExecutable))
  await writeExecutable(layout.ctl, renderCtl(next, slot))
}

/**
 * What only tidies up once the new release is live: the previous one drains, and releases no slot
 * runs go. The other slot keeps its release while it drains, and a rollback may want it.
 */
async function cleanUp(input: {
  readonly layout: DeploymentLayout
  readonly slot: SlotLayout
  readonly next: ReleaseLayout
  readonly previous: Live | null
  readonly host: ReleaseHost
}): Promise<void> {
  const { layout, slot, next, previous, host } = input
  if (previous?.kind === "slot") {
    await host.systemctl("stop", "--no-block", slotLayout(layout, previous.slot).unit)
  }
  const legacy = legacyLayout(layout)
  if (
    previous?.kind === "legacy" ||
    (await exists(legacy.unitPath)) ||
    (await exists(legacy.manifest))
  ) {
    await retireLegacy(layout, host, { drain: true })
  }

  // The previous release drains from its own folder, whatever kind of service runs it, and the
  // other slot keeps its release for the next deploy to roll back to.
  const other = await loadProcessManifest(slotLayout(layout, otherSlot(slot.slot)).manifest).catch(
    () => null
  )
  const keep = new Set([
    next.id,
    manifestRelease(layout, other),
    manifestRelease(layout, previous?.manifest ?? null),
  ])
  // Code from before releases stays while that service drains, and through the deploy that
  // retired it.
  if (previous?.kind === "legacy" || (await host.isActive(legacyLayout(layout).unit))) {
    keep.add("legacy")
  }
  for (const entry of await readdir(layout.releasesDir).catch(() => [])) {
    if (!keep.has(entry))
      await rm(join(layout.releasesDir, entry), { recursive: true, force: true })
  }
}

/** The release a manifest runs, by its folder name, or nothing for none or code from before releases. */
function manifestRelease(
  layout: DeploymentLayout,
  manifest: Pick<ProcessManifest, "cwd"> | null
): string | null {
  if (!manifest) return null
  // Its processes run in `releases/<id>/<project path>`.
  const [id] = relative(layout.releasesDir, manifest.cwd).split("/")
  return id && id !== ".." ? id : null
}

/** An undo that puts a file back as it was, or removes it when there was none. */
async function restorer(
  path: string,
  write: (path: string, content: string) => Promise<void> = writeFileAtomically
): Promise<Undo> {
  const before = await readText(path)
  return () => (before === null ? rm(path, { force: true }) : write(path, before))
}

async function systemctlOrThrow(host: ReleaseHost, ...args: string[]): Promise<void> {
  const code = await host.systemctl(...args)
  if (code !== 0) {
    throw new Error(`[SshTarget] systemctl ${args.join(" ")} exited with code ${code}.`)
  }
}

/**
 * Carries one generation of content-hashed assets from the previous build into the new one, so a
 * tab opened before the deploy never asks for a lazy chunk that is gone.
 */
export async function carryAssets(previousProject: string, nextProject: string): Promise<void> {
  const nextApp = join(nextProject, ".sixb", "dist", "app")
  const previousApp = join(previousProject, ".sixb", "dist", "app")
  if (!(await exists(nextApp))) return
  const own = await listFiles(nextApp)
  await writeFileAtomically(
    join(nextProject, ".sixb", "dist", ".own-assets"),
    `${own.join("\n")}\n`
  )
  if (!(await exists(previousApp))) return

  const previousOwn = await readText(join(previousProject, ".sixb", "dist", ".own-assets"))
  const candidates = previousOwn
    ? previousOwn.split("\n").filter(Boolean)
    : await listFiles(previousApp)
  const present = new Set(own)
  for (const file of candidates) {
    if (present.has(file) || !CARRIED_ASSET.test(posix.basename(file))) continue
    const from = join(previousApp, file)
    const to = join(nextApp, file)
    if (!(await exists(from))) continue
    await mkdir(dirname(to), { recursive: true })
    await link(from, to).catch(() => copyFile(from, to))
  }
}

const CARRIED_ASSET = /^(chunk-|asset-|app-.+\.|shared-app-.+\.|auth-.+\.)/

/** What a deployment from before slots kept beside its manifest. Its logs stay, in `run/logs`. */
const LEGACY_FILES = [
  "deploy/processes.json",
  "deploy/candidate.json",
  "deploy/manifest.blue.json",
  "deploy/manifest.green.json",
  "deploy/Caddyfile",
  "deploy/Caddyfile.blue",
  "deploy/Caddyfile.green",
  "deploy/Caddyfile.previous",
  "deploy/caddy-validate.log",
  "deploy/ports.txt",
  "deploy/files.txt",
  "run/state.json",
  "run/control",
  "run/responses",
]

/** `sixb db migrate --check` exits with this when migrations are pending. */
const MIGRATIONS_PENDING = 3

/** …and with this while an ontology migration run is past its point of no return. */
const ONTOLOGY_MIGRATION_APPLYING = 4

/**
 * The deploy-internal contract with `sixb check --migrate` and `sixb db migrate`: they write the
 * run's id to the file this names once an ontology migration run is past its point of no return.
 */
const MIGRATION_RUN_MARKER_ENV_VAR = "SIXB_MIGRATION_RUN_MARKER"
const MIGRATION_RUN_MARKER = ".sixb/migration-run-started"

/**
 * …and which services the project has work for, such as `{ "agents": false }`: a release runs no
 * process for the rest. A `sixb` that writes nothing leaves them all.
 */
const NEEDED_SERVICES_ENV_VAR = "SIXB_NEEDED_SERVICES"
const NEEDED_SERVICES = ".sixb/needed-services.json"

async function withNeededServices(release: DeployRelease, path: string): Promise<DeployRelease> {
  const needed = JSON.parse((await readText(path)) ?? "{}") as Readonly<Record<string, unknown>>

  return { ...release, services: release.services.filter(({ name }) => needed[name] !== false) }
}

function migrates(command: DeployCommand): boolean {
  return command.program === "sixb" && command.args.includes("--migrate")
}

async function printLogTail(slot: SlotLayout, file: string, host: ReleaseHost): Promise<void> {
  const text = await readText(join(slot.logDir, file))
  if (!text) return
  host.print(`Its latest log lines (${file}):`)
  for (const line of text.trimEnd().split("\n").slice(-30)) host.print(line)
}

async function replaceLink(path: string, target: string): Promise<void> {
  const temporary = `${path}.${process.pid}.link`
  await rm(temporary, { force: true })
  await symlink(target, temporary)
  await rename(temporary, path)
}

/** Like `writeFileAtomically`, executable before it takes the path, so nothing runs it half-made. */
async function writeExecutable(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, content, "utf8")
  await chmod(temporary, 0o755)
  await rename(temporary, path)
}

async function copyIfPresent(from: string, to: string): Promise<void> {
  try {
    await cp(from, to, { dereference: true })
    await chmod(to, 0o600)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort()
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false
  )
}

function ignoreExisting(error: unknown): void {
  if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
