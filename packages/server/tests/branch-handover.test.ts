import { afterEach, describe, expect, test } from "bun:test"
import { InMemoryStorage, SixbHost, type SixbHostOptions } from "@sixb/core"
import { createAccessTokenCredential } from "@sixb/core/internal/auth"
import { branchHandoverAuth, siteOf } from "@sixb/core/internal/branches"
import { createSixbApi, SixbServer } from "../src/server"
import {
  ada,
  cookiesOf,
  deployedBranch,
  options,
  PREVIEW_DOMAIN,
  PREVIEW_ORIGIN,
  projectId,
  signIn,
} from "./branch-shop"
import { createTestBrowserPolicy } from "./helpers"

// Production lets Ada into a branch's deployed preview: it asks the preview, with the branch's key,
// for a one-time code, and Ada's browser trades the code on the preview's origin for a session there.
// Production's side is here; the branch's own runs in a process on the branch, in
// `tests/on-branch/handover.branch.ts`, and as `fixtures/branch-server.ts` where production
// reaches it over HTTP.

const stops: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

/**
 * A branch's preview, served by a process on the branch: its URL, and the URL that answers
 * Ada's groups there. Stopped after the test.
 */
async function branchServer(): Promise<{ url: string; groups: string }> {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/branch-server.ts`], {
    env: {
      ...process.env,
      SIXB_BRANCH: "feature/invoices",
      SIXB_BRANCH_COPY: "feature/invoices@1a2b3c4d",
    },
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
 * Serves the preview's origin, which resolves nowhere here, from `url`: this process's requests for
 * it go there, as a wildcard DNS record and a reverse proxy send them. Until the test ends.
 */
function servePreviewFrom(url: string): void {
  const real = globalThis.fetch
  const routed = (...[input, init]: Parameters<typeof fetch>) => {
    const target = new URL(input instanceof Request ? input.url : String(input))
    if (target.origin !== PREVIEW_ORIGIN) return real(input, init)
    return real(new URL(target.pathname + target.search, url), init)
  }
  globalThis.fetch = Object.assign(routed, real)
  stops.push(async () => {
    globalThis.fetch = real
  })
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
  test("is made by a branch only", async () => {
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
  test("returns a one-time URL on the preview's origin, for the person who asked", async () => {
    servePreviewFrom((await branchServer()).url)

    const storage = new InMemoryStorage()
    const production = new SixbHost(options(storage, { previewDomain: PREVIEW_DOMAIN }))
    const app = createSixbApi(
      new SixbServer({ host: production, quiet: true, browser: createTestBrowserPolicy() })
    )
    const headers = await signIn(storage)
    await storage.hostedBranches.create(deployedBranch())

    const answer = await app.fetch(
      new Request("http://localhost/api/branches/sign-in", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "feature/invoices" }),
      })
    )
    const { url } = (await answer.json()) as { url: string }
    expect(new URL(url).origin).toBe(PREVIEW_ORIGIN)

    const signedIn = await followLink(url)
    const session = await fetch(`${PREVIEW_ORIGIN}/api/auth/session`, {
      headers: { cookie: cookiesOf(signedIn) },
    })
    expect(await session.json()).toMatchObject({
      user: { id: ada.id },
    })
  })

  // The branch's refusal is about the person: production says it rather than a status code.
  test("says why the branch did not let the person in", async () => {
    servePreviewFrom((await branchServer()).url)

    const storage = new InMemoryStorage()
    const production = new SixbHost(options(storage, { previewDomain: PREVIEW_DOMAIN }))
    const app = createSixbApi(
      new SixbServer({ host: production, quiet: true, browser: createTestBrowserPolicy() })
    )
    const headers = await signIn(storage)
    await storage.hostedBranches.create(deployedBranch({ key: "x".repeat(43) }))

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
  // gives must reach nothing there. Red check: drop `redirect: "error"` from `handOver`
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
    const production = new SixbHost(options(storage, { previewDomain: PREVIEW_DOMAIN }))
    const app = createSixbApi(
      new SixbServer({ host: production, quiet: true, browser: createTestBrowserPolicy() })
    )
    const headers = await signIn(storage)
    await storage.hostedBranches.create(deployedBranch())
    servePreviewFrom(`http://127.0.0.1:${branch.port}`)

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
  /** Production and a branch's preview, Ada signed in to production as a developer and an admin. */
  async function production() {
    const branch = await branchServer()
    servePreviewFrom(branch.url)

    const storage = new InMemoryStorage()
    const host = new SixbHost(options(storage, { previewDomain: PREVIEW_DOMAIN }))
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
    await storage.hostedBranches.create(deployedBranch())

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

    return { token, openInBrowser, signInCli, groupsOnBranch }
  }

  // Production's half and the branch's, end to end over HTTP: `sixb use` asks production with
  // Ada's personal access token, and trades the code on the branch's origin. Opening the branch
  // in the Console afterwards changes nothing of what her token acts with.
  test("returns a one-time code and the preview's origin, for the person who asked", async () => {
    const { token, openInBrowser, signInCli, groupsOnBranch } = await production()

    const answer = await signInCli(await token(["developers", "admins"]))
    expect(answer.status).toBe(200)
    const { origin, code } = (await answer.json()) as { origin: string; code: string }
    expect(origin).toBe(PREVIEW_ORIGIN)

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
  // her would narrow her browser's session there too. Guard check: give `signingInPerson`
  // (`branches/people.ts`) the token's groups instead of refusing it: the code is handed over,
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
  // Its API sees plain http from the reverse proxy: the public origin says https.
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

describe("a preview domain", () => {
  // A branch's pages on production's site would get its SameSite cookies, and could set its CSRF
  // cookie. Guard check: return early from `assertPreviewSiteApart` (`branches/preview.ts`); or
  // leave either domain out of `assertPreviewDomainApart` (`server.ts`).
  test("is refused on production's site: its cookies' domain, its API's or its app's", () => {
    const withPreview = (previewDomain: string, auth?: SixbHostOptions["auth"]) =>
      new SixbHost(options(new InMemoryStorage(), { previewDomain, ...(auth ? { auth } : {}) }))

    expect(() =>
      withPreview("preview.shop.test", {
        strategy: { id: "test", kind: "dev" },
        cookies: { cookieDomain: "app.shop.test" },
      })
    ).toThrow(
      "SIXB_PREVIEW_DOMAIN 'preview.shop.test' is on the same site as production's cookieDomain"
    )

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
