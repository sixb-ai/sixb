import { stat } from "node:fs/promises"
import { basename, dirname, resolve, sep } from "node:path"
import { setApiPublicOrigin } from "@sixb/core/internal/runtime"
import { type LoadedSixbHost, loadSixbFromEntry } from "./loadSixb"
import type { ProductionRole } from "./production-roles"
import { configuredOrigin } from "./public-origin"
import { assertShareableProviders } from "./shareable-providers"

export interface RuntimeEntryOptions {
  readonly entry?: string
}

export interface ProductionRuntimeOptions extends RuntimeEntryOptions {
  /**
   * The role being started. Required so the provider guard cannot be skipped by
   * forgetting to call it: every production role goes through this loader, and the
   * role union in `shareable-providers` decides whether the guard applies.
   */
  readonly role: ProductionRole
  /** `--public-origin`, ahead of `SIXB_PUBLIC_ORIGIN`. */
  readonly publicOrigin?: string
}

export interface ProductionPaths {
  readonly projectRoot: string
  readonly buildOutdir: string
}

export async function resolveRuntimeEntry(options: RuntimeEntryOptions = {}): Promise<string> {
  const sourceEntry = resolve("sixb.config.ts")
  const defaultBuiltEntry = resolve(".sixb/dist/sixb.config.js")

  if (options.entry) {
    return resolve(options.entry)
  }

  const builtInfo = await stat(defaultBuiltEntry).catch(() => null)
  return builtInfo ? defaultBuiltEntry : sourceEntry
}

export async function loadProductionSixb(
  options: ProductionRuntimeOptions
): Promise<{ entry: string; sixb: LoadedSixbHost; projectRoot: string; buildOutdir: string }> {
  const entry = await resolveRuntimeEntry(options)
  // Before the project's code runs: the providers it constructs size their database connections
  // for the role (`readConnectionBudget` in core).
  process.env.SIXB_ROLE = options.role
  const sixb = await loadSixbFromEntry(entry)
  assertShareableProviders(sixb, options.role)
  recordApiPublicOrigin(sixb, options.publicOrigin)

  const paths = await resolveProductionPaths(entry)

  return {
    entry,
    sixb,
    projectRoot: paths.projectRoot,
    buildOutdir: paths.buildOutdir,
  }
}

/**
 * Tell a role's host where the API is reachable, so the Actions it runs can hand out URLs a third
 * party will fetch (`blobs.createDownloadUrl()`): every role runs some, the orchestrator those of
 * the held calls its repairs finish. The web server records again the origin it serves. Without
 * one, those calls fail and name the variable.
 */
export function recordApiPublicOrigin(sixb: LoadedSixbHost, value: string | undefined): void {
  const origin = configuredOrigin(value, "SIXB_PUBLIC_ORIGIN", "public origin")
  if (origin) setApiPublicOrigin(sixb, origin)
}

export async function resolveProductionPaths(entry: string): Promise<ProductionPaths> {
  const resolvedEntry = resolve(entry)
  const projectRoot = resolveProjectRoot(resolvedEntry)
  const defaultBuildOutdir = resolve(projectRoot, ".sixb", "dist")

  if (isDefaultBuildEntry(resolvedEntry)) {
    return { projectRoot, buildOutdir: defaultBuildOutdir }
  }

  const entryDir = dirname(resolvedEntry)
  if (await isCustomBuildOutdirEntry(resolvedEntry, entryDir)) {
    return { projectRoot, buildOutdir: entryDir }
  }

  return { projectRoot, buildOutdir: defaultBuildOutdir }
}

function resolveProjectRoot(entry: string): string {
  const resolvedEntry = resolve(entry)
  const distMarker = `${sep}.sixb${sep}dist${sep}`
  const distIndex = resolvedEntry.lastIndexOf(distMarker)

  if (distIndex >= 0) {
    return resolvedEntry.slice(0, distIndex)
  }

  return dirname(resolvedEntry)
}

export function builtAppOutdir(buildOutdir: string): string {
  return resolve(buildOutdir, "app")
}

export async function hasBuiltApp(appOutdir: string): Promise<boolean> {
  const shells = await Promise.all(
    ["index.html", "shared-index.html"].map((file) =>
      stat(resolve(appOutdir, file))
        .then((info) => info.isFile())
        .catch(() => false)
    )
  )
  return shells.every(Boolean)
}

function isDefaultBuildEntry(entry: string): boolean {
  return entry.includes(`${sep}.sixb${sep}dist${sep}`)
}

async function isCustomBuildOutdirEntry(entry: string, entryDir: string): Promise<boolean> {
  if (basename(entry) !== "sixb.config.js") {
    return false
  }

  // `sixb build` always writes the app next to the entry.
  return await stat(builtAppOutdir(entryDir))
    .then((info) => info.isDirectory())
    .catch(() => false)
}
