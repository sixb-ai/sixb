import { requireInProduction } from "@sixb/core"
import type { CanvaConnectorOptions } from "./types"
import { integer } from "./validation"

export type ResolvedCanvaOptions = Required<CanvaConnectorOptions>

export function resolveCanvaOptions(options: CanvaConnectorOptions): ResolvedCanvaOptions {
  if (!Array.isArray(options.scopes) || options.scopes.length === 0)
    throw new Error("[SixbCanva] scopes must name at least one Canva scope.")

  for (const scope of options.scopes) {
    if (typeof scope !== "string" || !scope || /\s/.test(scope))
      throw new Error("[SixbCanva] Each scope must be a single value without whitespace.")
  }

  if (new Set(options.scopes).size !== options.scopes.length)
    throw new Error("[SixbCanva] scopes must not contain duplicates.")

  const { clientId, clientSecret } = options
  requireInProduction("SixbCanva", { clientId, clientSecret })

  return {
    clientId: clientCredential(clientId, "clientId"),
    clientSecret: clientCredential(clientSecret, "clientSecret"),
    scopes: [...options.scopes],
    timeoutMs: integer(options.timeoutMs ?? 30_000, 1, "timeoutMs"),
    maxRetries: integer(options.maxRetries ?? 2, 0, "maxRetries"),
  }
}

/** Left out or blank, signing in and refreshing report it: a project loads without it. */
function clientCredential(value: string, label: string): string {
  if (value !== undefined && typeof value !== "string")
    throw new Error(`[SixbCanva] ${label} must be a string.`)

  return value
}
