import { afterEach, describe, expect, test } from "bun:test"
import { defineConnector, InMemoryStorage } from "@sixb/core"
import { createConnectorCredentialProtectorFromKey } from "../../../packages/core/src/connectors/credentials"
import { ConnectorService } from "../../../packages/core/src/connectors/service"
import {
  callbackUrl,
  encryptionKey,
  managementCommand,
  projectOwner,
  requireConnectionProcess,
  seedConnectorActors,
} from "../../../packages/core/tests/connector-connections.fixture"
import { canva } from "../src"
import { json, OPTIONS } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * Canva's side of one user's consent to the app. Every authorization starts a token lineage under
 * that consent; revoking a refresh token withdraws the consent, and with it every lineage.
 */
function canvaConsent() {
  const accessTokens = new Set<string>()
  const refreshTokens = new Set<string>()
  let issued = 0

  function issue() {
    issued += 1
    accessTokens.add(`access-${issued}`)
    refreshTokens.add(`refresh-${issued}`)

    return json({
      access_token: `access-${issued}`,
      refresh_token: `refresh-${issued}`,
      token_type: "bearer",
      expires_in: 14_400,
    })
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const form = init.body instanceof URLSearchParams ? init.body : new URLSearchParams()

    if (url.pathname === "/rest/v1/oauth/token") {
      if (form.get("grant_type") === "authorization_code") return issue()
      if (refreshTokens.delete(form.get("refresh_token") ?? "")) return issue()

      return json({ code: "invalid_grant", message: "Invalid refresh token" }, 400)
    }

    if (url.pathname === "/rest/v1/oauth/revoke") {
      const token = form.get("token") ?? ""

      if (refreshTokens.has(token)) {
        accessTokens.clear()
        refreshTokens.clear()
      } else if (!accessTokens.delete(token)) {
        return json({ code: "bad_request_params", message: "Unknown token" }, 400)
      }

      return json({})
    }

    if (url.pathname === "/rest/v1/users/me") {
      const bearer = new Headers(init.headers).get("authorization")?.replace("Bearer ", "")
      if (!accessTokens.has(bearer ?? "")) return json({ code: "invalid_access_token" }, 401)

      return json({ team_user: { user_id: "user-1", team_id: "team-1" } })
    }

    throw new Error(`Unexpected request: ${url.href}`)
  }) as typeof fetch

  return {
    accepts: (token: string) => accessTokens.has(token) || refreshTokens.has(token),
    given: () => refreshTokens.size > 0,
  }
}

async function project() {
  const definition = defineConnector("canva", canva(OPTIONS))
  const storage = new InMemoryStorage()
  await seedConnectorActors(storage, "project", new Date())

  const service = new ConnectorService("project", [definition], {
    branch: null,
    storage,
    credentialProtector: createConnectorCredentialProtectorFromKey(encryptionKey),
  })
  const process = requireConnectionProcess(service)

  async function connect() {
    const started = await process.startAuthorization(managementCommand(), definition.id, {
      owner: projectOwner,
      slot: "designs",
      redirectUri: callbackUrl,
    })

    const { authorizationId } = await process.completeAuthorization(
      managementCommand(),
      definition.id,
      {
        state: new URL(started.authorizationUrl).searchParams.get("state") ?? "",
        code: "authorization-code",
        redirectUri: callbackUrl,
      }
    )

    return process.selectAccount(managementCommand(), definition.id, {
      authorizationId,
      accountId: "user-1:team-1",
      owner: projectOwner,
      slot: "designs",
    })
  }

  const storedToken = () =>
    service.createConnectionTokenSource(definition, { owner: projectOwner, slot: "designs" }).get()

  const disconnect = (connectionId: string) =>
    process.disconnect(managementCommand(), definition.id, connectionId)

  return { connect, storedToken, disconnect }
}

describe("a Canva connection through Sixb's authorization lifecycle", () => {
  test("connecting an account again leaves the new connection working", async () => {
    // Regression proof: make `revoke` in oauth.ts always send the refresh token. Sixb revokes the
    // replaced authorization, Canva withdraws the consent, and the tokens just stored are dead.
    const consent = canvaConsent()
    const { connect, storedToken } = await project()

    await connect()
    await connect()

    expect((await storedToken()).accessToken).toBe("access-2")
    expect(consent.accepts("access-2")).toBe(true)
    expect(consent.accepts("refresh-2")).toBe(true)
    expect(consent.accepts("access-1")).toBe(false)
  })

  test("disconnecting the user's last connection withdraws their consent", async () => {
    const consent = canvaConsent()
    const { connect, disconnect } = await project()

    const connection = await connect()
    await disconnect(connection.id)

    expect(consent.given()).toBe(false)
  })
})
