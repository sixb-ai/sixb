import { rest } from "@sixb/connector-rest"
import { type ConnectorAdapter, requireInProduction, resolveWebhookVerification } from "@sixb/core"
import { createPipedriveClient } from "./client"
import { createPipedriveHttp } from "./http"
import type { PipedriveClient, PipedriveConnectorOptions, PipedriveTokenResolver } from "./types"
import { createPipedriveEventsWebhook, PIPEDRIVE_CONNECTOR_WEBHOOK } from "./webhooks"

const DEFAULT_V2_BASE_URL = "https://api.pipedrive.com/api/v2/"
const DEFAULT_V1_BASE_URL = "https://api.pipedrive.com/v1/"

export type PipedriveConnector = ConnectorAdapter<"pipedrive", PipedriveClient>

export function pipedrive(options: PipedriveConnectorOptions): PipedriveConnector {
  assertTokenResolver(options.apiToken)
  requireInProduction("SixbPipedrive", { apiToken: options.apiToken })

  const commonRestOptions = {
    headers: async () => ({
      "x-api-token": await resolveToken(options.apiToken),
      Accept: "application/json",
    }),
    timeoutMs: options.timeoutMs,
    minDelayMs: options.minDelayMs,
    retry: options.retry ?? { maxRetries: 2 },
  }

  const v1 = rest({
    ...commonRestOptions,
    baseUrl: normalizeBaseUrl(options.v1BaseUrl ?? DEFAULT_V1_BASE_URL),
  })
  const v2 = rest({
    ...commonRestOptions,
    baseUrl: normalizeBaseUrl(options.v2BaseUrl ?? DEFAULT_V2_BASE_URL),
  })

  return {
    type: "pipedrive",
    webhooks: options.onEvent
      ? [
          createPipedriveEventsWebhook(
            {
              ...resolveWebhookVerification(PIPEDRIVE_CONNECTOR_WEBHOOK, {
                credential: options.webhookAuth,
                allowUnverified: options.webhookAllowUnverified,
              }),
              onEvent: options.onEvent,
            },
            PIPEDRIVE_CONNECTOR_WEBHOOK
          ),
        ]
      : undefined,
    async connect(context) {
      // Checked before any request: the transport would retry one whose headers cannot be built.
      if (typeof options.apiToken !== "function") await resolveToken(options.apiToken)

      const [v1Client, v2Client] = await Promise.all([v1.connect(context), v2.connect(context)])
      return createPipedriveClient(createPipedriveHttp({ v1: v1Client, v2: v2Client }))
    },
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
}

function assertTokenResolver(token: PipedriveTokenResolver): void {
  // Left out or blank, the first call reports it: a project loads without the token.
  if (token !== undefined && typeof token !== "string" && typeof token !== "function") {
    throw new Error("[SixbPipedrive] apiToken must be a string or a function.")
  }
}

async function resolveToken(token: PipedriveTokenResolver): Promise<string> {
  const value = typeof token === "function" ? await token() : token
  if (!value?.trim()) {
    throw new Error("[SixbPipedrive] apiToken must not be empty.")
  }

  return value
}
