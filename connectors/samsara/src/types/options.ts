export type SamsaraTokenResolver = string | (() => string | Promise<string>)

export interface SamsaraConnectorOptions {
  /**
   * An API token, created in Samsara under Settings > API Tokens. Each resource needs its read
   * scope on the token; the README lists them.
   */
  token: SamsaraTokenResolver
  /** Defaults to `https://api.samsara.com/`. Organizations hosted in the EU use `https://api.eu.samsara.com/`. */
  baseUrl?: string
  /** Timeout of one request. Defaults to 30 seconds. */
  timeoutMs?: number
  /** Retries after the first attempt. Defaults to 2. Every request is a read, retried after a network error, a 429 or a 5xx. */
  maxRetries?: number
  /**
   * Minimum time between two requests. Defaults to 200 ms, five a second: the limit Samsara sets
   * on most of the routes the connector reads, shared by the whole organization.
   */
  minDelayMs?: number
}
