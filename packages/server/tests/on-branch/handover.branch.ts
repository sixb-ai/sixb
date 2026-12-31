import { afterEach, describe, expect, jest, test } from "bun:test"
import { can, defineRole, defineShare, project } from "@sixb/core"
import type { OidcAuthStrategy } from "@sixb/core/auth/strategy"
import { BRANCH_HANDOVER_CODE_TTL_MS, BRANCH_SESSION_MAX_MS } from "@sixb/core/internal/branches"
import { createTestSixb } from "@sixb/core/testing"
import {
  ada,
  branchApp,
  branchToken,
  cookiesOf,
  developers,
  exchange,
  linkPage,
  Order,
  prepare,
  projectId,
  sessionOf,
  tokenFor,
} from "../branch-shop"

// A branch's side of the handover, in a process on the branch as production starts one:
// `tests/on-branch.test.ts` runs this file. Production's side is in `tests/branch-handover.test.ts`.

afterEach(() => {
  jest.useRealTimers()
})

describe("a branch's handover", () => {
  // Guard check: return true from `fromProduction` (`routes/branch-handover.ts`).
  test("prepares a session only for production, which holds the branch's key", async () => {
    const { app, storage } = await branchApp()

    expect((await prepare(app, "x".repeat(43))).status).toBe(401)
    expect(await storage.auth.users.getById({ projectId, id: ada.id })).toBeNull()

    const prepared = await prepare(app)
    expect(prepared.status).toBe(200)
    expect(await prepared.json()).toMatchObject({ code: expect.any(String) })
    // Ada joined production after the copy: the branch makes her a member, in her groups.
    expect(await storage.auth.users.getById({ projectId, id: ada.id })).toMatchObject({
      email: ada.email,
    })
    const groups = await storage.auth.groupMemberships.listForUser({ projectId, userId: ada.id })
    expect(groups.map((membership) => membership.groupId)).toEqual(["developers"])
  })

  // Production let Ada in as an active member of "developers" alone: the copy, older, may hold her
  // suspended and in another group. Guard check: drop the `updateStatus` call, or the `remove`
  // loop, from `ensureMember` (`branches/handover.ts`).
  test("lets the person in as production has them now, whatever the copy says", async () => {
    const { app, storage } = await branchApp()
    await storage.auth.users.create({ projectId, id: ada.id, email: ada.email })
    await storage.auth.users.updateStatus({ projectId, id: ada.id, status: "suspended" })
    await storage.auth.groupMemberships.upsert({
      projectId,
      userId: ada.id,
      groupId: "admins",
      source: "manual",
    })

    const { code } = (await (await prepare(app)).json()) as { code: string }
    expect(await sessionOf(app, cookiesOf(await exchange(app, code)))).toMatchObject({
      authenticated: true,
      user: { id: ada.id },
    })
    expect((await storage.auth.users.getById({ projectId, id: ada.id }))?.status).toBe("active")
    const groups = await storage.auth.groupMemberships.listForUser({ projectId, userId: ada.id })
    expect(groups.map((membership) => membership.groupId)).toEqual(["developers"])
  })

  // Code that adds a member runs on the branch as in production, and each gives her an id of its
  // own. Guard check: look her up by production's id alone in `findMember` (`branches/handover.ts`),
  // or by email only until she joined; creating her then fails on her email, at once or the next
  // time she opens the branch.
  test("lets in someone the branch's own code added, as the member it added", async () => {
    const { app, storage } = await branchApp()
    await storage.auth.users.addPending({ projectId, id: "usr_branch", email: ada.email })

    for (const _visit of ["first", "second"]) {
      const { code } = (await (await prepare(app)).json()) as { code: string }
      expect(await sessionOf(app, cookiesOf(await exchange(app, code)))).toMatchObject({
        authenticated: true,
        user: { id: "usr_branch", groupIds: ["developers"] },
      })
    }
  })

  // Production checks the grant only at the handover: losing it reaches the branch within hours.
  // Guard check: keep the project's `absoluteTimeoutMs` in `branchHandoverAuth`.
  test("ends the branch's session within four hours, however active", async () => {
    const { app, storage } = await branchApp()
    const { code } = (await (await prepare(app)).json()) as { code: string }
    await exchange(app, code)

    const [session] = await storage.auth.sessions.listActiveByUserId({
      projectId,
      userId: ada.id,
      now: new Date(),
    })
    const lifetime =
      (session?.absoluteExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY) -
      (session?.createdAt.getTime() ?? 0)
    expect(lifetime).toBe(BRANCH_SESSION_MAX_MS)
  })

  // Guard check: leave the code in `codes` after `exchange` (`branches/handover.ts`).
  test("trades a code once, for a session of the person it was made for", async () => {
    const { app } = await branchApp()
    const { code } = (await (await prepare(app)).json()) as { code: string }

    const first = await exchange(app, code)
    expect(first.headers.getSetCookie().length).toBeGreaterThanOrEqual(2)
    expect(await sessionOf(app, cookiesOf(first))).toMatchObject({
      authenticated: true,
      user: { id: ada.id },
    })

    const again = await exchange(app, code)
    expect(again.status).toBe(400)
    expect(again.headers.getSetCookie()).toEqual([])
    expect(await again.text()).toContain("Open the branch again from production.")
  })

  // A browser may load the link twice, as one does when its service worker's navigation preload
  // goes unused: the second load found the code spent, and Ada a page saying her link was used.
  // Guard checks: trade the code in the GET of `BRANCH_HANDOVER_SIGN_IN_PATH`
  // (`routes/branch-handover.ts`): the page signs in, and the post after it is refused; drop the
  // missing code's answer there: a link without one opens a page that posts nothing.
  test("opens a page that posts the code, and spends it only once posted", async () => {
    const { app } = await branchApp()
    const { code } = (await (await prepare(app)).json()) as { code: string }

    const page = await linkPage(app, code)
    expect(page.status).toBe(200)
    expect(page.headers.getSetCookie()).toEqual([])
    const html = await page.text()
    expect(html).toContain('<form method="post" action="/auth/branch-handover"')
    expect(html).toContain(`<input type="hidden" name="code" value="${code}">`)
    expect((await linkPage(app, code)).status).toBe(200)

    expect(await sessionOf(app, cookiesOf(await exchange(app, code)))).toMatchObject({
      authenticated: true,
      user: { id: ada.id },
    })

    // Its code dropped from the address, as the page does before it posts: going back finds none.
    const bare = await app.fetch(new Request("http://branch.localhost/auth/branch-handover"))
    expect(bare.status).toBe(400)
    expect(await bare.text()).toContain("This link was used already, or it expired.")
  })

  // The app's page for a browser signed out: production's Console signs it in again. Guard
  // check: answer `branch` undefined in `signedOutSessionResponse` (`routes/auth.ts`).
  test("tells a browser signed out to open it again from production", async () => {
    const { app } = await branchApp()

    const signedOut = await app.fetch(new Request("http://branch.localhost/api/auth/session"))

    expect(await signedOut.json()).toEqual({
      authenticated: false,
      authEnabled: false,
      branch: {
        name: "feature/invoices",
        onThisComputer: false,
        productionUrl: "https://app.shop.test",
      },
    })
  })

  // Guard check: drop the `expiresAt` check from `exchange` (`branches/handover.ts`).
  test("refuses a code past its minute", async () => {
    jest.useFakeTimers({ now: new Date("2026-11-25T12:00:00.000Z") })
    const { app } = await branchApp()
    const { code } = (await (await prepare(app)).json()) as { code: string }

    jest.advanceTimersByTime(BRANCH_HANDOVER_CODE_TTL_MS + 1)

    expect((await exchange(app, code)).status).toBe(400)
  })

  test("refuses a code another branch made", async () => {
    const first = await branchApp()
    const second = await branchApp()
    const { code } = (await (await prepare(first.app)).json()) as { code: string }

    expect((await exchange(second.app, code)).status).toBe(400)
    expect((await exchange(first.app, code)).headers.getSetCookie().length).toBeGreaterThan(0)
  })

  // The branch is signed into by the handover alone: its project's own strategy signs nobody in.
  // The project signs people in through its identity provider; on the branch, nobody is sent
  // there. Keeping the project's strategy on a branch (`runtime/host.ts`) turns this red.
  test("signs nobody in any other way", async () => {
    const started: unknown[] = []
    const strategy: OidcAuthStrategy = {
      id: "entra",
      kind: "oidc",
      async startOidcSignIn(input) {
        started.push(input)
        return { redirectTo: "https://idp.test/authorize", state: "state", expiresAt: new Date() }
      },
      async completeOidcSignIn(): Promise<never> {
        throw new Error("unused")
      },
      async deliverInvitation() {
        return { status: "sent" }
      },
      providerProfileFields: () => [],
    }
    const { app } = await branchApp("http://branch.localhost", { auth: strategy })

    const tried = await app.fetch(
      new Request("http://branch.localhost/auth/sign-in?returnTo=http://branch.localhost/")
    )

    expect(tried.status).toBeGreaterThanOrEqual(400)
    expect(started).toEqual([])

    // Nor does a request run as the branch's creator, as on a laptop: it takes a session here.
    const anonymous = await app.fetch(
      new Request("http://branch.localhost/api/objects?objectTypeId=order")
    )
    expect(anonymous.status).toBe(401)
  })

  // A session from the handover is a session like any other: its writes need its CSRF token.
  test("holds the branch's own session to CSRF, on the branch's origin", async () => {
    const { app } = await branchApp()
    const { code } = (await (await prepare(app)).json()) as { code: string }
    const cookie = cookiesOf(await exchange(app, code))
    const csrf = /sixb_csrf_app=([^;]+)/.exec(cookie)?.[1] ?? ""
    const query = (headers: Record<string, string>) =>
      app.fetch(
        new Request("http://branch.localhost/api/objects/query", {
          method: "POST",
          headers: {
            cookie,
            origin: "http://branch.localhost",
            "content-type": "application/json",
            ...headers,
          },
          body: JSON.stringify({ objectTypeId: Order.id }),
        })
      )

    expect((await query({})).status).toBe(403)
    // Past the CSRF check, the query itself answers.
    expect((await query({ "x-sixb-csrf": csrf })).status).not.toBe(403)
  })
})

describe("a branch's credentials", () => {
  // Red check: drop `assertMakesAccessTokens` from `createPersonalAccessToken` (`auth/runtime.ts`):
  // the token is made, and outlives the session's 4 hours and the grant.
  test("makes no access token: nothing outlives a session production let in", async () => {
    const { app } = await branchApp()
    const { code } = (await (await prepare(app)).json()) as { code: string }
    const cookie = cookiesOf(await exchange(app, code))
    const csrf = /sixb_csrf_app=([^;]+)/.exec(cookie)?.[1] ?? ""

    const minted = await app.fetch(
      new Request("http://branch.localhost/api/auth/access-tokens", {
        method: "POST",
        headers: {
          cookie,
          origin: "http://branch.localhost",
          "content-type": "application/json",
          "x-sixb-csrf": csrf,
        },
        body: JSON.stringify({
          name: "laptop",
          expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        }),
      })
    )

    expect(minted.status).toBe(403)
    expect(await minted.text()).toContain("makes no access tokens")
  })

  // A link is anonymous and lasts as long as its issuer says: it would let people into the copy
  // past the session's 4 hours, the grant, and production's handover.
  // Red check: drop the `signsInThroughProduction` refusal from `issueByDefinition`
  // (`shares/execution.ts`): the link is issued, 201.
  test("issues no share link", async () => {
    const OrderLink = defineShare("order-link", {
      target: Order,
      grants: ({ target }) => [can.view(target)],
    })
    const { app, host } = await branchApp("http://branch.localhost", {
      shares: [OrderLink],
      roles: [
        defineRole("developers", {
          grantedTo: [developers],
          grants: [can.view(Order), can.share(OrderLink), can.manage(project.source)],
        }),
      ],
    })
    await createTestSixb(host)
      .objects(Order)
      .upsert({ properties: { id: "o1" } })
    const { code } = (await (await prepare(app)).json()) as { code: string }
    const cookie = cookiesOf(await exchange(app, code))
    const csrf = /sixb_csrf_app=([^;]+)/.exec(cookie)?.[1] ?? ""

    const issued = await app.fetch(
      new Request("http://branch.localhost/api/share-grants", {
        method: "POST",
        headers: {
          cookie,
          origin: "http://branch.localhost",
          "content-type": "application/json",
          "x-sixb-csrf": csrf,
        },
        body: JSON.stringify({
          definitionId: "order-link",
          target: { objectTypeId: "order", primaryId: "o1" },
          destinationPath: "/orders/o1",
          expiresAt: "2098-01-01T00:00:00.000Z",
        }),
      })
    )

    expect(issued.status).toBe(409)
    expect(await issued.json()).toMatchObject({
      error: expect.stringContaining("no share link is issued on a branch:"),
    })
  })

  // The project lets its sessions last 30 days; a branch's still end at 4 hours.
  // Red check: return the project's `session` as it is from `branchHandoverAuth`.
  test("ends a session at 4 hours, whatever the project's session length", async () => {
    const now = new Date("2026-11-25T08:00:00.000Z")
    jest.useFakeTimers({ now })
    const { app } = await branchApp("http://branch.localhost", {
      auth: {
        strategy: { id: "test", kind: "dev" },
        session: { absoluteTimeoutMs: 30 * 86_400_000, idleTimeoutMs: 14 * 86_400_000 },
      },
    })
    const { code } = (await (await prepare(app)).json()) as { code: string }
    const cookie = cookiesOf(await exchange(app, code))
    expect((await sessionOf(app, cookie)).authenticated).toBe(true)

    jest.setSystemTime(new Date(now.getTime() + BRANCH_SESSION_MAX_MS + 60_000))
    expect((await sessionOf(app, cookie)).authenticated).not.toBe(true)
  })
})

describe("a branch CLI token", () => {
  // `sixb use`: the same code a browser trades, traded by a program for a bearer token, which the
  // API takes as the person's session, without the CSRF a browser's cookie needs.
  // Guard check: leave the code in `codes` in `take` (`branches/handover.ts`): the second trade
  // succeeds.
  test("is traded once for a code, and is the person's session to the API", async () => {
    const { app } = await branchApp()
    const { code } = (await (await prepare(app)).json()) as { code: string }

    const traded = await tokenFor(app, code)
    expect(traded.status).toBe(200)
    expect(traded.headers.get("cache-control")).toBe("no-store")
    expect(traded.headers.getSetCookie()).toEqual([])
    const { token } = (await traded.json()) as { token: string }
    expect(token).toStartWith("sixb_at_")

    const bearer = { authorization: `Bearer ${token}` }
    const session = await app.fetch(
      new Request("http://branch.localhost/api/auth/session", { headers: bearer })
    )
    expect(await session.json()).toMatchObject({ authenticated: true, user: { id: ada.id } })
    const listed = await app.fetch(
      new Request("http://branch.localhost/api/objects?objectTypeId=order", { headers: bearer })
    )
    expect(listed.status).toBe(200)
    // A write needs no CSRF token: a bearer token is no ambient cookie.
    const query = await app.fetch(
      new Request("http://branch.localhost/api/objects/query", {
        method: "POST",
        headers: { ...bearer, "content-type": "application/json" },
        body: JSON.stringify({ objectTypeId: Order.id }),
      })
    )
    expect(query.status).not.toBe(403)

    const again = await tokenFor(app, code)
    expect(again.status).toBe(400)
    expect(await again.json()).toEqual({
      error: "This code was used already, or it expired. Ask production for another.",
    })
  })

  // Guard check: drop the `expiresAt` check from `take` (`branches/handover.ts`).
  test("refuses a code past its minute, and another branch's", async () => {
    jest.useFakeTimers({ now: new Date("2026-11-25T12:00:00.000Z") })
    const first = await branchApp()
    const second = await branchApp()
    const { code } = (await (await prepare(first.app)).json()) as { code: string }

    expect((await tokenFor(second.app, code)).status).toBe(400)

    jest.advanceTimersByTime(BRANCH_HANDOVER_CODE_TTL_MS + 1)
    expect((await tokenFor(first.app, code)).status).toBe(400)
  })

  // The project lets its sessions last 30 days; the token still ends at 4 hours, and nothing
  // renews it: `sixb use` asks production for the next, which checks the grant again.
  // Guard check: return the project's `session` as it is from `branchHandoverAuth`.
  test("ends at 4 hours, whatever the project's session length, with nothing to refresh it", async () => {
    const now = new Date("2026-11-25T08:00:00.000Z")
    jest.useFakeTimers({ now })
    const { app, storage } = await branchApp("http://branch.localhost", {
      auth: {
        strategy: { id: "test", kind: "dev" },
        session: { absoluteTimeoutMs: 30 * 86_400_000, idleTimeoutMs: 14 * 86_400_000 },
      },
    })
    const traded = await branchToken(app)
    const sessionWith = async () =>
      (await (
        await app.fetch(
          new Request("http://branch.localhost/api/auth/session", {
            headers: { authorization: `Bearer ${traded.token}` },
          })
        )
      ).json()) as { authenticated?: boolean }

    expect(Date.parse(traded.expiresAt) - now.getTime()).toBe(BRANCH_SESSION_MAX_MS)
    expect(Object.keys(traded).sort()).toEqual(["expiresAt", "token"])
    expect((await sessionWith()).authenticated).toBe(true)

    // Only its hash is kept, and its session is named for the sessions list.
    const [session] = await storage.auth.sessions.listActiveByUserId({
      projectId,
      userId: ada.id,
      now,
    })
    expect(session?.bearer?.clientName).toBe("sixb use on ada-mbp")
    expect(JSON.stringify(session)).not.toContain(traded.token.split(".").at(-1))

    jest.setSystemTime(new Date(now.getTime() + BRANCH_SESSION_MAX_MS + 60_000))
    expect((await sessionWith()).authenticated).not.toBe(true)
  })

  // The token is a session production let in: it mints nothing that outlives it.
  // Guard check: drop `assertMakesAccessTokens` from `createPersonalAccessToken` (`auth/runtime.ts`).
  test("makes no access token and issues no share link", async () => {
    const OrderLink = defineShare("order-link", {
      target: Order,
      grants: ({ target }) => [can.view(target)],
    })
    const { app, host } = await branchApp("http://branch.localhost", {
      shares: [OrderLink],
      roles: [
        defineRole("developers", {
          grantedTo: [developers],
          grants: [can.view(Order), can.share(OrderLink), can.manage(project.source)],
        }),
      ],
    })
    await createTestSixb(host)
      .objects(Order)
      .upsert({ properties: { id: "o1" } })
    const { token } = await branchToken(app)
    const post = (path: string, body: unknown) =>
      app.fetch(
        new Request(`http://branch.localhost${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      )

    const minted = await post("/api/auth/access-tokens", {
      name: "laptop",
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    })
    expect(minted.status).toBe(403)
    expect(await minted.text()).toContain("makes no access tokens")

    const issued = await post("/api/share-grants", {
      definitionId: "order-link",
      target: { objectTypeId: "order", primaryId: "o1" },
      destinationPath: "/orders/o1",
      expiresAt: "2098-01-01T00:00:00.000Z",
    })
    expect(issued.status).toBe(409)
  })
})

describe("a branch's origin", () => {
  // Guard check: return `policy` whatever the host, in `ownOriginOnBranch` (`server.ts`).
  test("answers browsers on its own origin only, sockets included", async () => {
    const preview = "https://feature-invoices.preview.shop.test"
    const production = "https://app.shop.test"
    // Given production's origin too, the branch admits only its own.
    const { app } = await branchApp(preview, {}, [preview, production])
    const from = (origin: string, path = "/api/auth/session", headers = {}) =>
      app.fetch(new Request(`${preview}${path}`, { headers: { origin, ...headers } }))
    const upgrade = { connection: "upgrade", upgrade: "websocket" }

    expect((await from(preview)).status).toBe(200)
    expect((await from(production)).status).toBe(403)
    expect((await from("https://elsewhere.example")).status).toBe(403)

    expect((await from(production, "/ws/events", upgrade)).status).toBe(403)
    expect((await from(preview, "/ws/events", upgrade)).status).not.toBe(403)
  })
})

describe("a branch's project info", () => {
  // What the bar on every page of the branch's app says. Guard check: drop `branch` from
  // `registerProjectRoutes` (`routes/project.ts`).
  test("names the branch, its data's age and production, which the bar links back to", async () => {
    const { app } = await branchApp()

    const { code } = (await (await prepare(app)).json()) as { code: string }
    const cookie = cookiesOf(await exchange(app, code))
    const project = await (
      await app.fetch(new Request("http://branch.localhost/api/project", { headers: { cookie } }))
    ).json()
    expect(project).toMatchObject({
      branch: {
        name: "feature/invoices",
        dataTakenAt: "2026-11-25T08:00:00.000Z",
        productionUrl: "https://app.shop.test",
      },
    })
  })
})
