import type { DeployHttpServiceName, DeployServiceName } from "./types"

// A record rather than an array so that the list is total over its union: a service added to the
// types does not compile until it is listed here, and validation accepts it.

const SERVICES = {
  api: "http",
  app: "http",
  orchestrator: "singleton",
} as const satisfies Record<DeployServiceName, "http" | "singleton">

/** Every service, in the order a deployment lists them. */
export const DEPLOY_SERVICES = Object.keys(SERVICES) as DeployServiceName[]

export function isDeployHttpService(service: DeployServiceName): service is DeployHttpServiceName {
  return SERVICES[service] === "http"
}
