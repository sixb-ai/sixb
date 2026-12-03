import { lookup } from "node:dns/promises"
import { isIP } from "node:net"
import type { SandboxNetworkPolicy, SandboxNetworkTarget } from "@sixb/core"
import { type BranchEndpoint, parseBranchEndpoint } from "@sixb/core/internal/branches"

/** Where a branch installs its packages from: the registries Bun and npm use by default. */
export const PACKAGE_REGISTRIES: readonly SandboxNetworkTarget[] = [
  { name: "npm registry", origin: "https://registry.npmjs.org" },
  { name: "yarn registry", origin: "https://registry.yarnpkg.com" },
]

/**
 * Where DuckDB downloads its extensions, over HTTPS and with no redirect: a branch of a DuckLake
 * project installs `ducklake` and its catalog's extensions on first use.
 */
export const DUCKDB_EXTENSIONS: SandboxNetworkTarget = {
  name: "DuckDB extensions",
  origin: "https://extensions.duckdb.org",
}

/** Resolves a host name to its addresses, as the sandbox's network names a TCP service. */
export type ResolveHost = (hostname: string) => Promise<readonly string[]>

/**
 * What a branch's sandbox may reach, and nothing more. A branch runs with production's keys: this
 * keeps it from making live side effects, such as a payment or an email, outside the project's own
 * services. It reaches production's storage, lake, files, broker and queues, where their providers
 * declare they connect (`endpoints`); the git host, to pull; the package registries; DuckDB's
 * extensions, when the project's lake is DuckLake; the providers of the project's models, for its
 * agents, workflows and embeddings; and whatever the deployment adds (`SIXB_BRANCH_ALLOW`). Every
 * other address is refused by the provider, private ranges, link-local and the cloud's metadata
 * endpoint included.
 *
 * A service reached over TCP, such as PostgreSQL or Redis, is named by its addresses, resolved now,
 * as `https://<address>:<port>`: sandbox providers read a target's host only, and Vercel's firewall
 * matches a name by the TLS handshake, which such a service starts after the connection opens, but
 * an address by its subnet. Addresses move, as a managed database's do on failover: the worker
 * builds the policy again each time it starts the branch's runtime.
 *
 * A provider's host that does not resolve fails the branch, naming it: the branch cannot run
 * without it. A host `SIXB_BRANCH_ALLOW` names that does not resolve is left out, with a warning,
 * so one stale entry does not take every branch down.
 */
export async function branchNetwork(input: {
  readonly gitUrl: string
  /** Where production's providers connect, as they declare (`providerEndpointsOf`). */
  readonly endpoints: readonly BranchEndpoint[]
  /** Where the project's models are called, as their providers said (`modelOriginsOf`). */
  readonly models?: readonly string[]
  /** The project's lake is DuckLake, which the branch opens with DuckDB's extensions. */
  readonly duckLake?: boolean
  /** What the deployment adds (`SIXB_BRANCH_ALLOW`). */
  readonly allow?: readonly BranchEndpoint[]
  readonly resolve?: ResolveHost
}): Promise<SandboxNetworkPolicy> {
  const resolve = input.resolve ?? lookupHost
  const allow: SandboxNetworkTarget[] = []

  const git = httpsOrigin(input.gitUrl)
  if (git) allow.push({ name: "git host", origin: git })
  allow.push(...PACKAGE_REGISTRIES)
  if (input.duckLake) allow.push(DUCKDB_EXTENSIONS)

  for (const endpoint of input.endpoints) {
    const targets = await endpointTargets(endpoint, resolve).catch((error: unknown) => {
      throw new Error(
        `[SixbBranchWorker] The branch cannot reach production's ${endpoint.name}: ${endpoint.url} does not resolve.`,
        { cause: error }
      )
    })
    allow.push(...targets)
  }

  for (const origin of input.models ?? []) allow.push({ name: "model provider", origin })

  for (const endpoint of input.allow ?? []) {
    const targets = await endpointTargets(endpoint, resolve).catch((error: unknown) => {
      console.warn(
        `[SixbBranchWorker] SIXB_BRANCH_ALLOW names ${endpoint.url}, which does not resolve: branches cannot reach it until it does.`,
        error
      )
      return []
    })
    allow.push(...targets)
  }

  return { mode: "restricted", allow: dedupe(allow) }
}

/** An HTTPS endpoint by its origin; a TCP one by each of its host's addresses, on its port. */
async function endpointTargets(
  endpoint: BranchEndpoint,
  resolve: ResolveHost
): Promise<SandboxNetworkTarget[]> {
  const address = parseBranchEndpoint(endpoint.url)
  if (!address) {
    throw new Error(
      `[SixbBranchWorker] ${endpoint.name}'s endpoint is neither an https:// URL nor host:port, so a branch's sandbox cannot be let through to it.`
    )
  }
  if (address.protocol === "https") return [{ name: endpoint.name, origin: address.url }]

  const found = isIP(address.hostname) ? [address.hostname] : await resolve(address.hostname)
  if (found.length === 0) throw new Error(`${address.hostname} has no address.`)

  return found.map((ip) => ({
    name: endpoint.name,
    origin: `https://${isIP(ip) === 6 ? `[${ip}]` : ip}:${address.port}`,
  }))
}

/** The git host's origin, for a repository git reaches over HTTPS; none for a path on disk. */
function httpsOrigin(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === "https:" ? parsed.origin : null
  } catch {
    return null
  }
}

async function lookupHost(hostname: string): Promise<readonly string[]> {
  const found = await lookup(hostname, { all: true })
  return found.map((entry) => entry.address)
}

function dedupe(targets: readonly SandboxNetworkTarget[]): SandboxNetworkTarget[] {
  const seen = new Set<string>()
  return targets.filter((target) => {
    if (seen.has(target.origin)) return false
    seen.add(target.origin)
    return true
  })
}
