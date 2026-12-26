import { expect, test } from "bun:test"
import { productionBranches } from "../src/lib/branch-api"
import { errorRemediation } from "../src/lib/errors"

const TOKEN = "sixb_pat_ada"

/** Production's API: its routes take the token, and its session route knows sign-ins alone. */
async function withProduction(run: (apiUrl: string) => Promise<void>): Promise<void> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/api/auth/session") {
        return Response.json({ authenticated: false, authEnabled: true })
      }
      return request.headers.get("authorization") === `Bearer ${TOKEN}`
        ? Response.json({ branches: [], unavailable: null })
        : Response.json({ error: "Unauthorized" }, { status: 401 })
    },
  })
  try {
    await run(server.url.origin)
  } finally {
    await server.stop(true)
  }
}

// Guard check: ask `connect` who is signed in from `productionBranches`: a personal access token,
// which the routes take, is told to sign in.
test("production's branches answer a personal access token", async () => {
  await withProduction(async (apiUrl) => {
    const api = await productionBranches({ apiUrl, token: TOKEN })

    expect((await api.list()).branches).toEqual([])
  })
})

test("production's branches ask for a sign-in without one, and for another once it is refused", async () => {
  await withProduction(async (apiUrl) => {
    const none = await productionBranches({ apiUrl }).catch((error) => error)
    expect(String(none)).toContain(`sign in to ${apiUrl} first`)
    expect(errorRemediation(none)).toContain(`sixb login ${apiUrl}`)

    const old = await productionBranches({ apiUrl, token: "sixb_pat_revoked" })
    expect(String(await old.list().catch((error) => error))).toContain(
      "no longer knows your sign-in"
    )
  })
})
