import { beforeAll, describe, expect, test } from "bun:test"
import {
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  project,
  prop,
  type SixbHost,
  type SixbHostOptions,
} from "@sixb/core"
import { BRANCH_KEY_HEADER } from "@sixb/core/internal/branches"
import { createTestSixb } from "@sixb/core/testing"
import { createSixbApi, SixbServer } from "../../src/server"
import { branchable, createTestBrowserPolicy, getFreePort, hostOnBranch } from "../helpers"

// A branch on a laptop, as `sixb dev --branch` starts it: production's NODE_ENV, its person's copy
// of production's data, and nobody in but through the handover the supervisor plays production's
// part in, as the person who opened the copy, under the project's roles.
// It runs in a process on the branch: `tests/on-branch.test.ts` starts it.

const PROJECT = "branch-runtime"
const Ticket = defineObjectType({
  id: "ticket",
  name: "Ticket",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("status", "string", { query: { searchable: true, filterable: true } }),
  ],
})
const developers = defineGroup("developers")
const readers = defineGroup("readers")
const roles = [
  defineRole("developers", {
    grantedTo: [developers],
    grants: [
      can.manage(project.source),
      can.view(Ticket).where((ticket) => ticket.p.status.eq("open")),
    ],
  }),
  defineRole("readers", { grantedTo: [readers], grants: [can.view(Ticket)] }),
]

function options(storage: InMemoryStorage): SixbHostOptions {
  return {
    id: PROJECT,
    ontology: [Ticket],
    groups: [developers, readers],
    roles,
    storage,
    blobStorage: new InMemoryBlobStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    broker: new InMemoryBroker(),
    auth: { id: "test", kind: "dev" },
  }
}

const KEY = "k".repeat(43)
const alice = {
  id: "usr_alice",
  email: "usr_alice@x.test",
  displayName: null,
  groupIds: [developers.id],
}

let branch: {
  app: ReturnType<typeof createSixbApi>
  host: SixbHost
  storage: InMemoryStorage
}

/** A dev process of `sixb dev --branch`, under production's NODE_ENV. */
async function onLaptop(
  copy: InMemoryStorage,
  overrides: Partial<SixbHostOptions> = {}
): Promise<SixbHost> {
  return hostOnBranch(
    {
      ...options(branchable(new InMemoryStorage(), copy)),
      lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
      blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
      ...overrides,
    },
    { key: KEY, takenAt: "2026-11-25T08:00:00.000Z" }
  )
}

function underProduction<T>(work: () => T): T {
  const previous = process.env.NODE_ENV
  process.env.NODE_ENV = "production"
  try {
    return work()
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previous
  }
}

beforeAll(async () => {
  // The person's copy, as production's storage branched it: production's data.
  const copy = new InMemoryStorage()
  const seeding = await onLaptop(copy)
  for (const [id, status] of [
    ["t-1", "open"],
    ["t-2", "closed"],
  ] as const) {
    await createTestSixb(seeding).objects(Ticket).upsert({ properties: { id, status } })
  }
  for (const [userId, groupId] of [
    ["usr_alice", developers.id],
    ["usr_bob", readers.id],
  ] as const) {
    await copy.auth.users.create({ projectId: PROJECT, id: userId, email: `${userId}@x.test` })
    await copy.auth.groupMemberships.upsert({
      projectId: PROJECT,
      userId,
      groupId,
      source: "manual",
    })
  }
  const branchHost = await onLaptop(copy)

  // A ticket the branch made, closed: Alice's conditions hide it from her too.
  await createTestSixb(branchHost)
    .objects(Ticket)
    .upsert({ properties: { id: "t-3", status: "closed" } })

  branch = {
    app: underProduction(() =>
      createSixbApi(
        new SixbServer({ host: branchHost, quiet: true, browser: createTestBrowserPolicy() })
      )
    ),
    host: branchHost,
    storage: copy,
  }
})

const get = (path: string, headers: Record<string, string> = {}) =>
  branch.app.fetch(new Request(`http://api.localhost${path}`, { headers }))

const ticketIds = async (headers: Record<string, string> = {}) => {
  const response = await get("/api/objects?objectTypeId=ticket", headers)
  const body = (await response.json()) as { objects: { properties: { id: string } }[] }
  return body.objects.map((object) => object.properties.id).sort()
}

/** What the page the supervisor's link opens posts: the code, for a session. */
const trade = (code: string) =>
  branch.app.fetch(
    new Request("http://api.localhost/auth/branch-handover", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }),
      redirect: "manual",
    })
  )

/** What `sixb dev --branch` does once the app is served: Alice's browser cookies, signed in. */
async function signedIn(key = KEY): Promise<string> {
  const prepared = await branch.app.fetch(
    new Request("http://api.localhost/api/branch-handover", {
      method: "POST",
      headers: { "content-type": "application/json", [BRANCH_KEY_HEADER]: key },
      body: JSON.stringify(alice),
    })
  )
  if (!prepared.ok) return `refused ${prepared.status}`

  const { code } = (await prepared.json()) as { code: string }
  const exchanged = await trade(code)
  return exchanged.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ")
}

describe("a branch on a laptop", () => {
  // It runs with production's NODE_ENV, and the project's auth may be none: the handover is its
  // auth. Guard check: in `createSixbApi` (server.ts), pass `production: false` to
  // `assertCanServeHttp`, and in `ServerAuthGuard.resolve` allow every route: the request
  // without a session reads every ticket.
  test("refuses a request without a session, under production's NODE_ENV", async () => {
    const host = await onLaptop(new InMemoryStorage(), { auth: undefined })
    const app = underProduction(() =>
      createSixbApi(new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() }))
    )

    const response = await app.fetch(
      new Request("http://api.localhost/api/objects?objectTypeId=ticket")
    )
    expect(response.status).toBe(401)
    expect((await get("/api/objects?objectTypeId=ticket")).status).toBe(401)

    // The app asks no one to sign in: the supervisor's link does, which `sixb preview --local` asks for
    // again. Guard check: answer `onThisComputer: false` in `signedOutSessionResponse`
    // (`routes/auth.ts`).
    expect(await (await get("/api/auth/session")).json()).toEqual({
      authenticated: false,
      authEnabled: false,
      branch: { name: "feature/invoices", onThisComputer: true, productionUrl: null },
    })
  })

  // Its supervisor's link works once, within a minute: the page says how to get another.
  // Guard check: say "Open the branch again from production." whatever the branch, in
  // `registerBranchHandoverRoutes` (`routes/branch-handover.ts`).
  test("says how to get another link once one is used", async () => {
    const used = await trade("used")

    expect(used.status).toBe(400)
    expect(await used.text()).toContain(
      "Run `sixb preview feature/invoices --local` in the project for another."
    )
  })

  // Guard check: return true from `fromProduction` (`routes/branch-handover.ts`).
  test("signs in only through the handover, with the key the supervisor holds", async () => {
    expect(await signedIn("x".repeat(43))).toBe("refused 401")

    // Alice's conditions hide the closed tickets from her, the one the branch made too.
    expect(await ticketIds({ cookie: await signedIn() })).toEqual(["t-1"])
  })
})

describe("a branch and the websites a browser opens", () => {
  // Guard check: in server.ts, drop `rejectDisallowedBrowserOrigin` from `onRequest`: a page on
  // any website runs a schedule as Alice, with her cookies, and opens her sockets.
  test("refuses a request a page elsewhere sends, and takes one this machine's pages send", async () => {
    const post = (origin: string) =>
      branch.app.fetch(
        new Request("http://localhost/api/schedules/nightly/runs", {
          method: "POST",
          headers: { origin, "content-type": "text/plain" },
        })
      )
    expect((await post("https://evil.example")).status).toBe(403)
    expect((await post("null")).status).toBe(403)
    // Past the origin, the request reaches the sign-in check: nobody is signed in here.
    expect((await post("http://app.localhost")).status).toBe(401)
  })

  // A page elsewhere that resolves its own name to 127.0.0.1 reaches the computer's runtime by
  // that name. Guard check: drop the `servesThisComputerOnly` refusal from `onRequest` in
  // server.ts: Alice's session reads her tickets under any name.
  test("answers this computer's names only, whoever is signed in", async () => {
    const cookie = await signedIn()
    const tickets = (name: string) =>
      branch.app.fetch(
        new Request("http://127.0.0.1/api/objects?objectTypeId=ticket", {
          headers: { host: name, cookie },
        })
      )

    expect((await tickets("rebound.evil.example")).status).toBe(403)
    expect((await tickets("192.168.1.20:5174")).status).toBe(403)
    for (const name of ["localhost:5174", "api.localhost", "127.0.0.1:5174", "[::1]:5174"]) {
      expect((await tickets(name)).status).toBe(200)
    }
  })

  // The app's pages are served beside the API, outside Elysia. Guard check: drop the
  // `servesThisComputerOnly` refusal from `startApiServer`'s `fetch` in server.ts: a page elsewhere
  // that resolves its own name to 127.0.0.1 loads the app.
  test("serves its app to this computer's names only", async () => {
    const port = await getFreePort()
    const server = new SixbServer({
      host: branch.host,
      hostname: "127.0.0.1",
      port,
      quiet: true,
      browser: createTestBrowserPolicy({ apiOrigin: `http://127.0.0.1:${port}` }),
      webApp: { fetch: () => new Response("app") },
    })
    await server.start()
    try {
      const page = (name: string) =>
        fetch(`http://127.0.0.1:${port}/tickets`, { headers: { host: name } })

      expect((await page("rebound.evil.example")).status).toBe(403)
      const local = await page(`localhost:${port}`)
      expect(local.status).toBe(200)
      expect(await local.text()).toBe("app")
    } finally {
      await server.stop()
    }
  })

  // Reproduce: drop the routes check in startApiServer; the server starts, and a route answers a
  // rebound name before the name is checked.
  test("refuses an app whose routes Bun would answer before the name is checked", async () => {
    const server = new SixbServer({
      host: branch.host,
      hostname: "127.0.0.1",
      port: await getFreePort(),
      quiet: true,
      browser: createTestBrowserPolicy({ apiOrigin: "http://127.0.0.1" }),
      webApp: {
        routes: () => ({ "/tickets": new Response("app") }),
        fetch: () => new Response("app"),
      },
    })

    const error = await server.start().catch((caught: unknown) => caught)
    expect(String(error)).toContain("serves its app through fetch only")
  })

  test("opens its sockets to this machine's pages only", async () => {
    const cookie = await signedIn()
    const port = await getFreePort()
    const server = new SixbServer({
      host: branch.host,
      hostname: "127.0.0.1",
      port,
      quiet: true,
      browser: createTestBrowserPolicy({ apiOrigin: `http://127.0.0.1:${port}` }),
    })
    await server.start()
    try {
      for (const path of ["/ws/events", "/ws/agents", "/ws/logs"]) {
        const url = `ws://127.0.0.1:${port}${path}`
        expect(await opens(url, "https://evil.example", cookie)).toBe(false)
        expect(await opens(url, "http://app.localhost", cookie)).toBe(true)
      }
    } finally {
      await server.stop()
    }
  })
})

/** Whether a socket to `url` opens for a page of `origin`: it opens, or it closes unopened. */
function opens(url: string, origin: string, cookie: string): Promise<boolean> {
  const TestWebSocket = WebSocket as unknown as new (
    url: string,
    options: { readonly headers: Record<string, string> }
  ) => WebSocket
  const ws = new TestWebSocket(url, { headers: { origin, cookie } })

  return new Promise((resolve) => {
    ws.addEventListener("open", () => {
      ws.close()
      resolve(true)
    })
    ws.addEventListener("close", () => resolve(false))
  })
}
