import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { DeploySlot } from "../layout"
import { writeFileAtomically } from "./state"

export type ProcessServiceKind = "http" | "singleton" | "agents" | "workers" | "script"

/** What the supervisor runs for one deployment, written by `sixb deploy` on each deploy. */
export interface ProcessManifest {
  readonly version: 1
  readonly name: string
  /** Which port pair (`blue` or `green`) this release's HTTP services bind. */
  readonly slot?: DeploySlot
  /**
   * Leaves the singletons, project scripts and workers stopped at start, while another slot still
   * runs them: a deploy starts them here once the routes have moved. See `isExclusiveService`.
   */
  readonly holdExclusive?: boolean
  /** The project directory every process starts in. */
  readonly cwd: string
  /** Supervisor state, control requests, and logs live here. */
  readonly runDir: string
  readonly logDir: string
  /** Written by the deploy; read back by `status`. */
  readonly releasePath: string
  /**
   * The environment every service starts from, before its own additions: what `ctl run` gives a
   * script. Absent from deployments made before scripts could run.
   */
  readonly env?: Readonly<Record<string, string>>
  readonly services: readonly ProcessServiceManifest[]
  /**
   * Services a failed deploy left stopped, until this release's `/ready` says it still fits the
   * database, which the deploy may have migrated. Apart from `services` because the supervisor that
   * reads this is the release's own, which may be older than this field, and runs whatever it finds
   * there.
   */
  readonly heldBack?: readonly ProcessServiceManifest[]
}

export interface ProcessServiceManifest {
  readonly name: string
  readonly kind?: ProcessServiceKind
  readonly processName: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly instances: number
  readonly killTimeoutMs: number
  readonly restartDelayMs: number
  readonly maxMemory?: string
}

const SERVICE_KINDS: readonly ProcessServiceKind[] = [
  "http",
  "singleton",
  "agents",
  "workers",
  "script",
]

/**
 * A service two releases never run at once. A second singleton or project script would duplicate its
 * work. Two sets of workers would be safe, but take twice the memory and database connections that a
 * server and its database are sized for.
 */
export function isExclusiveService(service: ProcessServiceManifest): boolean {
  return !isHttpService(service) && service.kind !== "agents"
}

/**
 * A service that finishes what it runs before it stops, for up to the drain window: requests, agent
 * turns, and jobs.
 */
export function finishesItsWork(service: ProcessServiceManifest): boolean {
  return isHttpService(service) || takesQueuedWork(service)
}

/** The agents and the workers, which take what they run from storage. */
export function takesQueuedWork(service: ProcessServiceManifest): boolean {
  return isWorker(service) || service.kind === "agents"
}

/** The background work, except agents: one or more processes that take jobs from storage. */
export function isWorker(service: ProcessServiceManifest): boolean {
  return service.kind ? service.kind === "workers" : service.name === "workers"
}

/** A service that answers requests and takes up no queued work: `web`, or `api` and `app` before it. */
function isHttpService(service: ProcessServiceManifest): boolean {
  if (service.kind) return service.kind === "http"
  return service.name === "web" || service.name === "api" || service.name === "app"
}

/** The release with nothing but its web server, and the rest held back. */
export function withWebOnly(manifest: ProcessManifest): ProcessManifest {
  const { services, ...release } = withEveryService(manifest)
  const heldBack = services.filter((service) => !isHttpService(service))

  return { ...release, services: services.filter(isHttpService), heldBack }
}

/** The release with every service it was deployed with. */
export function withEveryService(manifest: ProcessManifest): ProcessManifest {
  const { heldBack = [], services, ...release } = manifest
  return { ...release, services: [...services, ...heldBack] }
}

/**
 * Writes a manifest that a release from before the `agents` service can read too: going back to one
 * runs its server half over the live manifest, and it refuses a kind it does not know. Agents are
 * workers to it, which drain as they should. `parseService` reads them back.
 *
 * For the deploy account alone: a preview's holds its copy's database login.
 */
export async function saveProcessManifest(path: string, manifest: ProcessManifest): Promise<void> {
  const readable = (services: readonly ProcessServiceManifest[]) =>
    services.map((service) =>
      service.kind === "agents" ? { ...service, kind: "workers" as const } : service
    )
  const saved: ProcessManifest = {
    ...manifest,
    services: readable(manifest.services),
    ...(manifest.heldBack ? { heldBack: readable(manifest.heldBack) } : {}),
  }
  await writeFileAtomically(path, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 })
}

export async function loadProcessManifest(path: string): Promise<ProcessManifest> {
  return parseProcessManifest(JSON.parse(await readFile(path, "utf8")), path)
}

export function statePath(manifest: Pick<ProcessManifest, "runDir">): string {
  return resolve(manifest.runDir, "state.json")
}

export function controlDir(manifest: Pick<ProcessManifest, "runDir">): string {
  return resolve(manifest.runDir, "control")
}

export function responseDir(manifest: Pick<ProcessManifest, "runDir">): string {
  return resolve(manifest.runDir, "responses")
}

export function parseProcessManifest(value: unknown, source = "process manifest"): ProcessManifest {
  const manifest = record(value, source)
  if (manifest.version !== 1) throw new Error(`[SshTarget] ${source}.version must be 1`)
  const slot = parseSlot(manifest.slot, `${source}.slot`)

  return {
    version: 1,
    name: string(manifest.name, `${source}.name`),
    ...(slot === undefined ? {} : { slot }),
    ...(manifest.holdExclusive === true ? { holdExclusive: true } : {}),
    cwd: string(manifest.cwd, `${source}.cwd`),
    runDir: string(manifest.runDir, `${source}.runDir`),
    logDir: string(manifest.logDir, `${source}.logDir`),
    releasePath: string(manifest.releasePath, `${source}.releasePath`),
    ...(manifest.env === undefined ? {} : { env: environment(manifest.env, `${source}.env`) }),
    services: parseServices(manifest.services, `${source}.services`),
    ...(manifest.heldBack === undefined
      ? {}
      : { heldBack: parseServices(manifest.heldBack, `${source}.heldBack`) }),
  }
}

function parseServices(value: unknown, source: string): ProcessServiceManifest[] {
  if (!Array.isArray(value)) throw new Error(`[SshTarget] ${source} must be an array`)
  return value.map((service, index) => parseService(service, `${source}[${index}]`))
}

function parseService(value: unknown, source: string): ProcessServiceManifest {
  const service = record(value, source)
  if (!Array.isArray(service.args) || service.args.some((arg) => typeof arg !== "string")) {
    throw new Error(`[SshTarget] ${source}.args must be an array of strings`)
  }
  const env = environment(service.env, `${source}.env`)
  const name = string(service.name, `${source}.name`)
  const savedKind = parseKind(service.kind, `${source}.kind`)
  const kind = savedKind === "workers" && name === "agents" ? "agents" : savedKind

  return {
    name,
    ...(kind === undefined ? {} : { kind }),
    processName: string(service.processName, `${source}.processName`),
    command: string(service.command, `${source}.command`),
    args: service.args,
    env,
    instances: positiveInteger(service.instances, `${source}.instances`),
    killTimeoutMs: positiveInteger(service.killTimeoutMs, `${source}.killTimeoutMs`),
    restartDelayMs: positiveInteger(service.restartDelayMs, `${source}.restartDelayMs`),
    ...(service.maxMemory === undefined
      ? {}
      : { maxMemory: string(service.maxMemory, `${source}.maxMemory`) }),
  }
}

function parseSlot(value: unknown, source: string): DeploySlot | undefined {
  if (value === undefined) return undefined
  if (value === "blue" || value === "green") return value
  throw new Error(`[SshTarget] ${source} must be 'blue' or 'green'`)
}

function parseKind(value: unknown, source: string): ProcessServiceKind | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string" && (SERVICE_KINDS as readonly string[]).includes(value)) {
    return value as ProcessServiceKind
  }
  throw new Error(`[SshTarget] ${source} must be one of: ${SERVICE_KINDS.join(", ")}`)
}

function environment(value: unknown, source: string): Record<string, string> {
  const env = record(value, source)
  for (const [key, variable] of Object.entries(env)) {
    if (typeof variable !== "string")
      throw new Error(`[SshTarget] ${source}.${key} must be a string`)
  }
  return env as Record<string, string>
}

function record(value: unknown, source: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`[SshTarget] ${source} must be an object`)
  }
  return value as Record<string, unknown>
}

function string(value: unknown, source: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`[SshTarget] ${source} must be a non-empty string`)
  }
  return value
}

function positiveInteger(value: unknown, source: number | string): number {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new Error(`[SshTarget] ${source} must be a positive integer`)
  }
  return value as number
}
