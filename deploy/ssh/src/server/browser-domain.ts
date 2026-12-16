import type { DeployRelease } from "@sixb/core/deploy"
import type { ProcessManifest } from "./manifest"

/**
 * Before `web`, a release ran the app and the API as two services on two domains, the app on
 * `<name>-app.<domain>` by default, and gave every service both origins in these variables. The
 * app's domain is the one people open; the API's, when it ran without an app.
 */
const BROWSER_ORIGINS = [
  { service: "app", variable: "SIXB_APP_PUBLIC_ORIGIN" },
  { service: "api", variable: "SIXB_API_PUBLIC_ORIGIN" },
] as const

/**
 * Refuses a release that would stop serving the domain the live release's app, or its API alone,
 * answers on. `web` defaults to `<name>.<domain>`, so a config that never named a domain would
 * otherwise move to one without a DNS record, a certificate or OAuth redirect URIs, and take every
 * link with it. Once a `web` release is live, moving its domain is a deliberate change.
 */
export function assertKeepsBrowserDomain(live: ProcessManifest, release: DeployRelease): void {
  const kept = browserDomain(live)
  if (!kept) return

  const served = release.services.flatMap((service) =>
    service.http ? [service.http.domain.toLowerCase()] : []
  )
  if (served.includes(kept.domain)) return

  const domain = served[0]
  throw new Error(
    `[SshTarget] This deploy would stop serving ${kept.domain}, where the live release's ` +
      `${kept.service} answers${domain ? `, and serve ${domain} instead` : ""}: its links, ` +
      "sign-in redirects and webhooks point there. Set `services.web.domain` to " +
      `"${kept.domain}" in sixb.deploy.ts to keep it. To move to another domain, deploy once ` +
      "with this one, then change it."
  )
}

/** The domain browsers reach a release from before `web` on, or `null` for any other release. */
function browserDomain(
  manifest: ProcessManifest
): { readonly service: string; readonly domain: string } | null {
  for (const { service, variable } of BROWSER_ORIGINS) {
    const origin = manifest.services.find((running) => running.name === service)?.env[variable]
    if (!origin || !URL.canParse(origin)) continue

    return { service, domain: new URL(origin).hostname.toLowerCase() }
  }

  return null
}
