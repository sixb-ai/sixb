import { WORKER_CLASSES, WORKER_KINDS } from "../workers/multiplexed-worker"
import type {
  DeployHttpServiceName,
  DeployServiceName,
  DeploySingletonServiceName,
  DeployWorkerClass,
  DeployWorkerKind,
} from "./types"

// Records rather than arrays so that each list is total over its union: a service or worker kind
// added to the types does not compile until it is listed here, and validation accepts it.

const SERVICES = {
  web: "http",
  orchestrator: "singleton",
  workers: "workers",
  branches: "opt-in",
} as const satisfies Record<DeployServiceName, "http" | "singleton" | "workers" | "opt-in">

/** Every service, in the order a deployment lists them. */
export const DEPLOY_SERVICES = Object.keys(SERVICES) as DeployServiceName[]

export const DEPLOY_WORKER_CLASSES: readonly DeployWorkerClass[] = ["all", ...WORKER_CLASSES]

export const DEPLOY_WORKER_KINDS: readonly DeployWorkerKind[] = [...WORKER_KINDS]

export function isDeployHttpService(service: DeployServiceName): service is DeployHttpServiceName {
  return SERVICES[service] === "http"
}

export function isDeploySingletonService(
  service: DeployServiceName
): service is DeploySingletonServiceName {
  return SERVICES[service] === "singleton"
}

export function isDeployOptInService(service: DeployServiceName): boolean {
  return SERVICES[service] === "opt-in"
}
