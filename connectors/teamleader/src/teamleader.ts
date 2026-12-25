import { requireInProduction } from "@sixb/core"
import { createTeamleaderClient } from "./client"
import type { TeamleaderConnector, TeamleaderConnectorOptions } from "./types"

export function teamleader(options: TeamleaderConnectorOptions): TeamleaderConnector {
  requireInProduction("SixbTeamleader", { accessToken: options.accessToken })

  return {
    type: "teamleader",
    webhooks: options.webhooks,
    connect() {
      return createTeamleaderClient(options)
    },
  }
}
