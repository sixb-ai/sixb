import { posix } from "node:path"
import type { DeployHttpServiceName, DeployPreview } from "@sixb/core/deploy"

/** The read-only token a deploy pulls `.env` with, for a project with a source. */
export const ENV_TOKEN_FILE = "env-token"

/**
 * A deployment runs in one of two slots. A release starts in the idle one, beside the live one,
 * and takes traffic once it is healthy.
 */
export type DeploySlot = "blue" | "green"

export const SLOTS: readonly DeploySlot[] = ["blue", "green"]

/** The loopback ports each slot's HTTP services listen on. Caddy forwards to the live slot's. */
export const SLOT_PORTS = {
  blue: { web: 3001 },
  green: { web: 3011 },
} as const satisfies Record<DeploySlot, Record<DeployHttpServiceName, number>>

/** The loopback ports a deployment's two slots listen on. */
export type SlotPorts = Readonly<
  Record<DeploySlot, Readonly<Record<DeployHttpServiceName, number>>>
>

export function otherSlot(slot: DeploySlot): DeploySlot {
  return slot === "blue" ? "green" : "blue"
}

/**
 * Where a deployment lives on its server: one folder in the deploy account's home, plus Bun, the
 * slot service and the Caddy routes.
 *
 *   ~/<name>/releases/<id>      immutable releases: code, node_modules, .sixb/dist, .env
 *   ~/<name>/current            the live release
 *   ~/<name>/code               `current`, for scripts and older tools that look here
 *   ~/<name>/shared/.env        the `.env` kept on the server, for a project without a source
 *   ~/<name>/env-token          the token a deploy pulls `.env` with, for a project with one
 *   ~/<name>/deploy/            lock, uploads, release record, live slot, slot launchers, ctl
 *   ~/<name>/run/<slot>/        each slot's supervisor state, control requests and logs
 *   ~/<name>/desktop/           the desktop app's release for each system, which the app serves
 *   ~/.sixb/bun/<version>/      Bun, shared by releases on the same version
 *
 * A branch's preview is laid out the same way in `~/<name>/previews/<namespace>/`. Previews share
 * the settings and the lock of `~/<name>/`, in an account that holds no deployment.
 */
export interface DeploymentLayout {
  /** What its units and routes are named after: `<name>`, or `<name>--<namespace>` for a preview. */
  readonly name: string
  readonly home: string
  readonly root: string
  readonly releasesDir: string
  readonly currentLink: string
  readonly code: string
  readonly sharedEnv: string
  readonly envToken: string
  readonly deployDir: string
  readonly incomingDir: string
  readonly runsDir: string
  readonly lock: string
  readonly releaseRecord: string
  /** Names the live slot. */
  readonly liveSlotFile: string
  /** Every preview's folder is here. */
  readonly previewsDir: string
  /** The ports a preview's slots listen on, once it has claimed them. */
  readonly portsFile: string
  /** What `status`, `logs` and the other operations run: the live release's server half. */
  readonly ctl: string
  readonly unitDir: string
  /** The slot service's template, instantiated as `sixb-<name>@blue` and `sixb-<name>@green`. */
  readonly unitTemplate: string
  readonly caddyDir: string
  readonly caddySnippet: string
  /** Outside the releases, so a deploy leaves the desktop app's releases alone. */
  readonly desktopDir: string
}

export interface SlotLayout {
  readonly slot: DeploySlot
  readonly unit: string
  /**
   * What the slot may use of the machine, for a preview. Each slot's own: the template is both
   * slots', and systemd applies what changes there to the one that serves.
   */
  readonly limits: string
  readonly manifest: string
  /** What the slot's service runs: its release's supervisor, with its Bun. */
  readonly launcher: string
  readonly runDir: string
  readonly logDir: string
}

/** A deployment from before slots: one service, one manifest. Adopted by its first slot deploy. */
export interface LegacyLayout {
  readonly unit: string
  readonly unitPath: string
  readonly manifest: string
}

/** A deployment, or one of its previews, on the server. */
export interface DeploymentRef {
  readonly name: string
  readonly preview?: Pick<DeployPreview, "namespace">
}

/** Its folder, from the account's home. */
export function deploymentFolder({ name, preview }: DeploymentRef): string {
  return preview ? posix.join(name, "previews", preview.namespace) : name
}

/** What its units and routes are named after. */
export function deploymentName({ name, preview }: DeploymentRef): string {
  return preview ? `${name}--${preview.namespace}` : name
}

/** Where a deployment lives: under the home of the account it runs as, whichever that is. */
export function deploymentLayout(
  input: DeploymentRef & { readonly home: string; readonly user: string }
) {
  const name = deploymentName(input)
  const shared = posix.join(input.home, input.name)
  const root = posix.join(input.home, deploymentFolder(input))
  const deployDir = posix.join(root, "deploy")
  const unitDir = posix.join(input.home, ".config", "systemd", "user")
  // Each account writes routes only in its own folder, which the server's Caddyfile imports.
  const caddyDir = posix.join("/etc/caddy/sixb.d", input.user)
  return {
    name,
    home: input.home,
    root,
    releasesDir: posix.join(root, "releases"),
    currentLink: posix.join(root, "current"),
    code: posix.join(root, "code"),
    sharedEnv: posix.join(shared, "shared", ".env"),
    envToken: posix.join(shared, ENV_TOKEN_FILE),
    deployDir,
    incomingDir: posix.join(deployDir, "incoming"),
    runsDir: posix.join(deployDir, "runs"),
    lock: posix.join(shared, "deploy", "lock"),
    releaseRecord: posix.join(deployDir, "release.json"),
    liveSlotFile: posix.join(deployDir, "live-slot"),
    previewsDir: posix.join(shared, "previews"),
    portsFile: posix.join(deployDir, "ports.json"),
    ctl: posix.join(deployDir, "ctl"),
    unitDir,
    unitTemplate: posix.join(unitDir, `sixb-${name}@.service`),
    caddyDir,
    caddySnippet: posix.join(caddyDir, `${name}.caddy`),
    desktopDir: posix.join(root, "desktop"),
  } satisfies DeploymentLayout
}

export function slotLayout(layout: DeploymentLayout, slot: DeploySlot): SlotLayout {
  const runDir = posix.join(layout.root, "run", slot)
  const unit = `sixb-${layout.name}@${slot}.service`
  return {
    slot,
    unit,
    limits: posix.join(layout.unitDir, `${unit}.d`, "limits.conf"),
    manifest: posix.join(layout.deployDir, `${slot}.json`),
    launcher: posix.join(layout.deployDir, slot),
    runDir,
    logDir: posix.join(runDir, "logs"),
  }
}

export function legacyLayout(layout: DeploymentLayout): LegacyLayout {
  const unit = `sixb-${layout.name}.service`
  return {
    unit,
    unitPath: posix.join(layout.unitDir, unit),
    manifest: posix.join(layout.deployDir, "processes.json"),
  }
}

export interface ReleaseLayout {
  readonly id: string
  readonly root: string
  /** The project inside the release: its root, or a folder of a monorepo. */
  readonly project: string
  readonly bunDir: string
  readonly bun: string
}

export function releaseLayout(
  layout: DeploymentLayout,
  input: { readonly id: string; readonly projectPath: string; readonly bunVersion: string }
): ReleaseLayout {
  const root = posix.join(layout.releasesDir, input.id)
  const bunDir = posix.join(layout.home, ".sixb", "bun", input.bunVersion)
  return {
    id: input.id,
    root,
    project: posix.join(root, input.projectPath),
    bunDir,
    bun: posix.join(bunDir, "bun"),
  }
}
