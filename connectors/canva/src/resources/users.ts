import type { CanvaHttp } from "../http"
import type { CanvaCapability, CanvaClient, CanvaTeamUserSummary } from "../types"
import { envelope, invalidResponse } from "../validation"

export function createUsersResource(http: CanvaHttp): CanvaClient["users"] {
  return {
    async me(options) {
      const user = envelope<CanvaTeamUserSummary>(
        await http.json("GET", "users/me", options),
        "team_user"
      )

      if (typeof user.user_id !== "string" || typeof user.team_id !== "string")
        throw invalidResponse("the user has no user_id or team_id")

      return user
    },

    async profile(options) {
      return envelope(await http.json("GET", "users/me/profile", options), "profile")
    },

    async capabilities(options) {
      const { capabilities } = await http.json("GET", "users/me/capabilities", options)

      return Array.isArray(capabilities) ? (capabilities as CanvaCapability[]) : []
    },
  }
}
