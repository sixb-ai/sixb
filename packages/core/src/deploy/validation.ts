import { WORKER_CLASS_OF } from "../workers/multiplexed-worker"
import { isWorkerSize, WORKER_SIZES } from "../workers/sizes"
import {
  DEPLOY_SERVICES,
  DEPLOY_WORKER_CLASSES,
  DEPLOY_WORKER_KINDS,
  isDeployHttpService,
  isDeploySingletonService,
} from "./services"
import type { DeployConfig } from "./types"

type UnknownRecord = Record<string, unknown>

const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const DOMAIN_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
const DOMAIN_PATTERN = new RegExp(`^${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})*$`, "i")
const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/
const MEMORY_PATTERN = /^\d+(?:\.\d+)?\s*(?:b|k|kb|m|mb|g|gb)?$/i
/** Longest delay a timer honors; anything larger fires immediately. */
const MAX_TIMER_MS = 2_147_483_647

const PROCESS_OPTIONS = ["killTimeoutMs", "restartDelayMs", "maxMemory"] as const
const SCALABLE_PROCESS_OPTIONS = [...PROCESS_OPTIONS, "instances"] as const

/**
 * Checks a loaded `sixb.deploy.ts` default export and returns it typed. Validates shape and
 * values only; `sixb deploy` resolves defaults and checks what depends on the target.
 */
export function validateDeployConfig(value: unknown): DeployConfig {
  const config = record(value, "The deploy config")
  knownKeys(config, ["name", "domain", "target", "env", "services", "processes", "shares"], "")

  name(config.name, "name")
  if (config.domain !== undefined) domain(config.domain, "domain")
  target(config.target)
  if (config.env !== undefined) env(config.env, "env")
  if (config.services !== undefined) services(config.services)
  if (config.processes !== undefined) processes(config.processes)
  if (config.shares !== undefined) shares(config.shares)

  return value as DeployConfig
}

function target(value: unknown): void {
  const hint = "Use a deploy target, such as `new SshTarget({ host })` from @sixb/deploy-ssh."
  if (typeof value !== "object" || value === null) {
    throw new Error(`[SixbDeploy] target is required. ${hint}`)
  }
  const candidate = value as UnknownRecord
  const methods = ["listenAddress", "deploy", "status", "logs", "control", "check"]
  if (
    typeof candidate.kind !== "string" ||
    typeof candidate.location !== "string" ||
    methods.some((method) => typeof candidate[method] !== "function")
  ) {
    throw new Error(`[SixbDeploy] target is not a deploy target. ${hint}`)
  }
}

function shares(value: unknown): void {
  const config = record(value, "shares")
  knownKeys(config, ["domain"], "shares")
  domain(config.domain, "shares.domain")
}

function services(value: unknown): void {
  const config = record(value, "services")
  knownKeys(config, DEPLOY_SERVICES, "services", {
    api: "The API and app are one `web` service now; remove `api` and configure `web`.",
    app: "The API and app are one `web` service now; remove `app` and configure `web`.",
    atlas: "Atlas's pages are part of the web service now; remove the setting and configure `web`.",
    scheduler: "The orchestrator runs cron schedules now; remove the setting.",
  })

  for (const service of DEPLOY_SERVICES) {
    const override = config[service]
    if (override === undefined || typeof override === "boolean") continue
    const path = `services.${service}`
    const options = record(override, path)

    if (isDeployHttpService(service)) {
      knownKeys(options, ["domain", "apiOnly", "env", "process"], path, {
        port: "The target picks the ports; remove the setting.",
      })
      if (options.domain !== undefined) domain(options.domain, `${path}.domain`)
      if (options.apiOnly !== undefined && typeof options.apiOnly !== "boolean") {
        throw new Error(`[SixbDeploy] ${path}.apiOnly must be a boolean.`)
      }
      if (options.process !== undefined) {
        processOptions(options.process, `${path}.process`, PROCESS_OPTIONS, {
          instances: "HTTP services run one process each.",
        })
      }
    } else if (isDeploySingletonService(service)) {
      knownKeys(options, ["env", "process"], path)
      if (options.process !== undefined) {
        processOptions(options.process, `${path}.process`, PROCESS_OPTIONS, {
          instances: `The ${service} runs exactly one process: a second would duplicate its work.`,
        })
      }
    } else if (service === "branches") {
      knownKeys(options, ["concurrency", "env", "process"], path)
      if (options.concurrency !== undefined) {
        positiveInteger(options.concurrency, `${path}.concurrency`)
      }
      if (options.process !== undefined) {
        processOptions(options.process, `${path}.process`, SCALABLE_PROCESS_OPTIONS)
      }
    } else {
      knownKeys(
        options,
        [
          "class",
          "kinds",
          "size",
          "concurrency",
          "realtimeConcurrency",
          "computeConcurrency",
          "env",
          "process",
        ],
        path,
        {
          types:
            "Worker selection now uses `class` (`all`, `realtime`, `compute`) and `kinds` (and `services.branches` for preview branches).",
        }
      )
      if (options.class !== undefined) workerClass(options.class, `${path}.class`)
      if (options.kinds !== undefined) workerKinds(options.kinds, `${path}.kinds`)
      if (options.size !== undefined) workerSizeOption(options.size, `${path}.size`)
      if (options.concurrency !== undefined) {
        if (typeof options.concurrency === "object" && options.concurrency !== null) {
          throw new Error(
            `[SixbDeploy] ${path}.concurrency is now a single number for single-class workers; ` +
              "use `realtimeConcurrency` and `computeConcurrency` when running both classes."
          )
        }
        positiveInteger(options.concurrency, `${path}.concurrency`)
        const selectedClasses = resolveSelectedClasses(
          options.class as string | undefined,
          options.kinds as readonly string[] | undefined
        )
        if (selectedClasses.size > 1) {
          throw new Error(
            `[SixbDeploy] ${path}.concurrency applies to a single worker class; ` +
              "set `class` (`realtime` or `compute`) or use `realtimeConcurrency` and `computeConcurrency`."
          )
        }
      }
      if (options.realtimeConcurrency !== undefined) {
        positiveInteger(options.realtimeConcurrency, `${path}.realtimeConcurrency`)
      }
      if (options.computeConcurrency !== undefined) {
        positiveInteger(options.computeConcurrency, `${path}.computeConcurrency`)
      }
      if (options.process !== undefined) {
        processOptions(options.process, `${path}.process`, SCALABLE_PROCESS_OPTIONS)
      }
    }

    if (options.env !== undefined) env(options.env, `${path}.env`)
  }
}

function processes(value: unknown): void {
  const config = record(value, "processes")

  for (const [processName, definition] of Object.entries(config)) {
    const path = `processes.${processName}`
    name(processName, path)
    if ((DEPLOY_SERVICES as readonly string[]).includes(processName)) {
      throw new Error(`[SixbDeploy] ${path} uses the name of a Sixb service. Rename the process.`)
    }

    const options = record(definition, path)
    knownKeys(options, ["entrypoint", "args", "env", "process"], path)
    entrypoint(options.entrypoint, `${path}.entrypoint`)
    if (options.args !== undefined) {
      if (!Array.isArray(options.args) || options.args.some((arg) => typeof arg !== "string")) {
        throw new Error(`[SixbDeploy] ${path}.args must be an array of strings.`)
      }
    }
    if (options.env !== undefined) env(options.env, `${path}.env`)
    if (options.process !== undefined) {
      processOptions(options.process, `${path}.process`, SCALABLE_PROCESS_OPTIONS)
    }
  }
}

function workerClass(value: unknown, path: string): void {
  if (!(DEPLOY_WORKER_CLASSES as readonly unknown[]).includes(value)) {
    throw new Error(`[SixbDeploy] ${path} must be one of ${DEPLOY_WORKER_CLASSES.join(", ")}.`)
  }
}

function workerKinds(value: unknown, path: string): void {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`[SixbDeploy] ${path} must be a non-empty list of worker kinds.`)
  }
  const seen = new Set<string>()
  for (const kind of value) {
    if (kind === "action") throw removedActionWorker(path)
    if (kind === "branches") {
      throw new Error(
        `[SixbDeploy] ${path} cannot include "branches"; enable preview branches with \`services.branches: true\`.`
      )
    }
    if (!(DEPLOY_WORKER_KINDS as readonly unknown[]).includes(kind)) {
      throw new Error(
        `[SixbDeploy] ${path} has unknown worker kind ${JSON.stringify(kind)}. ` +
          `Available: ${DEPLOY_WORKER_KINDS.join(", ")}.`
      )
    }
    if (seen.has(kind)) {
      throw new Error(`[SixbDeploy] ${path} lists ${kind} more than once.`)
    }
    seen.add(kind)
  }
}

function workerSizeOption(value: unknown, path: string): void {
  const available = Object.keys(WORKER_SIZES).join(", ")
  if (typeof value === "string") {
    if (!isWorkerSize(value)) {
      throw new Error(`[SixbDeploy] ${path} has unknown size '${value}'. Available: ${available}.`)
    }
    return
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`[SixbDeploy] ${path} must be a worker size or a non-empty list of sizes.`)
  }
  const seen = new Set<string>()
  for (const item of value) {
    if (!isWorkerSize(item)) {
      throw new Error(
        `[SixbDeploy] ${path} has unknown size ${JSON.stringify(item)}. Available: ${available}.`
      )
    }
    if (seen.has(item)) {
      throw new Error(`[SixbDeploy] ${path} lists size '${item}' more than once.`)
    }
    seen.add(item)
  }
}

function resolveSelectedClasses(
  selectedClass: string | undefined,
  selectedKinds: readonly string[] | undefined
): Set<string> {
  if (selectedKinds && selectedKinds.length > 0) {
    const classes = new Set<string>()
    for (const kind of selectedKinds) {
      const cls = WORKER_CLASS_OF[kind as keyof typeof WORKER_CLASS_OF]
      if (cls) classes.add(cls)
    }
    return classes
  }
  if (selectedClass === "realtime" || selectedClass === "compute") {
    return new Set([selectedClass])
  }
  return new Set(["realtime", "compute"])
}

/** `"action"` was a worker type until Actions ran in the process that requests them. */
function removedActionWorker(path: string): Error {
  return new Error(
    `[SixbDeploy] ${path} names "action", which is no longer a worker type: Actions run in the ` +
      "process that requests them (API, workflows, syncs). Remove it."
  )
}

function processOptions(
  value: unknown,
  path: string,
  allowed: readonly string[],
  hints: Readonly<Record<string, string>> = {}
): void {
  const options = record(value, path)
  knownKeys(options, allowed, path, hints)
  if (options.instances !== undefined) positiveInteger(options.instances, `${path}.instances`)
  if (options.killTimeoutMs !== undefined) {
    positiveInteger(options.killTimeoutMs, `${path}.killTimeoutMs`, MAX_TIMER_MS)
  }
  if (options.restartDelayMs !== undefined) {
    positiveInteger(options.restartDelayMs, `${path}.restartDelayMs`, MAX_TIMER_MS)
  }
  if (options.maxMemory !== undefined) {
    if (typeof options.maxMemory !== "string" || !MEMORY_PATTERN.test(options.maxMemory.trim())) {
      throw new Error(`[SixbDeploy] ${path}.maxMemory must be a size such as "512M" or "2G".`)
    }
  }
}

function entrypoint(value: unknown, path: string): void {
  string(value, path)
  const segments = value.split(/[\\/]/)
  if (value.startsWith("/") || segments.includes("..")) {
    throw new Error(
      `[SixbDeploy] ${path} must be a path inside the project, relative to its directory.`
    )
  }
}

function env(value: unknown, path: string): void {
  const variables = record(value, path)
  for (const [key, variable] of Object.entries(variables)) {
    if (!ENV_NAME_PATTERN.test(key)) {
      throw new Error(
        `[SixbDeploy] ${path}.${key} is not a valid environment variable name. ` +
          "Use uppercase letters, digits, and underscores."
      )
    }
    if (typeof variable !== "string") {
      throw new Error(`[SixbDeploy] ${path}.${key} must be a string.`)
    }
  }
}

function name(value: unknown, path: string): void {
  string(value, path)
  if (!NAME_PATTERN.test(value) || value.length > 63) {
    throw new Error(
      `[SixbDeploy] ${path} must use lowercase letters, numbers, and hyphens, ` +
        "start and end with a letter or number, and be at most 63 characters."
    )
  }
}

function domain(value: unknown, path: string): void {
  string(value, path)
  if (value.includes("://") || value.includes("/")) {
    throw new Error(`[SixbDeploy] ${path} must be a hostname such as app.example.com, not a URL.`)
  }
  if (value.length > 253 || !DOMAIN_PATTERN.test(value)) {
    throw new Error(`[SixbDeploy] ${path} must be a valid hostname such as app.example.com.`)
  }
}

function positiveInteger(value: unknown, path: string, maximum = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new Error(`[SixbDeploy] ${path} must be a positive integer.`)
  }
}

function string(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`[SixbDeploy] ${path} must be a non-empty string.`)
  }
}

function record(value: unknown, path: string): UnknownRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`[SixbDeploy] ${path} must be an object.`)
  }
  return value as UnknownRecord
}

function knownKeys(
  value: UnknownRecord,
  allowed: readonly string[],
  path: string,
  hints: Readonly<Record<string, string>> = {}
): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue
    const setting = path ? `${path}.${key}` : key
    const hint = hints[key] ?? `Available: ${allowed.join(", ")}.`
    throw new Error(`[SixbDeploy] Unknown deploy setting '${setting}'. ${hint}`)
  }
}
