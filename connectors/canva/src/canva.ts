import type { ConnectorContext, ConnectorTokenSource } from "@sixb/core"
import { createCanvaClient } from "./client"
import { createCanvaHttp } from "./http"
import { accountId, createCanvaOAuth, grantUser } from "./oauth"
import { type ResolvedCanvaOptions, resolveCanvaOptions } from "./options"
import type { CanvaClient, CanvaConnector, CanvaConnectorOptions } from "./types"

/** The Canva REST API on behalf of a Canva user, with the authorization lifecycle owned by Sixb. */
export function canva(input: CanvaConnectorOptions): CanvaConnector {
  const options = resolveCanvaOptions(input)

  return {
    type: "canva",

    authentication: createCanvaOAuth(options, async (context, accessToken) => {
      const { users } = await issuedTokenClient(context, accessToken, options)

      return users.me()
    }),

    async discoverAccounts(context, credentials) {
      const user = grantUser(credentials)
      if (!user)
        throw new Error("[SixbCanva] The Canva grant does not name its user. Connect it again.")

      const scopes: readonly string[] = credentials.scopes ?? options.scopes
      const { users } = await issuedTokenClient(context, credentials.accessToken, options)

      // The name is behind a scope of its own, which a project may not request.
      const name = scopes.includes("profile:read") ? await displayName(users) : undefined

      return [
        {
          id: accountId(user),
          label: name || `Canva user ${user.user_id}`,
          description: `Team ${user.team_id}`,
        },
      ]
    },

    async connect(context) {
      context.signal.throwIfAborted()

      return createCanvaClient(await createCanvaHttp(context, context.tokenSource, options))
    },
  }
}

/** The name only labels the connection: failing to read it must not fail the connection. */
async function displayName(users: CanvaClient["users"]): Promise<string | undefined> {
  try {
    return (await users.profile()).display_name
  } catch {
    return undefined
  }
}

/** A client for the token Canva just issued, before Sixb stores it: there is nothing to refresh. */
async function issuedTokenClient(
  context: ConnectorContext,
  accessToken: string,
  options: ResolvedCanvaOptions
): Promise<CanvaClient> {
  const tokens: ConnectorTokenSource = {
    async get() {
      return { accessToken, invalidate() {} }
    },
  }

  return createCanvaClient(await createCanvaHttp(context, tokens, options, false))
}
