// The accounting system the billing project sends its invoices to: OAuth with rotating refresh
// tokens, as most providers do, and an API that records every call it accepts. The test runs it
// and reads what reached it.

export interface LedgerCall {
  readonly path: string
  readonly invoice: string
  readonly token: string
}

export function startLedger() {
  let issued = 0
  let refreshToken = ""
  const accessTokens = new Map<string, number>()
  const calls: LedgerCall[] = []
  const refreshes: string[] = []
  const emails: string[] = []
  let down = false

  /** A token pair; the first is issued already expired, so the first call refreshes it. */
  function issue(expiresIn: number) {
    issued += 1
    const accessToken = `at-${issued}`
    refreshToken = `rt-${issued}`
    accessTokens.set(accessToken, Date.now() + expiresIn * 1000)

    return Response.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: expiresIn,
    })
  }

  async function oauthToken(request: Request) {
    const form = new URLSearchParams(await request.text())
    if (form.get("grant_type") === "authorization_code") return issue(-60)

    // A refresh token works once: whoever refreshes with a spent one is refused.
    const presented = form.get("refresh_token") ?? ""
    refreshes.push(presented)
    if (presented !== refreshToken) {
      return Response.json({ error: "invalid_grant" }, { status: 400 })
    }
    return issue(3600)
  }

  async function api(request: Request, path: string) {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
    const expiresAt = accessTokens.get(token)
    if (expiresAt === undefined || expiresAt <= Date.now()) {
      return Response.json({ error: "invalid_token" }, { status: 401 })
    }
    if (down) return new Response("Service unavailable", { status: 503 })

    const { invoice } = (await request.json()) as { invoice: string }
    calls.push({ path, invoice, token })
    return Response.json({ id: `LED-${String(calls.length).padStart(5, "0")}` })
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/oauth/token") return oauthToken(request)
      if (pathname === "/invoices" || pathname === "/voids") return api(request, pathname)
      if (pathname === "/emails") {
        emails.push(((await request.json()) as { invoice: string }).invoice)
        return new Response(null, { status: 204 })
      }
      return new Response("Not found", { status: 404 })
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    refreshes,
    emails,
    setDown(value: boolean) {
      down = value
    },
    stop: () => server.stop(true),
  }
}
