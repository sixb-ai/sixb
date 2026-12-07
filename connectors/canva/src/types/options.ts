/**
 * Scopes a public or private Canva app can request. A write scope does not include its read scope:
 * request both when a project reads and writes.
 */
export type CanvaScope =
  | "asset:read"
  | "asset:write"
  | "brandtemplate:content:read"
  | "brandtemplate:content:write"
  | "brandtemplate:meta:read"
  | "collaboration:event"
  | "comment:read"
  | "comment:write"
  | "design:content:read"
  | "design:content:write"
  | "design:meta:read"
  | "design:meta:write"
  | "email"
  | "folder:permission:write"
  | "folder:read"
  | "folder:write"
  | "openid"
  | "profile"
  | "profile:read"

export interface CanvaConnectorOptions {
  /** Client ID of the Canva app, from its Configuration page in the Developer Portal. */
  clientId: string
  /** Client secret of the Canva app. Never exposed to connected clients. */
  clientSecret: string
  /** Scopes requested from the user. Each must also be enabled in the app's settings. */
  scopes: readonly CanvaScope[]
  /** Timeout of one API request. Defaults to 30 seconds. File downloads have no timeout. */
  timeoutMs?: number
  /** Retries of a read after a network error, a 429 or a 5xx. Defaults to 2. Writes never retry. */
  maxRetries?: number
}
