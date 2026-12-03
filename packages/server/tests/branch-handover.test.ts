import { afterEach, describe, expect, jest, test } from "bun:test"
import { InMemoryStorage, SixbHost, type SixbHostOptions } from "@sixb/core"
import { createAccessTokenCredential } from "@sixb/core/internal/auth"
import {
  BRANCH_KEY_HEADER,
  branchHandoverAuth,
  branchNamespaceName,
  siteOf,
} from "@sixb/core/internal/branches"
import type { HostedBranchRecord } from "@sixb/core/storage"
import {
  BRANCH_PREVIEW_HEADERS_TIMEOUT_MS,
  BRANCH_PREVIEW_MAX_IN_FLIGHT,
} from "../src/routes/branch-preview"
import { createSixbApi, SixbServer } from "../src/server"
import { ada, cookiesOf, KEY, options, projectId, readyBranch, signIn } from "./branch-shop"
import { createTestBrowserPolicy } from "./helpers"

// Production lets Ada into a branch it runs: it asks the branch, with the branch's key, for a
// one-time code, and Ada's browser trades the code on the branch's origin for a session there.
// Production's side is here; the branch's own runs in a process on the branch, in
// `tests/on-branch/handover.branch.ts`, and as `fixtures/branch-server.ts` where production
// reaches it over HTTP.

const stops: (() => Promise<unknown>)[] = []
afterEach(async () => {
  jest.useRealTimers()
  for (const stop of stops.splice(0)) await stop()
})

/**
 * A branch production runs, served by a process on the branch: its URL, and the URL that answers
 * Ada's groups there. Stopped after the test.
 */
async function branchServer(): Promise<{ url: string; groups: string }> {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/branch-server.ts`], {
    env: { ...process.env, SIXB_BRANCH: "feature/invoices" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const kill = setTimeout(() => child.kill("SIGKILL"), 30_000)
  stops.push(async () => {
    clearTimeout(kill)
    child.kill()
    await child.exited
  })

  const reader = child.stdout.getReader()
  let printed = ""
  while (!printed.includes("\n")) {
    const { done, value } = await reader.read()
    if (done) {
      throw new Error(
        `The branch's server did not start: ${await new Response(child.stderr).text()}`
      )
    }
    printed += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  return JSON.parse(printed.slice(0, printed.indexOf("\n"))) as { url: string; groups: string }
}

/**
 * What Ada's browser does with the link production gives: it loads the page, which posts the code
 * its form holds to the branch. The answer to that post.
 */
async function followLink(url: string): Promise<Response> {
  const page = await (await fetch(url)).text()
  const action = page.match(/<form method="post" action="([^"]+)"/)?.[1]
  const code = page.match(/name="code" value="([^"]+)"/)?.[1]
  if (!action || !code) throw new Error(`Not the page that posts the code: ${page}`)

  return fetch(new URL(action, url), {
    method: "POST",
    body: new URLSearchParams({ code }),
    redirect: "manual",
  })
}

describe("a branch CLI token", () => {
  // Guard check: drop the strategy check from `startBranchBearerSession` (`auth/runtime.ts`).
  test("is made by a branch production runs only", async () => {
    const production = new SixbHost(options(new InMemoryStorage()))

    expect(
      await production.auth
        .startBranchBearerSession({ userId: ada.id, clientName: "sixb", now: new Date() })
        .catch((error: unknown) => error)
    ).toMatchObject({ message: "[Sixb] Only a branch makes branch CLI tokens." })
  })
})

describe("signing into a branch from production", () => {
  // Production's half and the branch's, end to end over HTTP: the person production names is the
  // one the branch signs in.
  test("returns a one-time URL on the branch's origin, for the person who asked", async () => {
    const branch = await branchServer()
    const branchUrl = branch.url

    const storage = new InMemoryStorage()
    const production = new SixbHost(options(storage, { source: { repository: "acme/shop" } }))
    const app = createSixbApi(
      new SixbServer({ host: production, quiet: true, browser: createTestBrowserPolicy() })
    )
    const headers = await signIn(storage)
    await storage.hostedBranches.create(readyBranch(branchUrl))

    const answer = await app.fetch(
      new Request("http://localhost/api/branches/sign-in", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "feature/invoices" }),
      })
    )
    const { url } = (await answer.json()) as { url: string }
    expect(new URL(url).origin).toBe(branchUrl)

    const signedIn = await followLink(url)
    const session = await fetch(`${branchUrl}/api/auth/session`, {
      headers: { cookie: cookiesOf(signedIn) },
    })
    expect(await session.json()).toMatchObject({
      user: { id: ada.id },
    })
  })

  // The branch's refusal is about the person: production says it rather than a status code.
  test("says why the branch did not let the person in", async () => {
    const branch = await branchServer()

    const storage = new InMemoryStorage()
    const production = new SixbHost(options(storage, { source: { repository: "acme/shop" } }))
    const app = createSixbApi(
      new SixbServer({ host: production, quiet: true, browser: createTestBrowserPolicy() })
    )
    const headers = await signIn(storage)
    await storage.hostedBranches.create({
      ...readyBranch(branch.url),
      key: "x".repeat(43),
    })

    const answer = await app.fetch(
      new Request("http://localhost/api/branches/sign-in", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "feature/invoices" }),
      })
    )
    expect(await answer.json()).toMatchObject({
      error: expect.stringContaining("Only production prepares a session here."),
    })
  })

  // The branch's code answers production's request, from production's network: a redirect it
  // gives must reach nothing there. Red check: drop `redirect: "error"` from `signIn`
  // (`branches/execution.ts`): production posts the key and Ada to the internal server.
  test("follows no redirect the branch answers with", async () => {
    const reached: Request[] = []
    const internal = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        reached.push(request)
        return Response.json({ code: "from-inside" })
      },
    })
    stops.push(async () => internal.stop(true))
    const branch = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(null, {
          status: 307,
          headers: { location: `http://127.0.0.1:${internal.port}/admin` },
        }),
    })
    stops.push(async () => branch.stop(true))

    const storage = new InMemoryStorage()
    const production = new SixbHost(options(storage, { source: { repository: "acme/shop" } }))
    const app = createSixbApi(
      new SixbServer({ host: production, quiet: true, browser: createTestBrowserPolicy() })
    )
    const headers = await signIn(storage)
    await storage.hostedBranches.create(readyBranch(`http://127.0.0.1:${branch.port}`))

    const answer = await app.fetch(
      new Request("http://localhost/api/branches/sign-in", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "feature/invoices" }),
      })
    )

    expect(reached).toHaveLength(0)
    expect(answer.ok).toBe(false)
    expect(await answer.json()).toMatchObject({
      error: expect.stringContaining("answered with a redirect, which production never follows"),
    })
  })
})

describe("signing a program into a branch from production", () => {
  /** Production and a branch it runs, Ada signed in to production as a developer and an admin. */
  async function production() {
    const branch = await branchServer()
    const branchUrl = branch.url

    const storage = new InMemoryStorage()
    const host = new SixbHost(options(storage, { source: { repository: "acme/shop" } }))
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )
    const session = await signIn(storage)
    await storage.auth.groupMemberships.upsert({
      projectId,
      userId: ada.id,
      groupId: "admins",
      source: "manual",
    })
    await storage.hostedBranches.create(readyBranch(branchUrl))

    /** Ada's personal access token, acting in `groupIds`. */
    const token = async (groupIds: readonly string[]) => {
      const pat = createAccessTokenCredential("personal")
      await storage.auth.accessTokens.create({
        id: pat.tokenId,
        projectId,
        name: "laptop",
        kind: "personal",
        subject: { type: "user", id: ada.id },
        tokenHash: pat.tokenHash,
        groupIds: [...groupIds],
        createdAt: new Date(),
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      })
      return { authorization: `Bearer ${pat.tokenValue}`, "content-type": "application/json" }
    }

    /** What the Console's Open does: production's handover, then the browser on the branch. */
    const openInBrowser = async () => {
      const answer = await app.fetch(
        new Request("http://localhost/api/branches/sign-in", {
          method: "POST",
          headers: session,
          body: JSON.stringify({ name: "feature/invoices" }),
        })
      )
      const { url } = (await answer.json()) as { url: string }
      await followLink(url)
    }

    /** What `sixb use` asks production for, with `headers`. */
    const signInCli = (headers: Record<string, string>) =>
      app.fetch(
        new Request("http://localhost/api/branches/cli-sign-in", {
          method: "POST",
          headers,
          body: JSON.stringify({ name: "feature/invoices" }),
        })
      )

    /** Ada's groups on the branch: one set, read by every session of hers there. */
    const groupsOnBranch = async () => (await (await fetch(branch.groups)).json()) as string[]

    return { branchUrl, token, openInBrowser, signInCli, groupsOnBranch }
  }

  // Production's half and the branch's, end to end over HTTP: `sixb use` asks production with
  // Ada's personal access token, and trades the code on the branch's origin. Opening the branch
  // in the Console afterwards changes nothing of what her token acts with.
  test("returns a one-time code and the branch's origin, for the person who asked", async () => {
    const { branchUrl, token, openInBrowser, signInCli, groupsOnBranch } = await production()

    const answer = await signInCli(await token(["developers", "admins"]))
    expect(answer.status).toBe(200)
    const { origin, code } = (await answer.json()) as { origin: string; code: string }
    expect(origin).toBe(branchUrl)

    const traded = await fetch(`${origin}/api/branch-handover/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, clientName: "sixb use on ada-mbp" }),
    })
    const { token: branchToken } = (await traded.json()) as { token: string }
    const session = await fetch(`${origin}/api/auth/session`, {
      headers: { authorization: `Bearer ${branchToken}` },
    })
    expect(await session.json()).toMatchObject({ authenticated: true, user: { id: ada.id } })
    expect(await groupsOnBranch()).toEqual(["admins", "developers"])

    await openInBrowser()
    expect(await groupsOnBranch()).toEqual(["admins", "developers"])
  })

  // The branch holds Ada in her groups once, for every session of hers: a token narrower than
  // her would narrow her browser's session there too. Guard check: give `signingIn`
  // (`branches/execution.ts`) the token's groups instead of refusing it: the code is handed over,
  // and the branch drops her from admins. Refuse it with a plain `Error`: it answers 400, where a
  // credential that may not act answers 403.
  test("refuses a token narrower than the person, and leaves the browser's groups whole", async () => {
    const { token, openInBrowser, signInCli, groupsOnBranch } = await production()
    await openInBrowser()
    expect(await groupsOnBranch()).toEqual(["admins", "developers"])

    const answer = await signInCli(await token(["developers"]))

    expect(answer.status).toBe(403)
    expect(await answer.json()).toMatchObject({
      error:
        "[Sixb] Signing into a branch needs a token that acts with all your groups: this one is limited to developers. Sign in again with `sixb login`.",
    })
    expect(await groupsOnBranch()).toEqual(["admins", "developers"])
  })

  // One runtime per branch: while a computer runs it, nothing answers on its origin.
  test("is refused, naming whose computer runs the branch", async () => {
    const storage = new InMemoryStorage()
    const production = new SixbHost(options(storage, { source: { repository: "acme/shop" } }))
    const app = createSixbApi(
      new SixbServer({ host: production, quiet: true, browser: createTestBrowserPolicy() })
    )
    const headers = await signIn(storage)
    const at = new Date()
    await storage.hostedBranches.create({
      ...readyBranch("http://127.0.0.1:1"),
      attachment: {
        id: "att_1",
        secretHash: "0".repeat(64),
        userId: ada.id,
        machine: "ada-mbp",
        attachedAt: at,
        expiresAt: new Date(at.getTime() + 60_000),
        revokedAt: null,
      },
    })

    const answer = await app.fetch(
      new Request("http://localhost/api/branches/cli-sign-in", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "feature/invoices" }),
      })
    )
    expect(answer.status).toBe(409)
    expect(await answer.json()).toMatchObject({
      code: "branch.attached",
      error: expect.stringContaining("ada-mbp"),
    })
  })
})

describe("a branch's project info", () => {
  test("says nothing of branches in production", async () => {
    const production = createSixbApi(
      new SixbServer({
        host: new SixbHost(options(new InMemoryStorage())),
        quiet: true,
        browser: createTestBrowserPolicy(),
      })
    )
    const project = await (
      await production.fetch(new Request("http://localhost/api/project"))
    ).json()
    expect(project).not.toHaveProperty("branch")
  })
})

describe("a branch's server", () => {
  // Its API sees plain http from the front: the public origin says https.
  // Guard check: drop `secure` from `branchHandoverAuth`.
  test("sends its cookies Secure when people reach it over https", () => {
    const auth = branchHandoverAuth(
      { id: "test", kind: "dev" },
      "https://feature-x.shop-preview.dev"
    )
    expect("cookies" in auth ? auth.cookies : undefined).toMatchObject({
      secure: true,
      cookieDomain: undefined,
    })
    const local = branchHandoverAuth({ id: "test", kind: "dev" }, "http://127.0.0.1:20000")
    // Production's NODE_ENV runs the branch: over plain http, a Secure cookie never comes back.
    expect("cookies" in local ? local.cookies?.secure : undefined).toBe(false)
  })
})

describe("a branch's preview host", () => {
  /**
   * Production with `preview.shop.test` as its preview domain, and a branch answering through
   * `fetch`. `call` asks production for a host under the preview domain.
   */
  async function previewLab(
    fetchBranch: (
      request: Request,
      server: Bun.Server<undefined>
    ) => Response | Promise<Response> | undefined,
    branch: Partial<Pick<HostedBranchRecord, "wanted" | "state" | "attachment" | "copyError">> = {},
    websocket?: Bun.WebSocketHandler<undefined>
  ) {
    const fake = Bun.serve<undefined>({
      port: 0,
      fetch: fetchBranch,
      ...(websocket ? { websocket } : {}),
    } as never)
    stops.push(async () => fake.stop(true))

    const storage = new InMemoryStorage()
    const production = new SixbHost(
      options(storage, { source: { repository: "acme/shop", previewDomain: "preview.shop.test" } })
    )
    const server = new SixbServer({
      host: production,
      quiet: true,
      port: 0,
      hostname: "127.0.0.1",
      browser: createTestBrowserPolicy(),
    })
    await server.start()
    stops.push(() => server.stop({ timeoutMs: 0 }))
    await storage.hostedBranches.create({
      ...readyBranch(`http://127.0.0.1:${fake.port}`),
      ...branch,
    })
    await storage.auth.users.create({
      projectId,
      id: ada.id,
      email: ada.email,
      displayName: ada.displayName,
    })

    const namespace = branchNamespaceName("feature/invoices")
    const origin = `http://127.0.0.1:${server.getPort()}`
    const call = (host: string, path = "/", init: RequestInit = {}) =>
      fetch(`${origin}${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), host },
      })
    return { call, namespace, origin, branchHost: `${namespace}.preview.shop.test` }
  }

  // Guard check: return null from `BranchPreview.fetch` (`routes/branch-preview.ts`).
  test("forwards a branch's host to the branch, without production's key", async () => {
    const seen: { readonly path: string; readonly key: string | null }[] = []
    const { call, branchHost } = await previewLab((request) => {
      const url = new URL(request.url)
      seen.push({ path: url.pathname + url.search, key: request.headers.get(BRANCH_KEY_HEADER) })
      return new Response("from the branch")
    })

    const answer = await call(branchHost, "/invoices?page=2", {
      headers: { [BRANCH_KEY_HEADER]: "forged" },
    })

    expect(await answer.text()).toBe("from the branch")
    expect(seen).toEqual([{ path: "/invoices?page=2", key: null }])
  })

  // Nothing under the preview domain is production's, whatever its shape. Guard check: return
  // null for "other" in `BranchPreview.fetch`.
  test("answers 404 for any other host under the preview domain, never production", async () => {
    const { call, namespace } = await previewLab(() => new Response("from the branch"))

    for (const host of [
      "preview.shop.test",
      `a.${namespace}.preview.shop.test`,
      "unknown.preview.shop.test",
    ]) {
      const answer = await call(host, "/api/project")
      expect({ host, status: answer.status }).toEqual({ host, status: 404 })
    }
    expect(await (await call(`${namespace}.preview.shop.test.`)).text()).toBe("from the branch")
  })

  test("says a branch that is starting is starting", async () => {
    const { call, branchHost } = await previewLab(() => new Response("from the branch"), {
      state: "starting",
    })

    const answer = await call(branchHost)
    expect(answer.status).toBe(503)
    expect(await answer.text()).toContain("starting")
  })

  // A stop was just asked for: its sandbox still serves until its worker stops it, and nobody
  // reaches it meanwhile. Guard check: drop the `notRunning` answer from `BranchPreview.forward`
  // (`routes/branch-preview.ts`): the branch's sandbox answers.
  test("says a branch that isn't running isn't, and serves nothing", async () => {
    const seen: string[] = []
    const { call, branchHost } = await previewLab(
      (request) => {
        seen.push(request.url)
        return new Response("from the branch")
      },
      { wanted: "stopped" }
    )

    const answer = await call(branchHost)

    expect(answer.status).toBe(503)
    expect(await answer.text()).toBe("This branch isn't running. Whoever works on it can start it.")
    expect(seen).toEqual([])
  })

  // Its copy failed, so nothing starts until someone asks for another: "starting" would never end.
  // Guard check: drop the `copyFailed` answer from `BranchPreview.forward`.
  test("says a started branch whose copy failed can't start, and serves nothing", async () => {
    const { call, branchHost } = await previewLab(() => new Response("from the branch"), {
      state: "starting",
      copyError: "The lake could not be branched.",
    })

    const answer = await call(branchHost)

    expect(answer.status).toBe(503)
    expect(await answer.text()).toBe(
      "This branch's copy of production's data failed. Whoever works on it can try again from production."
    )
  })

  // One runtime per branch: while Ada's machine runs it, its preview has nothing to serve, whether
  // its sandbox was started or not; only a started one comes back here after. Guard checks: drop
  // the `liveAttachment` answer from `BranchPreview.forward`; read the lease only of a branch
  // wanted running there: the stopped one says it isn't running, though Ada's computer runs it;
  // say it comes back whatever is wanted, in `onTheirMachine`: the stopped one promises a preview
  // nobody started.
  test("says a branch someone's machine runs is on their computer, and serves nothing", async () => {
    for (const [wanted, said] of [
      ["running", "This branch is running on Ada's computer. It comes back here when they stop."],
      ["stopped", "This branch is running on Ada's computer."],
    ] as const) {
      const seen: string[] = []
      const { call, branchHost } = await previewLab(
        (request) => {
          seen.push(request.url)
          return new Response("from the branch")
        },
        {
          wanted,
          attachment: {
            id: "att_1",
            secretHash: "s".repeat(64),
            userId: "usr_ada",
            machine: "ada-laptop",
            attachedAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
            revokedAt: null,
          },
        }
      )

      const answer = await call(branchHost)

      expect({ wanted, status: answer.status, said: await answer.text() }).toEqual({
        wanted,
        status: 503,
        said,
      })
      expect(seen).toEqual([])
    }
  })

  // Branch code answers these, so branches share a bounded number of production's connections.
  // Guard check: return a slot from `acquire` whatever `inFlight` is.
  test("holds at most 64 requests for branches at once", async () => {
    const held: (() => void)[] = []
    let full!: () => void
    const allHeld = new Promise<void>((resolve) => {
      full = resolve
    })
    let holding = true
    const { call, branchHost } = await previewLab((): Response | Promise<Response> => {
      if (!holding) return new Response("now")
      return new Promise<Response>((resolve) => {
        held.push(() => resolve(new Response("late")))
        if (held.length === BRANCH_PREVIEW_MAX_IN_FLIGHT) full()
      })
    })

    const waiting = Array.from({ length: BRANCH_PREVIEW_MAX_IN_FLIGHT }, () => call(branchHost))
    await allHeld

    expect((await call(branchHost)).status).toBe(503)
    holding = false
    for (const release of held) release()
    await Promise.all(waiting.map(async (answer) => (await answer).text()))
    expect((await call(branchHost)).status).toBe(200)
  })

  // Guard check: drop the headers timer from `BranchPreview.forward`.
  test("gives a branch 30 s to start answering", async () => {
    let asked!: () => void
    const reached = new Promise<void>((resolve) => {
      asked = resolve
    })
    const { call, branchHost } = await previewLab(() => {
      asked()
      return new Promise<Response>(() => {})
    })
    jest.useFakeTimers()

    const answer = call(branchHost)
    await reached
    jest.advanceTimersByTime(BRANCH_PREVIEW_HEADERS_TIMEOUT_MS)

    expect((await answer).status).toBe(504)
  })

  // Agent streaming, live artifacts and logs reach the branch through its socket. Guard check:
  // drop the upgrade from `BranchPreview.forward`.
  test("forwards a branch page's WebSocket to the branch", async () => {
    const { origin, branchHost } = await previewLab(
      (request, server) =>
        server.upgrade(request) ? undefined : new Response("no", { status: 400 }),
      {},
      {
        message: (ws, message) => {
          ws.send(`branch: ${message}`)
        },
      }
    )

    const socket = new WebSocket(`${origin.replace("http", "ws")}/ws/agents`, {
      headers: { host: branchHost },
    } as never)
    const reply = new Promise<string>((resolve, reject) => {
      socket.addEventListener("message", (event) => resolve(String(event.data)))
      socket.addEventListener("error", () => reject(new Error("socket failed")))
    })
    socket.addEventListener("open", () => socket.send("hello"))

    expect(await reply).toBe("branch: hello")
    socket.close()
  })

  // A branch's sockets authenticate as its pages do, by their session cookie, and its API checks
  // their origin. Guard check: open the upstream socket without `socket.handshake`
  // (`routes/branch-preview.ts`): the branch sees no cookie, and answers 401.
  test("passes a page's cookie, origin and subprotocol on to the branch, never the key", async () => {
    const seen: Record<string, string | null>[] = []
    const { origin, branchHost } = await previewLab(
      (request, server) => {
        seen.push({
          cookie: request.headers.get("cookie"),
          origin: request.headers.get("origin"),
          key: request.headers.get(BRANCH_KEY_HEADER),
          protocol: request.headers.get("sec-websocket-protocol"),
        })
        return server.upgrade(request, {
          headers: { "sec-websocket-protocol": "sixb.v1" },
          data: undefined,
        })
          ? undefined
          : new Response("no", { status: 400 })
      },
      {},
      {
        open: (ws) => {
          ws.send("open")
        },
        message: () => undefined,
      }
    )

    const socket = new WebSocket(`${origin.replace("http", "ws")}/ws/events`, {
      headers: {
        host: branchHost,
        cookie: "sixb_session_app=ada",
        origin: `https://${branchHost}`,
        [BRANCH_KEY_HEADER]: KEY,
      },
      protocols: ["sixb.v1"],
    } as never)
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("message", () => resolve())
      socket.addEventListener("error", () => reject(new Error("socket failed")))
    })
    socket.close()

    expect(seen).toEqual([
      {
        cookie: "sixb_session_app=ada",
        origin: `https://${branchHost}`,
        key: null,
        protocol: "sixb.v1",
      },
    ])
  })
})

describe("a preview domain", () => {
  // A branch's pages on production's site would get its SameSite cookies, and could set its CSRF
  // cookie. Guard check: return early from `assertPreviewSiteApart` (`branches/preview.ts`).
  test("is refused on production's site: its cookies' domain, its API's or its app's", () => {
    const storage = new InMemoryStorage()
    const withPreview = (previewDomain: string, auth?: SixbHostOptions["auth"]) =>
      new SixbHost(
        options(storage, {
          source: { repository: "acme/shop", previewDomain },
          ...(auth ? { auth } : {}),
        })
      )

    expect(() =>
      withPreview("preview.shop.test", {
        strategy: { id: "test", kind: "dev" },
        cookies: { cookieDomain: "app.shop.test" },
      })
    ).toThrow("same site as production's cookieDomain")

    const production = withPreview("preview.shop.test")
    expect(
      () =>
        new SixbServer({
          host: production,
          quiet: true,
          browser: createTestBrowserPolicy({
            apiOrigin: "https://api.elsewhere.test",
            appOrigin: "https://app.shop.test",
          }),
        })
    ).toThrow("same site as production's app ('app.shop.test')")

    const apart = withPreview("shop-preview.test")
    expect(
      () =>
        new SixbServer({
          host: apart,
          quiet: true,
          browser: createTestBrowserPolicy({
            apiOrigin: "https://api.shop.test",
            appOrigin: "https://app.shop.test",
          }),
        })
    ).not.toThrow()
  })

  // Each subdomain of a suffix on the Public Suffix List is a site of its own.
  test("names the site of a host as browsers do", () => {
    expect(siteOf("app.shop.dev")).toBe("shop.dev")
    expect(siteOf("feature-x.shop-preview.dev")).toBe("shop-preview.dev")
    expect(siteOf("feature-x.vercel.app")).toBe("feature-x.vercel.app")
    expect(siteOf("app.shop.co.uk")).toBe("shop.co.uk")
  })
})
