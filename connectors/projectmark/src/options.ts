import { requireInProduction } from "@sixb/core"
import type { ProjectMarkConnectorOptions } from "./types"
import { integer, nonEmpty } from "./validation"

const DEFAULT_BASE_URL = "https://app.projectmark.com/api/v2/"

export interface ResolvedProjectMarkOptions {
  /** Read for every request, so a rotated token is picked up without a restart. */
  token(): Promise<string>
  baseUrl: string
  timeoutMs: number
  maxRetries: number
  minDelayMs: number
}

export function resolveProjectMarkOptions(
  options: ProjectMarkConnectorOptions
): ResolvedProjectMarkOptions {
  const { token } = options

  // Left out or blank, the first call reports it: a project loads without the token.
  if (token !== undefined && typeof token !== "string" && typeof token !== "function")
    usableToken(token)
  requireInProduction("SixbProjectMark", { token })

  return {
    async token() {
      return usableToken(typeof token === "function" ? await token() : token)
    },

    baseUrl: baseUrl(options.baseUrl ?? DEFAULT_BASE_URL),
    timeoutMs: integer(options.timeoutMs ?? 30_000, 1, "timeoutMs"),
    maxRetries: integer(options.maxRetries ?? 2, 0, "maxRetries"),
    minDelayMs: integer(options.minDelayMs ?? 0, 0, "minDelayMs"),
  }
}

/** A token copied with a space or a line break around it is another token to ProjectMark. */
function usableToken(value: unknown): string {
  return nonEmpty(value, "token").trim()
}

/** Routes are relative to the base URL, which therefore has to end with a slash. */
function baseUrl(value: string): string {
  const trimmed = nonEmpty(value, "baseUrl").trim()

  if (!URL.canParse(trimmed)) throw new Error("[SixbProjectMark] baseUrl must be a valid URL.")

  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`
}
