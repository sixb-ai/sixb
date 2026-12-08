export type ProjectMarkTokenResolver = string | (() => string | Promise<string>)

export interface ProjectMarkConnectorOptions {
  /**
   * An integration token, created in ProjectMark under Settings > Integrations > Integration
   * Tokens. It acts as the user who created it: the client reads and changes what that user can.
   */
  token: ProjectMarkTokenResolver
  /** Defaults to `https://app.projectmark.com/api/v2/`. */
  baseUrl?: string
  /** Timeout of one request. Defaults to 30 seconds. */
  timeoutMs?: number
  /**
   * Retries after the first attempt. Defaults to 2. A read retries after a network error, a 429 or
   * a 5xx; a write only after a 429, which ProjectMark refused without applying.
   */
  maxRetries?: number
  /**
   * Minimum time between two requests. Defaults to none. ProjectMark allows 500 requests an hour
   * for a whole company, so a project sharing that budget may want to pace itself.
   */
  minDelayMs?: number
}
