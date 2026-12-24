import type {
  DeployHttpServiceName,
  DeployServiceName,
  DeploySingletonServiceName,
  DeployWorkerType,
} from "./types"

// Records rather than arrays so that each list is total over its union: a service or worker type
// added to the types does not compile until it is listed here, and validation accepts it.

const SERVICES = {
  web: "http",
  orchestrator: "singleton",
  agents: "agents",
  workers: "workers",
} as const satisfies Record<DeployServiceName, "http" | "singleton" | "agents" | "workers">

const WORKER_TYPES = {
  sync: true,
  pipeline: true,
  projection: true,
  workflow: true,
  lake: true,
  render: true,
  branches: true,
} as const satisfies Record<DeployWorkerType, true>

/** Every service, in the order a deployment lists them. */
export const DEPLOY_SERVICES = Object.keys(SERVICES) as DeployServiceName[]

export const DEPLOY_WORKER_TYPES = Object.keys(WORKER_TYPES) as DeployWorkerType[]

/** What each service is to a target: how it starts beside the previous release, and stops. */
export function deployServiceKind(service: DeployServiceName): (typeof SERVICES)[typeof service] {
  return SERVICES[service]
}

export function isDeployHttpService(service: DeployServiceName): service is DeployHttpServiceName {
  return SERVICES[service] === "http"
}

export function isDeploySingletonService(
  service: DeployServiceName
): service is DeploySingletonServiceName {
  return SERVICES[service] === "singleton"
}
