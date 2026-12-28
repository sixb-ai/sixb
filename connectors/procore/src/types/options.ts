import type { ProcoreEventHandler } from "./webhooks"

/**
 * Where the connector signs in and sends requests. An On-Demand Sandbox runs on `production`.
 *
 * | Environment       | Sign-in                             | API                       |
 * | ----------------- | ----------------------------------- | ------------------------- |
 * | `production`      | `login.procore.com`                 | `api.procore.com`         |
 * | `sandbox`         | `login-sandbox.procore.com`         | `sandbox.procore.com`     |
 * | `monthly-sandbox` | `login-sandbox-monthly.procore.com` | `api-monthly.procore.com` |
 * | `federal`         | `login.procoregov.com`              | `api.procoregov.com`      |
 */
export type ProcoreEnvironment = "production" | "sandbox" | "monthly-sandbox" | "federal"

/** The app's credentials, from its Credentials tab in the Procore Developer Portal. */
export interface ProcoreAppCredentials {
  clientId: string
  /** Never exposed to connected clients. */
  clientSecret: string
}

interface ProcoreConnectorBaseOptions {
  /** Defaults to `production`. Each environment has its own app credentials. */
  environment?: ProcoreEnvironment
  /** Timeout of one request. Defaults to 30 seconds. */
  timeoutMs?: number
  /**
   * Retries after a network error, a 429 or a 5xx. Defaults to 2. A write is retried only after a
   * 429, which Procore answers before doing anything.
   */
  maxRetries?: number
}

/**
 * The connector acts as the app's service account (a Developer Managed Service Account), with the
 * client credentials grant: no one signs in, and it reaches the companies and projects where a
 * company administrator installed the app.
 */
export interface ProcoreConnectorOptions extends ProcoreConnectorBaseOptions {
  auth: ProcoreAppCredentials
  /**
   * Handles webhook deliveries. Providing it registers the connector's `events` route,
   * `/api/webhooks/<connector id>/events`; omit it and the connector exposes no inbound route.
   */
  onEvent?: ProcoreEventHandler
  /**
   * A secret of your choosing. Procore signs nothing: it sends back the `Authorization` header the
   * hook was created with, and the route accepts only `Bearer <webhookSecret>`.
   */
  webhookSecret?: string
  /**
   * Registers the route without `webhookSecret`. It then accepts requests from anyone who can
   * reach it, so the connector refuses to build it unless this says otherwise.
   */
  webhookAllowUnverified?: boolean
}

/**
 * Each connection acts as the Procore user who connected it, with the authorization code grant.
 * Sixb stores and refreshes their tokens.
 */
export interface ProcoreOAuthConnectorOptions extends ProcoreConnectorBaseOptions {
  auth: { oauth: ProcoreAppCredentials }
}
