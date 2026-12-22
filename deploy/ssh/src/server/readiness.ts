import type { ProcessManifest, ProcessServiceManifest } from "./manifest"

/** What a web server's `/ready` says of its release and the database. */
export type Readiness =
  | { readonly status: "ready" }
  /** The database was migrated past what the release knows: waiting changes nothing. */
  | { readonly status: "outdated" }
  /** Not ready yet, with the reason it gives, or null when it gives none. */
  | { readonly status: "unready"; readonly reason: string | null }

/** What `/ready` says in every version of a database the release does not know. */
const NEWER_DATABASE = "newer than this Sixb version"

export async function askReadiness(url: string): Promise<Readiness> {
  const response = await fetch(url, { signal: AbortSignal.timeout(2_000) }).catch(() => null)
  if (response?.ok) return { status: "ready" }

  const body: unknown = await response?.json().catch(() => null)
  const reason = (body as { readonly reason?: unknown } | null | undefined)?.reason
  if (typeof reason !== "string") return { status: "unready", reason: null }
  return reason.includes(NEWER_DATABASE) ? { status: "outdated" } : { status: "unready", reason }
}

/** Why the rest of a release stays stopped beside its web server. */
export function unreadyReason(readiness: Readiness | null): string {
  switch (readiness?.status) {
    case "ready":
      return "its web server was not ready when it started"
    case "outdated":
      return "the database is newer than it knows"
    case "unready":
      return readiness.reason === null
        ? "its web server did not answer"
        : `its web server says: ${readiness.reason.replace(/\.$/, "")}`
    case undefined:
      return "its web server was not asked whether it fits the database"
  }
}

/** Asks once a second until the release is ready, or can never be, and resolves with the last answer. */
export async function waitUntilReady(
  url: string,
  attempts: number,
  host: {
    readiness(url: string): Promise<Readiness>
    sleep(ms: number): Promise<void>
  }
): Promise<Readiness> {
  let readiness: Readiness = { status: "unready", reason: null }
  for (let attempt = 0; attempt < attempts; attempt++) {
    readiness = await host.readiness(url)
    if (readiness.status !== "unready") return readiness
    await host.sleep(1_000)
  }
  return readiness
}

/** Where a release says whether it fits the database: `web`, and `api` before it. */
export function readyUrl({ services }: Pick<ProcessManifest, "services">): string | null {
  const web = services.find(({ name }) => name === "web" || name === "api")
  const port = web && optionOf(web, "--port")
  return port ? `http://${optionOf(web, "--host") ?? "127.0.0.1"}:${port}/ready` : null
}

export function optionOf(service: ProcessServiceManifest, option: string): string | undefined {
  const at = service.args.indexOf(option)
  return at >= 0 ? service.args[at + 1] : undefined
}
