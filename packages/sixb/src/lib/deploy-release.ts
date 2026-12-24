import type {
  DeployCheck,
  DeployCommand,
  DeployConfig,
  DeployEnv,
  DeployHttpServiceName,
  DeployProcessDefinition,
  DeployRelease,
  DeployReleaseHttp,
  DeployReleaseProcess,
  DeployReleaseService,
  DeployScalableProcessOptions,
  DeployServiceName,
  DeploySharesConfig,
  DeployWorkersConfig,
  DeployWorkerType,
} from "@sixb/core/deploy"
import {
  DEPLOY_SERVICES,
  isDeployHttpService,
  isDeploySingletonService,
} from "@sixb/core/internal/deploy"
import { SixbCliError } from "./errors"
import type { ProductionRole } from "./production-roles"

/**
 * The service that deploys each production role. Total over the role union: a new role does not
 * compile until it names its service, or `null` for a role a deployment never runs on its own.
 */
const ROLE_SERVICES = {
  web: "web",
  orchestrator: "orchestrator",
  "worker-group": "workers",
  // A deployment co-hosts its workers in one `worker-group`; `workers.process.instances` scales it.
  worker: null,
} as const satisfies Record<ProductionRole, DeployServiceName | null>

type RoleOf<Service extends DeployServiceName> = {
  [Role in ProductionRole]: (typeof ROLE_SERVICES)[Role] extends Service ? Role : never
}[ProductionRole]

/** The role behind each service. A service that no role deploys does not compile. */
const SERVICE_ROLES: { readonly [Service in DeployServiceName]: RoleOf<Service> } = {
  web: "web",
  orchestrator: "orchestrator",
  workers: "worker-group",
}

/** The variable each role reads for a surface's public origin. */
const PUBLIC_ORIGIN_ENV = {
  web: "SIXB_PUBLIC_ORIGIN",
} as const satisfies Record<DeployHttpServiceName, string>

/** Answers 200 once storage is reachable and its schema current; see `server/src/routes/status.ts`. */
const API_READINESS_PATH = "/ready"

const DEFAULT_KILL_TIMEOUT_MS = 10_000
const DEFAULT_RESTART_DELAY_MS = 1_000

/**
 * Every service runs Actions in process: the web server for the requests it serves, the workers for
 * workflow action nodes, the orchestrator for the held calls its agent repairs run. Stopping, each
 * first waits up to 65 s for the Actions it is running and their effects
 * (`ACTION_RUN_DRAIN_TIMEOUT_MS` in core), so a graceful restart must not kill it before. A literal
 * keeps the runtime out of the deploy command; `deploy.test.ts` holds the two together.
 */
const SERVICE_KILL_TIMEOUT_MS = 70_000

export interface DeployReleaseOptions {
  /** The Bun version the project runs on, from its `packageManager` or the running Bun. */
  readonly bunVersion: string
  /** Whether a deploy writes the target's `.env` from the project's source. */
  readonly envFromSource?: boolean
  /** Which of the source's environments that is. Defaults to `prod`. */
  readonly env?: "prod" | "preview"
}

export function buildDeployRelease(
  config: DeployConfig,
  options: DeployReleaseOptions
): DeployRelease {
  const enabled = enabledServices(config)
  const http = resolveHttpServices(config, enabled)
  const shares = resolveShares(config, http)

  // Every service gets every origin: the API checks browser origins, and agent workers call it.
  const env: DeployEnv = {
    NODE_ENV: "production",
    ...Object.fromEntries(
      [...http].map(([service, address]) => [PUBLIC_ORIGIN_ENV[service], address.publicOrigin])
    ),
    ...(shares ? { SIXB_SHARE_PUBLIC_ORIGIN: `https://${shares.domain}` } : {}),
    // Production signs people into the previews it deployed, each at its own name under this.
    ...(config.previews ? { SIXB_PREVIEW_DOMAIN: config.previews.domain } : {}),
    ...config.env,
  }

  return {
    name: config.name,
    target: { kind: config.target.kind, location: config.target.location },
    bunVersion: options.bunVersion,
    env,
    steps: {
      ...(options.envFromSource
        ? { env: sixb("env", "pull", "--env", options.env ?? "prod") }
        : {}),
      build: [sixb("build")],
      // One project load: migrate, then probe every provider, so a broker or queue the services
      // cannot reach fails the deploy instead of passing for healthy, then the lake's datasets.
      beforeStart: [sixb("check", "--migrate", "--lake")],
    },
    services: [
      ...enabled.map((service) => sixbService(config, service, env, http)),
      ...Object.entries(config.processes ?? {}).map(([name, definition]) =>
        projectProcess(name, definition, env)
      ),
    ],
    ...(shares ? { shares } : {}),
  }
}

/** Whether the web service serves the API without the app. */
function servesApiOnly(config: DeployConfig): boolean {
  const web = config.services?.web
  return typeof web === "object" && web.apiOnly === true
}

/** The share domain proxies to the web service under a hostname of its own. */
function resolveShares(
  config: DeployConfig,
  http: ReadonlyMap<DeployHttpServiceName, DeployReleaseHttp>
): DeploySharesConfig | undefined {
  if (!config.shares) return undefined

  const { domain } = config.shares
  if (!http.has("web") || servesApiOnly(config)) {
    throw new SixbCliError(
      "[SixbDeploy] shares.domain needs the web service with the app enabled.",
      {
        remediation: "Deploy the web service without `apiOnly`, or remove `shares`.",
      }
    )
  }
  for (const [service, address] of http) {
    if (address.domain.toLowerCase() === domain.toLowerCase()) {
      throw new SixbCliError(
        `[SixbDeploy] shares.domain and services.${service} both use ${domain}.`,
        {
          remediation: "Give the share domain its own hostname.",
        }
      )
    }
  }
  return config.shares
}

/** Where browsers reach each HTTP service the deployment runs. */
export function deployPublicOrigins(
  config: DeployConfig
): Partial<Record<DeployHttpServiceName, string>> {
  return Object.fromEntries(
    [...resolveHttpServices(config, enabledServices(config))].map(([service, address]) => [
      service,
      address.publicOrigin,
    ])
  )
}

function enabledServices(config: DeployConfig): DeployServiceName[] {
  return DEPLOY_SERVICES.filter((service) => config.services?.[service] !== false)
}

function sixbService(
  config: DeployConfig,
  service: DeployServiceName,
  env: DeployEnv,
  http: ReadonlyMap<DeployHttpServiceName, DeployReleaseHttp>
): DeployReleaseService {
  const role = SERVICE_ROLES[service]
  const override = config.services?.[service]
  const options = typeof override === "object" ? override : {}
  const address = isDeployHttpService(service) ? http.get(service) : undefined
  const workers = config.services?.workers
  const apiOnly = service === "web" && servesApiOnly(config)
  const args = address
    ? [
        role,
        "--host",
        address.host,
        "--port",
        String(address.port),
        ...(apiOnly ? ["--api-only"] : []),
      ]
    : service === "workers"
      ? workerGroupArgs(typeof workers === "object" ? workers : {})
      : [role]

  const processOptions: DeployScalableProcessOptions = options.process ?? {}
  return {
    name: service,
    kind: address ? "http" : isDeploySingletonService(service) ? "singleton" : "workers",
    // The release migrates storage once, before any service starts, so no service races it.
    command: { program: "sixb", args: ["serve", ...args, "--no-migrate"] },
    env: { ...env, ...options.env },
    instances: processOptions.instances ?? 1,
    ...(address ? { http: address } : {}),
    process: releaseProcess(processOptions, { killTimeoutMs: SERVICE_KILL_TIMEOUT_MS }),
  }
}

/**
 * What a config leaves undone for want of a worker. Only the project knows whether it has datasets,
 * and this reads the config alone, so it warns and never stops a deploy.
 */
export function workerChecks(config: DeployConfig): readonly DeployCheck[] {
  const { workers } = config.services ?? {}
  const types = typeof workers === "object" ? workers.types : undefined
  const omitted = (type: DeployWorkerType) =>
    workers === false || (Array.isArray(types) && !types.includes(type))

  return [
    ...(omitted("lake")
      ? [
          {
            id: "lake-retention",
            label: "Lake retention",
            status: "warning" as const,
            detail: "Not deployed: a `lake` worker runs it.",
            remedy: "Deploy one, or a project with datasets keeps every replaced version.",
          },
          {
            id: "dataset-ingestion",
            label: "Dataset ingestion",
            status: "warning" as const,
            detail: "Not deployed: a `lake` worker writes what `ingest` stores.",
            remedy: "Deploy one, or ingested changes wait and never reach their dataset.",
          },
        ]
      : []),
    ...(config.previews && omitted("branches")
      ? [
          {
            id: "preview-copies",
            label: "Preview copies",
            status: "warning" as const,
            detail: "Not deployed: a `branches` worker makes the copy each preview runs on.",
            remedy: "Deploy one, or `sixb deploy --preview` waits for a copy nobody makes.",
          },
        ]
      : []),
  ]
}

function workerGroupArgs(options: DeployWorkersConfig): string[] {
  const types = options.types === undefined || options.types === "all" ? [] : options.types
  const args = ["worker-group", ...types]

  for (const [workerType, concurrency] of Object.entries(options.concurrency ?? {})) {
    args.push("--concurrency", `${workerType}=${concurrency}`)
  }
  return args
}

function projectProcess(
  name: string,
  definition: DeployProcessDefinition,
  env: DeployEnv
): DeployReleaseService {
  const processOptions = definition.process ?? {}
  return {
    name,
    kind: "script",
    command: { program: "bun", args: [definition.entrypoint, ...(definition.args ?? [])] },
    env: { ...env, ...definition.env },
    instances: processOptions.instances ?? 1,
    process: releaseProcess(processOptions, { killTimeoutMs: DEFAULT_KILL_TIMEOUT_MS }),
  }
}

function resolveHttpServices(
  config: DeployConfig,
  enabled: readonly DeployServiceName[]
): Map<DeployHttpServiceName, DeployReleaseHttp> {
  const resolved = new Map<DeployHttpServiceName, DeployReleaseHttp>()
  const domains = new Map<string, DeployHttpServiceName>()
  const ports = new Map<number, DeployHttpServiceName>()

  for (const service of enabled.filter(isDeployHttpService)) {
    const override = config.services?.[service]
    const domain =
      (typeof override === "object" ? override.domain : undefined) ?? defaultDomain(config, service)
    const address = config.target.listenAddress(service)

    const sharedDomain = domains.get(domain.toLowerCase())
    if (sharedDomain) {
      throw new SixbCliError(
        `[SixbDeploy] services.${sharedDomain} and services.${service} both use ${domain}.`,
        { remediation: "Give each HTTP service its own domain." }
      )
    }
    const sharedPort = ports.get(address.port)
    if (sharedPort) {
      throw new SixbCliError(
        `[SixbDeploy] ${sharedPort} and ${service} both listen on port ${address.port}.`,
        { remediation: "Give each HTTP service its own port in the target's `ports`." }
      )
    }
    domains.set(domain.toLowerCase(), service)
    ports.set(address.port, service)
    resolved.set(service, {
      ...address,
      domain,
      publicOrigin: `https://${domain}`,
      ...(service === "web" ? { readinessPath: API_READINESS_PATH } : {}),
    })
  }

  return resolved
}

function defaultDomain(config: DeployConfig, service: DeployHttpServiceName): string {
  const label = config.name
  if (config.domain === undefined) {
    throw new SixbCliError(`[SixbDeploy] services.${service} has no domain.`, {
      remediation:
        `Set \`domain\` to serve it at ${label}.<domain>, set services.${service}.domain, or ` +
        `turn it off with \`${service}: false\`.`,
    })
  }
  // A hostname label holds at most 63 characters.
  if (label.length > 63) {
    throw new SixbCliError(
      `[SixbDeploy] The default domain ${label}.${config.domain} is too long.`,
      {
        remediation: `Set services.${service}.domain.`,
      }
    )
  }
  return `${label}.${config.domain}`
}

function releaseProcess(
  options: DeployScalableProcessOptions,
  defaults: { readonly killTimeoutMs: number }
): DeployReleaseProcess {
  return {
    killTimeoutMs: options.killTimeoutMs ?? defaults.killTimeoutMs,
    restartDelayMs: options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS,
    ...(options.maxMemory === undefined ? {} : { maxMemory: options.maxMemory.trim() }),
  }
}

function sixb(...args: string[]): DeployCommand {
  return { program: "sixb", args }
}
