import type { BranchEndpoint } from "../provider-endpoints"

export type { BranchEndpoint } from "../provider-endpoints"

/**
 * An endpoint's address. `url` is its canonical form: the origin of an HTTPS endpoint, `host:port`
 * for a TCP one, an IPv6 host in brackets.
 */
export type BranchEndpointAddress =
  | { readonly protocol: "https"; readonly url: string }
  | {
      readonly protocol: "tcp"
      readonly url: string
      /** The host, an IPv6 address without its brackets. */
      readonly hostname: string
      readonly port: number
    }

/**
 * An endpoint's address, or null when `url` is neither an `https://` URL nor `host:port`. A URL of
 * another scheme, such as `redis://` or `http://`, is refused: its host is reached over TCP, and
 * says so as `host:port`.
 */
export function parseBranchEndpoint(url: string): BranchEndpointAddress | null {
  if (url.includes("://")) {
    const parsed = URL.parse(url)
    if (parsed?.protocol !== "https:" || !parsed.hostname) return null

    return { protocol: "https", url: parsed.origin }
  }

  // `tcp:` is no special scheme: the URL keeps every port, and the host as written.
  const parsed = URL.parse(`tcp://${url}`)
  const port = Number(parsed?.port)
  if (
    !parsed?.hostname ||
    !(port > 0) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname ||
    parsed.search ||
    parsed.hash
  ) {
    return null
  }

  const host = parsed.hostname.toLowerCase()
  return {
    protocol: "tcp",
    url: `${host}:${port}`,
    hostname: host.replace(/^\[(.*)\]$/, "$1"),
    port,
  }
}

interface Connecting {
  readonly endpoints?: readonly BranchEndpoint[]
}

/** The providers of a project that connect somewhere, as its host holds them. */
export interface ConnectingProviders {
  readonly storage: Connecting
  readonly lakeStorage: Connecting
  readonly blobStorage: Connecting
  readonly broker: Connecting
  readonly queues: Connecting
}

/**
 * Where production's storage, lake, blob storage, broker and queues connect, as each declares, in
 * canonical form and each once. Throws, naming the provider, on an endpoint that is neither an
 * `https://` URL nor `host:port`: a branch that needs it could not be let through to it. The URL
 * is not repeated, as a connection string may hold a password.
 */
export function providerEndpointsOf(host: ConnectingProviders): readonly BranchEndpoint[] {
  const providers = [
    ["storage", host.storage],
    ["lake storage", host.lakeStorage],
    ["blob storage", host.blobStorage],
    ["broker", host.broker],
    ["queues", host.queues],
  ] as const

  const found: BranchEndpoint[] = []
  for (const [what, provider] of providers) {
    for (const endpoint of provider.endpoints ?? []) {
      const address = parseBranchEndpoint(endpoint.url)
      if (!address) {
        throw new Error(
          `[Sixb] The project's ${what} declares an endpoint, '${endpoint.name}', that is neither an https:// URL nor a TCP service as host:port, such as db.example.com:5432.`
        )
      }

      if (!found.some((known) => known.url === address.url)) {
        found.push({ name: endpoint.name, url: address.url })
      }
    }
  }
  return found
}
