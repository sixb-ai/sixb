import type {
  DeployConfig,
  DeployEnv,
  DeployPreview,
  DeployPreviewsConfig,
  DeployRelease,
  DeployWorkersConfig,
} from "@sixb/core/deploy"
import {
  assertGitBranchName,
  assertPreviewSiteApart,
  BRANCH_COPIED_AT_ENV,
  BRANCH_KEY_ENV,
  BRANCH_PRODUCTION_ORIGIN_ENV,
  BRANCH_PUBLIC_ORIGIN_ENV,
  branchNamespaceName,
} from "@sixb/core/internal/branches"
import { branchModeEnv } from "@sixb/core/internal/runtime"
import {
  buildDeployRelease,
  type DeployReleaseOptions,
  deployPublicOrigins,
} from "./deploy-release"
import { SixbCliError } from "./errors"
import type { PreviewOpened } from "./preview-api"

// A branch's preview is the deployment `sixb.deploy.ts` describes, made small: the same services,
// one process each, on the preview's own copy of production, where the project's previews run.

const DEFAULT_MAX_PREVIEWS = 3
const DEFAULT_PREVIEW_MEMORY = "2G"

/** Where the project's previews run. */
export function previewsOf(config: DeployConfig): DeployPreviewsConfig {
  // Its hosts are compared with the URLs production gives, which are lowercase.
  if (config.previews) return { ...config.previews, domain: config.previews.domain.toLowerCase() }

  throw new SixbCliError("[SixbDeploy] sixb.deploy.ts says nothing of previews.", {
    remediation:
      'Add `previews: { target: new SshTarget({ host, user: "sixb-previews" }), domain }` to it.',
  })
}

/** A git branch's preview, by the name it goes by in domains, files and units. */
export function previewOf(branch: string): DeployPreview {
  assertGitBranchName(branch)
  return { branch, namespace: branchNamespaceName(branch) }
}

/** Where a preview is served. */
export function previewOrigin(
  { namespace }: DeployPreview,
  { domain }: DeployPreviewsConfig
): string {
  return `https://${namespace}.${domain}`
}

/**
 * Refuses a preview domain on production's own site, before anything is shipped: production's web
 * server would refuse to start with it.
 */
export function assertPreviewsApart(config: DeployConfig): void {
  if (!config.previews) return

  const origins = Object.entries(deployPublicOrigins(config))
  assertPreviewSiteApart(
    config.previews.domain,
    origins.map(([service, origin]) => ({ what: service, host: new URL(origin).hostname })),
    "previews.domain"
  )
}

export interface PreviewReleaseOptions extends DeployReleaseOptions {
  readonly preview: DeployPreview
  /** What production gave the preview to run with. Without it, the release only shows its shape. */
  readonly opened?: PreviewOpened
}

export function buildPreviewRelease(
  config: DeployConfig,
  { preview, opened, ...options }: PreviewReleaseOptions
): DeployRelease {
  const previews = previewsOf(config)
  const release = buildDeployRelease(previewConfig(config, previews, preview), {
    ...options,
    env: "preview",
  })

  // Over what the project sets, for every service and step: what makes them run as this branch.
  const branch: DeployEnv = {
    [BRANCH_PUBLIC_ORIGIN_ENV]: previewOrigin(preview, previews),
    ...productionOrigin(config),
    ...(opened ? openedEnv(opened) : {}),
  }

  return {
    ...release,
    env: { ...withoutConnections(release.env), ...branch },
    services: release.services.map((service) => ({
      ...service,
      env: { ...withoutConnections(service.env), ...branch },
    })),
    preview: {
      ...preview,
      max: previews.max ?? DEFAULT_MAX_PREVIEWS,
      memory: (previews.limits?.memory ?? DEFAULT_PREVIEW_MEMORY).trim(),
      ...(previews.limits?.cpu === undefined ? {} : { cpu: previews.limits.cpu }),
    },
  }
}

/**
 * The project's deployment as its preview runs it: no share domain, no script of the project's own,
 * which the framework can't keep off production, and one process of each service.
 */
function previewConfig(
  { name, env, services }: DeployConfig,
  { target, domain }: DeployPreviewsConfig,
  { namespace }: DeployPreview
): DeployConfig {
  if (services?.web === false) {
    throw new SixbCliError("[SixbDeploy] A preview needs the web service: people open it there.", {
      remediation: "Deploy the web service, or remove `previews`.",
    })
  }

  return {
    name,
    target,
    ...(env ? { env } : {}),
    services: {
      web: {
        ...(typeof services?.web === "object" ? services.web : {}),
        domain: `${namespace}.${domain}`,
      },
      ...(services?.orchestrator ? { orchestrator: services.orchestrator } : {}),
      workers: previewWorkers(services?.workers),
    },
  }
}

/** Without the database connections production's processes take: a branch's have a budget of their own. */
function withoutConnections({ SIXB_DB_CONNECTIONS: _production, ...env }: DeployEnv): DeployEnv {
  return env
}

/** One group of workers, without production's own: a branch runs no branches. */
function previewWorkers(
  workers: boolean | DeployWorkersConfig | undefined
): boolean | DeployWorkersConfig {
  if (typeof workers !== "object") return workers ?? true

  const { types, concurrency, process, ...rest } = workers
  const { branches: _branches, ...kept } = concurrency ?? {}
  const own = typeof types === "object" ? types.filter((type) => type !== "branches") : types
  if (own?.length === 0) return false

  return {
    ...rest,
    ...(own ? { types: own } : {}),
    concurrency: kept,
    ...(process ? { process: { ...process, instances: 1 } } : {}),
  }
}

/** The branch's bar links back to production's app, when it deploys one. */
function productionOrigin(config: DeployConfig): DeployEnv {
  const { web } = deployPublicOrigins(config)
  return web ? { [BRANCH_PRODUCTION_ORIGIN_ENV]: web } : {}
}

function openedEnv({ branch, copy, login, key, takenAt }: PreviewOpened): DeployEnv {
  return {
    ...branchModeEnv({ branch: { name: branch, copy }, login }),
    [BRANCH_KEY_ENV]: key,
    [BRANCH_COPIED_AT_ENV]: takenAt,
  }
}
