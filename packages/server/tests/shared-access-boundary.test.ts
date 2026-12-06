import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  defineShare,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  link,
  objectRef,
  prop,
  resolveAuthorizationContext,
  type SharesRuntime,
  SixbHost,
} from "@sixb/core"
import { createSessionCredential } from "@sixb/core/internal/auth"
import { SIXB_API_ROUTES } from "@sixb/core/internal/http"
import { createTestSixb } from "@sixb/core/testing"
import { SHARED_ACCESS_GRANT_HEADER_NAME, sharedAccessCookieNames } from "../src/auth/shared-access"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

const ReportItem = defineObjectType({
  id: "shared-report-item",
  name: "Report item",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
})

const Report = defineObjectType({
  id: "shared-report",
  name: "Shared report",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", { required: true }),
    prop("code", "string", { unique: true }),
    prop("attachment", "fileRef"),
  ],
  links: [link("items", ReportItem, { properties: [prop("position", "integer")] })],
})

const PublishedReport = defineShare("published-report", {
  target: Report,
  grants: ({ target }) => [can.view(target).withLinks([Report.l.items])],
})

const publishers = defineGroup("shared-publishers")
const broadReaders = defineGroup("shared-broad-readers")
const publisher = defineRole("shared.publisher", {
  grantedTo: [publishers],
  grants: [can.view(Report), can.view(ReportItem), can.share(PublishedReport)],
})
const broadReader = defineRole("shared.broad-reader", {
  grantedTo: [broadReaders],
  grants: [can.view(Report)],
})

describe("shared-access request boundary", () => {
  // Guard proof: removing sharedSession from queryObjectLinks makes the permitted query return 403.
  test("queries selected physical links and edge properties through the normal API", async () => {
    const fixture = await createFixture()
    const trusted = createTestSixb(fixture.host)
    for (const index of [1, 2]) {
      await trusted.objects(ReportItem).upsert({
        properties: { id: `item-${index}`, name: `Item ${index}` },
      })
      await trusted.objects.upsertLink(Report.id, `report-${index}`, "items", {
        targetTypeId: ReportItem.id,
        targetId: `item-${index}`,
        properties: { position: index },
      })
    }
    const invitation = await issueGrant(fixture, "report-1")
    const exchanged = await exchange(fixture, invitation)
    const cookies = requestCookieHeader(getSetCookies(exchanged))
    const { csrfToken } = await sharedSessionBody(exchanged)
    const query = (primaryId: string) =>
      fixture.app.fetch(
        new Request("http://api.localhost/api/objects/query/links", {
          method: "POST",
          headers: {
            cookie: cookies,
            "content-type": "application/json",
            "x-sixb-csrf": csrfToken,
            [SHARED_ACCESS_GRANT_HEADER_NAME]: invitation.grant.id,
          },
          body: JSON.stringify({
            query: { kind: "refs", refs: [{ objectTypeId: Report.id, primaryId }] },
            linkId: "items",
            direction: "outgoing",
            includeObjects: true,
          }),
        })
      )
    const selected = await query("report-1")
    expect(selected.status).toBe(200)
    const body = (await selected.json()) as {
      links: Array<{ properties: unknown }>
      objects: unknown[]
    }
    expect(body.links).toHaveLength(1)
    expect(body.links[0]?.properties).toEqual({ position: 1 })
    const sibling = await query("report-2")
    expect(sibling.status).toBe(200)
    expect(await sibling.json()).toMatchObject({ links: [], objects: [] })
  })

  // A shared session reads only its selection: the shared report by its code, never a sibling's.
  test("finds a shared object by a unique property, and nothing outside the share", async () => {
    const fixture = await createFixture()
    const invitation = await issueGrant(fixture, "report-1")
    const exchanged = await exchange(fixture, invitation)
    const cookies = requestCookieHeader(getSetCookies(exchanged))
    const { csrfToken } = await sharedSessionBody(exchanged)
    const getBy = (code: string) =>
      fixture.app.fetch(
        new Request(`http://api.localhost/api/objects/${Report.id}/by/code`, {
          method: "POST",
          headers: {
            cookie: cookies,
            "content-type": "application/json",
            "x-sixb-csrf": csrfToken,
            [SHARED_ACCESS_GRANT_HEADER_NAME]: invitation.grant.id,
          },
          body: JSON.stringify({ value: code }),
        })
      )

    const shared = await getBy("R-1")
    expect(shared.status).toBe(200)
    expect(await shared.json()).toMatchObject({ primaryId: "report-1" })

    const sibling = await getBy("R-2")
    expect(sibling.status).toBe(404)
  })

  test("binds only shared authority and never falls back to ambient or bearer auth", async () => {
    const fixture = await createFixture()
    const invitation = await issueGrant(fixture, "report-1")
    const exchanged = await exchange(fixture, invitation, {
      cookie: fixture.ambient.cookie,
    })
    const body = await sharedSessionBody(exchanged)

    expect(exchanged.status).toBe(200)
    expect(body).toEqual({
      grantId: invitation.grant.id,
      destinationPath: "/reports/report-1",
      expiresAt: expect.any(String),
      absoluteExpiresAt: invitation.grant.expiresAt.toISOString(),
      csrfToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      guestId: expect.stringMatching(/^shs_/),
    })
    expect(Object.keys(body).sort()).toEqual([
      "absoluteExpiresAt",
      "csrfToken",
      "destinationPath",
      "expiresAt",
      "grantId",
      "guestId",
    ])
    expect(exchanged.headers.get("x-sixb-csrf-token")).toBe(body.csrfToken)

    const names = sharedAccessCookieNames(invitation.grant.id)
    const setCookies = getSetCookies(exchanged)
    expect(names.session).toEndWith(createHash("sha256").update(invitation.grant.id).digest("hex"))
    expect(setCookies).toEqual([
      expect.stringContaining(`${names.session}=`),
      expect.stringContaining(`${names.csrf}=`),
    ])
    // The session reaches the sockets too; the CSRF token only the API.
    expect(setCookies[0]).toContain("Path=/;")
    expect(setCookies[1]).toContain("Path=/api;")
    expect(setCookies[0]).toContain("SameSite=Strict")
    expect(setCookies[0]).toContain("HttpOnly")
    expect(setCookies[0]).not.toContain("Domain=")
    expect(setCookies[1]).not.toContain("HttpOnly")

    const sharedCookies = requestCookieHeader(setCookies)
    const selectedHeaders = {
      cookie: `${sharedCookies}; ${fixture.ambient.cookie}`,
      [SHARED_ACCESS_GRANT_HEADER_NAME]: invitation.grant.id,
    }

    const target = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/shared-report/report-1", {
        headers: selectedHeaders,
      })
    )
    expect(target.status).toBe(200)
    expect(target.headers.get("cache-control")).toBe("no-store")
    expect(getSetCookies(target)).toEqual([])

    const foreground = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/shared-report/report-1", {
        headers: { ...selectedHeaders, "x-sixb-session-activity": "1" },
      })
    )
    expect(foreground.status).toBe(200)
    expect(getSetCookies(foreground)).toHaveLength(2)

    const other = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/shared-report/report-2", {
        headers: selectedHeaders,
      })
    )
    expect(other.status).toBe(404)
    expect(other.headers.get("cache-control")).toBe("no-store")

    // The ambient principal can read this object, proving it was not merged into the shared scope.
    const ambient = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/shared-report/report-2", {
        headers: { cookie: fixture.ambient.cookie },
      })
    )
    expect(ambient.status).toBe(200)

    const noSharedCookie = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/shared-report/report-1", {
        headers: {
          cookie: fixture.ambient.cookie,
          origin: "http://app.localhost",
          [SHARED_ACCESS_GRANT_HEADER_NAME]: invitation.grant.id,
        },
      })
    )
    expect(noSharedCookie.status).toBe(401)
    expect(noSharedCookie.headers.get("access-control-allow-origin")).toBe("http://app.localhost")
    expect(await noSharedCookie.json()).toEqual({ error: "Shared access session is invalid" })

    const emptySelector = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/shared-report/report-1", {
        headers: { cookie: fixture.ambient.cookie, [SHARED_ACCESS_GRANT_HEADER_NAME]: "" },
      })
    )
    expect(emptySelector.status).toBe(401)

    const invalidSessionBeforeParsing = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/query", {
        method: "POST",
        headers: {
          cookie: fixture.ambient.cookie,
          "content-type": "application/json",
          [SHARED_ACCESS_GRANT_HEADER_NAME]: invitation.grant.id,
        },
        body: '{"query":',
      })
    )
    expect(invalidSessionBeforeParsing.status).toBe(401)
    expect(await invalidSessionBeforeParsing.json()).toEqual({
      error: "Shared access session is invalid",
    })

    const bearerCollision = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/shared-report/report-1", {
        headers: {
          ...selectedHeaders,
          authorization: "Bearer deliberately-not-valid",
        },
      })
    )
    expect(bearerCollision.status).toBe(403)
    expect(await bearerCollision.json()).toEqual({
      error: "Shared access is not allowed for this request",
    })

    const unsupported = await fixture.app.fetch(
      new Request("http://api.localhost/api/project", { headers: selectedHeaders })
    )
    expect(unsupported.status).toBe(403)
    expect(await unsupported.json()).toEqual({
      error: "Shared access is not allowed for this request",
    })

    for (const [method, path] of [
      ["POST", "/api/files"],
      ["PUT", "/api/objects/shared-report/report-1"],
      ["GET", "/api/action-runs/run-1/files/content"],
      ["HEAD", "/api/action-runs/run-1/files/content"],
      ["GET", "/api/ai/limits"],
      ["POST", "/api/ai/limits"],
      ["GET", "/api/ai/limits/subjects"],
      ["GET", "/ws/logs"],
      ["GET", "/ws/agents"],
    ] as const) {
      const denied = await fixture.app.fetch(
        new Request(`http://api.localhost${path}`, { method, headers: selectedHeaders })
      )
      expect(denied.status, `${method} ${path}`).toBe(403)
    }
  })

  // One owner for what a shared link's session reaches: a route opted in by mistake, or a socket
  // added to the boundary, fails here before it ships.
  test("opens exactly these routes and sockets to a shared session", async () => {
    const routes = SIXB_API_ROUTES.filter((route) => route.sharedSession).map(
      (route) => `${route.method} ${route.path}`
    )
    expect(routes).toEqual([
      "GET /api/object-types",
      "GET /api/object-types/:objectTypeId",
      "GET /api/objects",
      "POST /api/objects/query",
      "POST /api/objects/query/links",
      "POST /api/objects/query/count",
      "POST /api/objects/query/exists",
      "POST /api/objects/query/facets",
      "GET /api/objects/:objectTypeId/:objectId",
      "POST /api/objects/:objectTypeId/by/:propertyId",
      "POST /api/telemetry/history",
      "GET /api/objects/:objectTypeId/:objectId/telemetry/:propertyId/history",
      "GET /api/objects/:objectTypeId/:objectId/telemetry/:propertyId/latest",
      "GET /api/objects/:objectTypeId/:objectId/files/content",
      "HEAD /api/objects/:objectTypeId/:objectId/files/content",
      "GET /api/actions",
      "GET /api/actions/:actionId",
      "POST /api/actions/:actionId",
      "GET /api/action-runs/:runId",
      // The artifacts its objects hold: read, framed, commented on, never written.
      "GET /api/artifacts/:artifactId",
      "GET /api/artifacts/:artifactId/holders",
      "GET /api/artifacts/:artifactId/comments",
      "POST /api/artifacts/:artifactId/comments",
      "GET /api/artifacts/:artifactId/versions/:version",
      "POST /api/artifacts/:artifactId/versions/:version/pdf",
      "GET /api/artifacts/:artifactId/versions/:version/pdf",
      "POST /api/artifacts/:artifactId/versions/:version/video",
      "GET /api/artifacts/:artifactId/versions/:version/video",
      "GET /api/artifacts/:artifactId/versions/:version/scenes/:scene/still",
      "GET /api/artifacts/:artifactId/versions/:version/poster",
      "GET /api/artifacts/:artifactId/versions/:version/boards/:board/preview",
      "GET /api/artifacts/:artifactId/versions/:version/queries/:name",
      "POST /api/artifacts/:artifactId/versions/:version/frame",
      "GET /api/artifacts/:artifactId/versions/:version/content",
      "HEAD /api/artifacts/:artifactId/versions/:version/content",
      "GET /api/artifacts/:artifactId/versions/:version/media",
      "GET /api/artifacts/:artifactId/versions/:version/media/content",
      "HEAD /api/artifacts/:artifactId/versions/:version/media/content",
      "GET /api/objects/search",
      "GET /api/activity/capture-config",
      "POST /api/activity/events",
    ])

    const fixture = await createFixture()
    const invitation = await issueGrant(fixture, "report-1")
    const cookies = requestCookieHeader(getSetCookies(await exchange(fixture, invitation)))
    const socket = (path: string, headers: Record<string, string> = {}) =>
      fixture.app.fetch(
        new Request(`http://api.localhost${path}?shareGrant=${invitation.grant.id}`, { headers })
      )

    // The query selects the grant of these two: without its cookie, the boundary refuses them.
    // With it, a plain GET is no upgrade, and Elysia answers 404 past the boundary.
    for (const path of ["/ws/artifacts", "/ws/events"]) {
      expect((await socket(path)).status, path).toBe(401)
      expect((await socket(path, { cookie: cookies })).status, path).toBe(404)
    }
    // It selects nothing for any other socket: the request is no shared session's.
    for (const path of ["/ws/logs", "/ws/agents"]) {
      expect((await socket(path)).status, path).toBe(404)
    }
  })

  // Regression proof: return `undefined` for an absent selector in `preflightResponse` and the
  // member read through the share domain answers 200.
  test("lets the share domain speak only for a link, never for a member", async () => {
    const share = "https://share.example.test"
    const fixture = await createFixture({ ...createTestBrowserPolicy(), shareOrigin: share })
    const invitation = await issueGrant(fixture, "report-1")
    const memberRead = (url: string, headers: Record<string, string> = {}) =>
      fixture.app.fetch(
        new Request(url, { headers: { cookie: fixture.ambient.cookie, ...headers } })
      )
    const reportPath = `/api/objects/${Report.id}/report-1`

    const exchanged = await fixture.app.fetch(
      new Request(`${share}/api/shared-access/exchange`, {
        method: "POST",
        headers: { origin: share, "content-type": "application/json" },
        body: JSON.stringify({ secret: invitation.secret }),
      })
    )
    expect(exchanged.status).toBe(200)
    const cookies = requestCookieHeader(getSetCookies(exchanged))
    const sharedRead = await fixture.app.fetch(
      new Request(`${share}${reportPath}`, {
        headers: {
          origin: share,
          cookie: cookies,
          [SHARED_ACCESS_GRANT_HEADER_NAME]: invitation.grant.id,
        },
      })
    )
    expect(sharedRead.status).toBe(200)

    // A member's own session, sent to the share domain or from a page on it, is refused.
    expect((await memberRead(`${share}${reportPath}`)).status).toBe(403)
    expect((await memberRead(`http://api.localhost${reportPath}`, { origin: share })).status).toBe(
      403
    )
    expect((await memberRead(`http://api.localhost${reportPath}`)).status).toBe(200)

    // A signed download's token is its credential on any domain: refused only as unknown.
    expect((await fixture.app.fetch(new Request(`${share}/api/files/downloads/x`))).status).toBe(
      404
    )
  })

  test("isolates concurrent grants with grant-derived cookie names", async () => {
    const fixture = await createFixture()
    const first = await issueGrant(fixture, "report-1")
    const second = await issueGrant(fixture, "report-2")
    const firstExchange = await exchange(fixture, first)
    const secondExchange = await exchange(fixture, second)
    const firstCookies = getSetCookies(firstExchange)
    const secondCookies = getSetCookies(secondExchange)
    const firstNames = sharedAccessCookieNames(first.grant.id)
    const secondNames = sharedAccessCookieNames(second.grant.id)

    expect(firstNames).not.toEqual(secondNames)
    expect(firstCookies[0]).toContain(`${firstNames.session}=`)
    expect(secondCookies[0]).toContain(`${secondNames.session}=`)

    const secureExchange = await fixture.app.fetch(
      new Request("https://api.example.test/api/shared-access/exchange", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: first.secret }),
      })
    )
    expect(getSetCookies(secureExchange).every((cookie) => cookie.includes("Secure"))).toBe(true)

    const combinedCookies = requestCookieHeader([...firstCookies, ...secondCookies])
    const firstTarget = await getObject(fixture, "report-1", first.grant.id, combinedCookies)
    const firstOther = await getObject(fixture, "report-2", first.grant.id, combinedCookies)
    const secondTarget = await getObject(fixture, "report-2", second.grant.id, combinedCookies)

    expect(firstTarget.status).toBe(200)
    expect(firstOther.status).toBe(404)
    expect(secondTarget.status).toBe(200)
  })

  test("never caches shared file GET or HEAD responses", async () => {
    const fixture = await createFixture()
    const invitation = await issueGrant(fixture, "report-1")
    const exchanged = await exchange(fixture, invitation)
    const sharedCookies = requestCookieHeader(getSetCookies(exchanged))
    const path = "/api/objects/shared-report/report-1/files/content?path=/properties/attachment"

    for (const method of ["GET", "HEAD"] as const) {
      const shared = await fixture.app.fetch(
        new Request(`http://api.localhost${path}`, {
          method,
          headers: {
            cookie: sharedCookies,
            [SHARED_ACCESS_GRANT_HEADER_NAME]: invitation.grant.id,
          },
        })
      )
      expect(shared.status, method).toBe(200)
      // Regression proof: remove the explicit Response rewrite in the shared mapResponse boundary;
      // Elysia then preserves the file helper's private revalidation cache header and this fails.
      expect(shared.headers.get("cache-control"), method).toBe("no-store")
      if (method === "GET") expect(await shared.text()).toBe("shared attachment")

      const principal = await fixture.app.fetch(
        new Request(`http://api.localhost${path}`, {
          method,
          headers: { cookie: fixture.ambient.cookie },
        })
      )
      expect(principal.status, method).toBe(200)
      expect(principal.headers.get("cache-control"), method).toBe("private, no-cache")
      if (method === "GET") expect(await principal.text()).toBe("shared attachment")
    }
  })

  // <img>, <video>, and download links cannot send the selector header. Regression proof: make
  // selectSharedAccessGrant ignore the query; the media requests then fall through to ambient auth
  // and return 401.
  test("accepts the grant selector in the query only for what a browser loads by itself", async () => {
    const fixture = await createFixture()
    const invitation = await issueGrant(fixture, "report-1")
    const grantId = invitation.grant.id
    const sharedCookies = requestCookieHeader(getSetCookies(await exchange(fixture, invitation)))
    const fileUrl = (primaryId: string, query = `shareGrant=${grantId}`) =>
      `http://api.localhost/api/objects/${Report.id}/${primaryId}/files/content?path=/properties/attachment&${query}`
    const fetchFile = (url: string, headers: Record<string, string> = {}, method = "GET") =>
      fixture.app.fetch(new Request(url, { method, headers }))

    for (const method of ["GET", "HEAD"]) {
      const media = await fetchFile(fileUrl("report-1"), { cookie: sharedCookies }, method)
      expect(media.status, method).toBe(200)
      expect(media.headers.get("cache-control"), method).toBe("no-store")
      if (method === "GET") expect(await media.text()).toBe("shared attachment")
    }

    // Video players seek with byte ranges.
    const ranged = await fetchFile(fileUrl("report-1"), {
      cookie: sharedCookies,
      range: "bytes=0-5",
    })
    expect(ranged.status).toBe(206)
    expect(await ranged.text()).toBe("shared")

    // Same grant through header and query is one selection.
    const both = await fetchFile(fileUrl("report-1"), {
      cookie: sharedCookies,
      [SHARED_ACCESS_GRANT_HEADER_NAME]: grantId,
    })
    expect(both.status).toBe(200)

    // The query names the grant; the share cookie stays the credential and the grant its scope.
    expect((await fetchFile(fileUrl("report-1"))).status).toBe(401)
    expect((await fetchFile(fileUrl("report-1"), { cookie: fixture.ambient.cookie })).status).toBe(
      401
    )
    expect((await fetchFile(fileUrl("report-2"), { cookie: sharedCookies })).status).toBe(404)

    for (const [label, url, headers] of [
      ["header conflict", fileUrl("report-1"), { [SHARED_ACCESS_GRANT_HEADER_NAME]: "shr_other" }],
      ["repeated", fileUrl("report-1", `shareGrant=${grantId}&shareGrant=${grantId}`), {}],
      ["bearer", fileUrl("report-1"), { authorization: "Bearer sixb_test" }],
    ] as const) {
      const denied = await fetchFile(url, { cookie: sharedCookies, ...headers })
      expect(denied.status, label).toBe(403)
    }

    // Elsewhere the query selects nothing, so the request is not shared; an artifact's files and
    // board pictures take it too (shared-access-artifacts.test.ts).
    const object = await fetchFile(
      `http://api.localhost/api/objects/${Report.id}/report-1?shareGrant=${grantId}`,
      { cookie: sharedCookies }
    )
    expect(object.status).toBe(401)
  })

  test("uses dedicated shared CSRF for POST reads and sign-out", async () => {
    const fixture = await createFixture()
    const invitation = await issueGrant(fixture, "report-1")
    const exchanged = await exchange(fixture, invitation)
    const body = await sharedSessionBody(exchanged)
    const otherInvitation = await issueGrant(fixture, "report-2")
    const otherBody = await sharedSessionBody(await exchange(fixture, otherInvitation))
    expect(otherBody.csrfToken).not.toBe(body.csrfToken)
    const sharedCookies = requestCookieHeader(getSetCookies(exchanged))
    const cookies = `${sharedCookies}; ${fixture.ambient.cookie}; sixb_csrf_app=normal-csrf`
    const queryBody = JSON.stringify({
      query: { kind: "start", objectTypeId: Report.id },
    })
    const baseHeaders = {
      cookie: cookies,
      "content-type": "application/json",
      [SHARED_ACCESS_GRANT_HEADER_NAME]: invitation.grant.id,
    }

    const normalCsrf = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/query", {
        method: "POST",
        headers: { ...baseHeaders, "x-sixb-csrf": "normal-csrf" },
        body: queryBody,
      })
    )
    expect(normalCsrf.status).toBe(403)

    const actionWithoutCsrf = await fixture.app.fetch(
      new Request("http://api.localhost/api/actions/not-granted", {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ params: {} }),
      })
    )
    expect(actionWithoutCsrf.status).toBe(403)
    expect(await actionWithoutCsrf.json()).toEqual({
      error: "Shared access is not allowed for this request",
    })

    const wrongSharedCsrf = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/query", {
        method: "POST",
        headers: { ...baseHeaders, "x-sixb-csrf": otherBody.csrfToken },
        body: queryBody,
      })
    )
    expect(wrongSharedCsrf.status).toBe(403)

    const allowed = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/query", {
        method: "POST",
        headers: {
          ...baseHeaders,
          "x-sixb-csrf": body.csrfToken,
        },
        body: queryBody,
      })
    )
    expect(allowed.status).toBe(200)
    const allowedBody = (await allowed.json()) as { objects: readonly { primaryId: string }[] }
    expect(allowedBody.objects.map((object) => object.primaryId)).toEqual(["report-1"])

    const malformedCanonicalBody = await fixture.app.fetch(
      new Request("http://api.localhost/api/objects/query", {
        method: "POST",
        headers: { ...baseHeaders, "x-sixb-csrf": body.csrfToken },
        body: '{"query":',
      })
    )
    expect(malformedCanonicalBody.status).toBeGreaterThanOrEqual(400)
    expect(malformedCanonicalBody.headers.get("cache-control")).toBe("no-store")

    const signOutUrl = `http://api.localhost/api/shared-access/${invitation.grant.id}/sign-out`
    const normalSignOut = await fixture.app.fetch(
      new Request(signOutUrl, {
        method: "POST",
        headers: { cookie: cookies, "x-sixb-csrf": "normal-csrf" },
      })
    )
    expect(normalSignOut.status).toBe(403)

    const signedOut = await fixture.app.fetch(
      new Request(signOutUrl, {
        method: "POST",
        headers: {
          cookie: cookies,
          "x-sixb-csrf": body.csrfToken,
        },
      })
    )
    expect(signedOut.status).toBe(200)
    expect(await signedOut.json()).toEqual({ signedOut: true })
    expect(getSetCookies(signedOut).every((cookie) => cookie.includes("Max-Age=0"))).toBe(true)
    // The session cookie a link set before it reached the sockets goes too.
    expect(getSetCookies(signedOut).map((cookie) => cookie.match(/Path=[^;]+/)?.[0])).toEqual([
      "Path=/",
      "Path=/api",
      "Path=/api",
    ])

    const afterSignOut = await getObject(fixture, "report-1", invitation.grant.id, sharedCookies)
    expect(afterSignOut.status).toBe(401)
  })

  test("keeps invalid, unknown, revoked, and malformed link credentials indistinguishable", async () => {
    const fixture = await createFixture()
    const invitation = await issueGrant(fixture, "report-1")
    const unknown = await exchange(fixture, { ...invitation, secret: "A".repeat(22) })
    const longer = await exchange(fixture, { ...invitation, secret: "A".repeat(43) })
    await fixture.issuer.shares.revoke(invitation.grant.id)
    const revoked = await exchange(fixture, invitation)
    const malformed = await fixture.app.fetch(
      new Request("http://api.localhost/api/shared-access/exchange", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "must-not-be-reflected" }),
      })
    )

    for (const response of [unknown, longer, revoked, malformed]) {
      const text = await response.text()
      expect(response.status).toBe(401)
      expect(JSON.parse(text)).toEqual({ error: "Shared access session is invalid" })
      expect(text).not.toContain("must-not-be-reflected")
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(response.headers.get("referrer-policy")).toBe("no-referrer")
      expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    }
  })

  test("masks storage failures at both the lifecycle and canonical boundaries", async () => {
    const fixture = await createFixture()
    const invitation = await issueGrant(fixture, "report-1")
    const exchanged = await exchange(fixture, invitation)
    const cookies = requestCookieHeader(getSetCookies(exchanged))

    const sessions = fixture.storage.shareSessions
    if (!sessions) throw new Error("Expected in-memory shared-session storage")
    Object.defineProperty(sessions, "getById", {
      value: async () => {
        throw new Error("postgres://private-host/password=must-not-leak")
      },
    })

    const lifecycle = await fixture.app.fetch(
      new Request(`http://api.localhost/api/shared-access/${invitation.grant.id}/session`, {
        headers: { cookie: cookies },
      })
    )
    const canonical = await getObject(fixture, "report-1", invitation.grant.id, cookies)

    for (const response of [lifecycle, canonical]) {
      const text = await response.text()
      expect(response.status).toBe(503)
      expect(JSON.parse(text)).toEqual({ error: "Shared access is unavailable" })
      expect(text).not.toContain("password")
      expect(response.headers.get("cache-control")).toBe("no-store")
    }
  })

  test("reports missing shared-session storage as unavailable, not bad credentials", async () => {
    const fixture = await createFixture()
    const invitation = await issueGrant(fixture, "report-1")
    Object.defineProperty(fixture.storage, "shareSessions", { value: undefined })

    const response = await exchange(fixture, invitation)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: "Shared access is unavailable" })
  })
})

async function createFixture(browser = createTestBrowserPolicy()) {
  const storage = new InMemoryStorage()
  const blobStorage = new InMemoryBlobStorage()
  const host = new SixbHost({
    id: "shared-boundary-tests",
    ontology: [Report, ReportItem],
    shares: [PublishedReport],
    groups: [publishers, broadReaders],
    roles: [publisher, broadReader],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage,
    queues: new InMemoryQueues(),
    auth: { id: "test", kind: "dev" as const },
  })
  const attachment = await blobStorage.put({
    body: new TextEncoder().encode("shared attachment"),
    fileName: "attachment.txt",
    mediaType: "text/plain",
  })
  await createTestSixb(host)
    .objects(Report)
    .upsert({
      properties: { id: "report-1", name: "First", code: "R-1", attachment },
    })
  await createTestSixb(host)
    .objects(Report)
    .upsert({
      properties: { id: "report-2", name: "Second", code: "R-2" },
    })
  const issuer = createTestSixb(host, {
    authorization: resolveAuthorizationContext({
      principal: { type: "user", id: "usr_publisher" },
      groupIds: [publishers.id],
      roles: host.definitions.security.listResolvedRoles(),
    }),
  })
  const ambient = await seedAmbientSession(storage)
  const app = createSixbApi(new SixbServer({ host, quiet: true, browser }))
  return { app, host, storage, issuer, ambient }
}

async function seedAmbientSession(storage: InMemoryStorage) {
  const credential = createSessionCredential("ses_ambient_reader")
  await storage.auth.users.create({
    id: "usr_ambient_reader",
    projectId: "shared-boundary-tests",
    email: "ambient@shared.test",
  })
  await storage.auth.groupMemberships.upsert({
    projectId: "shared-boundary-tests",
    userId: "usr_ambient_reader",
    groupId: broadReaders.id,
    source: "manual",
  })
  await storage.auth.sessions.create({
    id: credential.sessionId,
    projectId: "shared-boundary-tests",
    userId: "usr_ambient_reader",
    strategyId: "test",
    tokenHash: credential.tokenHash,
    createdAt: new Date("2026-08-01T00:00:00.000Z"),
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
  })
  return { cookie: `sixb_session_app=${credential.cookieValue}` }
}

interface SharedAccessFixtureSlice {
  readonly app: { fetch(request: Request): Response | Promise<Response> }
  readonly issuer: { readonly shares: SharesRuntime }
}

async function issueGrant(fixture: SharedAccessFixtureSlice, primaryId: string) {
  return fixture.issuer.shares.issue(PublishedReport, {
    target: objectRef(Report, primaryId),
    destinationPath: `/reports/${primaryId}`,
    expiresAt: new Date("2098-01-01T00:00:00.000Z"),
  })
}

function exchange(
  fixture: SharedAccessFixtureSlice,
  invitation: Awaited<ReturnType<typeof issueGrant>>,
  headers: Record<string, string> = {}
) {
  return fixture.app.fetch(
    new Request("http://api.localhost/api/shared-access/exchange", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ secret: invitation.secret }),
    })
  )
}

function getObject(
  fixture: SharedAccessFixtureSlice,
  primaryId: string,
  grantId: string,
  cookies: string
) {
  return fixture.app.fetch(
    new Request(`http://api.localhost/api/objects/${Report.id}/${primaryId}`, {
      headers: {
        cookie: cookies,
        [SHARED_ACCESS_GRANT_HEADER_NAME]: grantId,
      },
    })
  )
}

function getSetCookies(response: Response): string[] {
  return (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()
}

function requestCookieHeader(setCookies: readonly string[]): string {
  return setCookies.map((cookie) => cookie.slice(0, cookie.indexOf(";"))).join("; ")
}

async function sharedSessionBody(response: Response): Promise<{
  readonly grantId: string
  readonly destinationPath: string
  readonly expiresAt: string
  readonly absoluteExpiresAt: string
  readonly csrfToken: string
  readonly guestId: string
}> {
  return (await response.json()) as {
    grantId: string
    destinationPath: string
    expiresAt: string
    absoluteExpiresAt: string
    csrfToken: string
    guestId: string
  }
}
