import type { ConnectorAdapter } from "@sixb/core"
import { createSamsaraClient } from "./client"
import { createSamsaraHttp } from "./http"
import { resolveSamsaraOptions } from "./options"
import type { SamsaraClient, SamsaraConnectorOptions } from "./types"

export type SamsaraConnector = ConnectorAdapter<"samsara", SamsaraClient>

/**
 * The Samsara API, read only: vehicles, drivers, tags, addresses and their geofences, trips,
 * driver-vehicle assignments, vehicle readings and safety events.
 *
 * ```ts
 * export const fleet = defineConnector("samsara", samsara({
 *   token: process.env.SAMSARA_API_TOKEN!,
 * }))
 * ```
 */
export function samsara(input: SamsaraConnectorOptions): SamsaraConnector {
  const options = resolveSamsaraOptions(input)

  return {
    type: "samsara",

    async connect(context) {
      context.signal.throwIfAborted()

      return createSamsaraClient(await createSamsaraHttp(context, options))
    },
  }
}
