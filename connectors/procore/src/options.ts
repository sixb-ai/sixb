import { requireInProduction } from "@sixb/core"
import type { ProcoreAppCredentials, ProcoreEnvironment } from "./types"
import { integer } from "./validation"

/** Where each environment signs in and answers API requests. */
const ENVIRONMENTS: Record<ProcoreEnvironment, ProcoreHosts> = {
  production: { login: "https://login.procore.com/", api: "https://api.procore.com/" },
  sandbox: { login: "https://login-sandbox.procore.com/", api: "https://sandbox.procore.com/" },
  "monthly-sandbox": {
    login: "https://login-sandbox-monthly.procore.com/",
    api: "https://api-monthly.procore.com/",
  },
  federal: { login: "https://login.procoregov.com/", api: "https://api.procoregov.com/" },
}

export interface ProcoreHosts {
  login: string
  api: string
}

export interface ResolvedProcoreOptions {
  credentials: ProcoreAppCredentials
  environment: ProcoreHosts
  timeoutMs: number
  maxRetries: number
}

interface ProcoreOptionsInput {
  credentials: ProcoreAppCredentials
  environment?: ProcoreEnvironment
  timeoutMs?: number
  maxRetries?: number
}

/**
 * Checks what is malformed. A blank credential passes outside production: a project loads without
 * it, and signing in reports it.
 */
export function resolveProcoreOptions(options: ProcoreOptionsInput): ResolvedProcoreOptions {
  const { clientId, clientSecret } = options.credentials ?? {}

  for (const [label, value] of Object.entries({ clientId, clientSecret })) {
    if (value !== undefined && typeof value !== "string")
      throw new Error(`[SixbProcore] ${label} must be a string.`)
  }

  requireInProduction("SixbProcore", { clientId, clientSecret })

  const environment = options.environment ?? "production"
  if (!Object.hasOwn(ENVIRONMENTS, environment))
    throw new Error(
      `[SixbProcore] environment must be one of ${Object.keys(ENVIRONMENTS).join(", ")}.`
    )

  return {
    credentials: { clientId, clientSecret },
    environment: ENVIRONMENTS[environment],
    timeoutMs: integer(options.timeoutMs ?? 30_000, 1, "timeoutMs"),
    maxRetries: integer(options.maxRetries ?? 2, 0, "maxRetries"),
  }
}
