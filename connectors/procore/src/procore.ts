import {
  type ConnectorContext,
  type ConnectorTokenSource,
  requireInProduction,
  resolveWebhookVerification,
  type WebhookDefinition,
} from "@sixb/core"
import { createProcoreOAuth } from "./auth/oauth"
import { serviceAccountTokens } from "./auth/service-account"
import { createProcoreClient } from "./client"
import { createProcoreHttp } from "./http"
import { type ResolvedProcoreOptions, resolveProcoreOptions } from "./options"
import type {
  ProcoreClient,
  ProcoreConnector,
  ProcoreConnectorOptions,
  ProcoreOAuthConnector,
  ProcoreOAuthConnectorOptions,
} from "./types"
import { isRecord } from "./validation"
import { createProcoreEventsWebhook, PROCORE_WEBHOOK } from "./webhooks"

/**
 * Procore as each user who connects their own account, with the authorization code grant.
 *
 * ```ts
 * export const construction = defineConnector("procore", procore({
 *   auth: {
 *     oauth: {
 *       clientId: process.env.PROCORE_CLIENT_ID!,
 *       clientSecret: process.env.PROCORE_CLIENT_SECRET!,
 *     },
 *   },
 * }))
 * ```
 */
export function procore(options: ProcoreOAuthConnectorOptions): ProcoreOAuthConnector
/**
 * Procore as the app's service account, with the client credentials grant.
 *
 * ```ts
 * export const construction = defineConnector("procore", procore({
 *   auth: {
 *     clientId: process.env.PROCORE_CLIENT_ID!,
 *     clientSecret: process.env.PROCORE_CLIENT_SECRET!,
 *   },
 * }))
 * ```
 */
export function procore(options: ProcoreConnectorOptions): ProcoreConnector
export function procore(
  options: ProcoreConnectorOptions | ProcoreOAuthConnectorOptions
): ProcoreConnector | ProcoreOAuthConnector {
  if (!isRecord(options?.auth))
    throw new Error("[SixbProcore] auth must hold the app's clientId and clientSecret, or oauth.")

  return "oauth" in options.auth
    ? oauthConnector({ ...options, credentials: options.auth.oauth })
    : serviceAccountConnector({ ...options, credentials: options.auth })
}

type Input = Omit<ProcoreConnectorOptions, "auth"> & Parameters<typeof resolveProcoreOptions>[0]

function serviceAccountConnector(input: Input): ProcoreConnector {
  const options = resolveProcoreOptions(input)

  return {
    type: "procore",

    webhooks: eventsWebhook(input),

    async connect(context) {
      context.signal.throwIfAborted()

      const tokens = await serviceAccountTokens(context, options)

      const http = await createProcoreHttp(context, tokens, options, { rateLimitPerCompany: true })

      return createProcoreClient(http)
    },
  }
}

/** The `events` route, when the project handles events. */
function eventsWebhook(input: Input): ProcoreConnector["webhooks"] {
  const { onEvent, webhookSecret, webhookAllowUnverified } = input

  if (webhookSecret !== undefined && typeof webhookSecret !== "string")
    throw new Error("[SixbProcore] webhookSecret must be a string.")
  requireInProduction("SixbProcore", {}, { webhookSecret })

  if (onEvent === undefined) return undefined
  if (typeof onEvent !== "function") throw new Error("[SixbProcore] onEvent must be a function.")

  // The secret usually comes from the environment, so the decision is made here rather than by
  // the type: a secret, an explicit opt-in, or no route.
  const verification = resolveWebhookVerification(PROCORE_WEBHOOK, {
    credential: webhookSecret,
    allowUnverified: webhookAllowUnverified,
  })

  return [
    createProcoreEventsWebhook({ onEvent, ...verification }) as WebhookDefinition<
      unknown,
      ProcoreClient
    >,
  ]
}

function oauthConnector(input: Input): ProcoreOAuthConnector {
  // An event names its company, not the connection that should read it.
  const { onEvent, webhookSecret, webhookAllowUnverified } = input
  if (onEvent !== undefined || webhookSecret !== undefined || webhookAllowUnverified !== undefined)
    throw new Error("[SixbProcore] Webhooks need the service account: drop auth.oauth to use them.")

  const options = resolveProcoreOptions(input)

  return {
    type: "procore",

    authentication: createProcoreOAuth(options),

    /** A grant acts for one user, whose login id names the account in Sixb. */
    async discoverAccounts(context, credentials) {
      const me = await currentUser(context, credentials.accessToken, options)

      return [
        {
          id: String(me.id),
          label: me.name || me.login || `Procore user ${me.id}`,
          ...(me.login ? { description: me.login } : {}),
        },
      ]
    },

    async connect(context) {
      context.signal.throwIfAborted()

      return createProcoreClient(await createProcoreHttp(context, context.tokenSource, options))
    },
  }
}

interface ProcoreMe {
  id: number
  login?: string
  name?: string
}

/**
 * Show User Info, with the token Procore just issued and before Sixb stores it: there is nothing
 * to refresh yet. It needs no company.
 */
async function currentUser(
  context: ConnectorContext,
  accessToken: string,
  options: ResolvedProcoreOptions
): Promise<ProcoreMe> {
  const tokens: ConnectorTokenSource = {
    async get() {
      return { accessToken, invalidate() {} }
    },
  }

  const http = await createProcoreHttp(context, tokens, options, { refreshRejectedTokens: false })
  const me = await http.object<ProcoreMe>("GET", "rest/v1.0/me")

  if (typeof me.id !== "number")
    throw new Error("[SixbProcore] Procore did not say which user the grant acts for.")

  return me
}
