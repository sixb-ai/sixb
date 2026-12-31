import { afterEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync, verify } from "node:crypto"
import { inspect } from "node:util"
import { defineConnector } from "@sixb/core"
import { installationTarget } from "../src/app-auth"
import { github } from "../src/github"
import { githubApp, githubOAuth } from "../src/sandbox"

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 1024 })
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()

const CONTEXT = {
  projectId: "proj_test",
  connectorId: "github",
  signal: new AbortController().signal,
}

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

interface Call {
  readonly method: string
  readonly path: string
  readonly authorization: string | null
}

interface FakeGitHub {
  readonly calls: Call[]
  /** Installation IDs by lowercase account login. */
  readonly installed: Map<string, number>
  /** Installation IDs GitHub refuses tokens for, as after an uninstall. */
  readonly gone: Set<number>
  /** Paths that answer 401 once, as for a token GitHub revoked early. */
  readonly rejectOnce: Set<string>
  minted: number
}

/**
 * A GitHub that answers installation lookups, token grants and resource reads. Each grant is
 * `ghs_<installation>_<n>`, so a read's echoed authorization names the installation that served it.
 */
function fakeGitHub(installed: Record<string, number>): FakeGitHub {
  const state: FakeGitHub = {
    calls: [],
    installed: new Map(Object.entries(installed)),
    gone: new Set(),
    rejectOnce: new Set(),
    minted: 0,
  }

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? "GET"
      const authorization = new Headers(init?.headers).get("Authorization")
      state.calls.push({ method, path: `${url.pathname}${url.search}`, authorization })

      const lookup = url.pathname.match(/^\/(?:repos|orgs)\/([^/]+)(?:\/[^/]+)?\/installation$/)
      if (lookup) {
        expectAppJwt(authorization)
        const id = state.installed.get(lookup[1]!.toLowerCase())
        return id ? Response.json({ id }) : Response.json({ message: "Not Found" }, { status: 404 })
      }

      const grant = url.pathname.match(/^\/app\/installations\/(\d+)\/access_tokens$/)
      if (grant) {
        expectAppJwt(authorization)
        const id = Number(grant[1])
        if (state.gone.has(id)) return Response.json({ message: "Not Found" }, { status: 404 })
        return Response.json({
          token: `ghs_${id}_${++state.minted}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        })
      }

      if (url.pathname === "/installation/token" && method === "DELETE") {
        return new Response(null, { status: 204 })
      }

      if (url.pathname === "/app/installations") {
        expectAppJwt(authorization)
        return Response.json([{ id: 42, account: { login: "sixb-ai" } }], {
          headers: url.searchParams.has("page")
            ? {}
            : { link: '<https://api.github.com/app/installations?per_page=1&page=2>; rel="next"' },
        })
      }

      if (state.rejectOnce.delete(url.pathname)) {
        return Response.json({ message: "Bad credentials" }, { status: 401 })
      }

      if (url.pathname === "/installation/repositories") {
        return Response.json({ total_count: 1, repositories: [{ full_name: "client/app" }] })
      }

      // Lists answer arrays; everything else echoes the token that read it.
      const echo = { path: url.pathname, authorization }
      return Response.json(url.pathname.startsWith("/orgs/") ? [echo] : echo)
    },
    { preconnect() {} }
  ) as typeof fetch

  return state
}

function expectAppJwt(authorization: string | null): void {
  const [header, payload, signature] = (authorization ?? "").slice("Bearer ".length).split(".")
  expect(
    verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature ?? "", "base64url")
    )
  ).toBe(true)
}

function connectApp(installationId?: number) {
  const adapter = github({
    auth: {
      app: { appId: "123", privateKey: pem, ...(installationId ? { installationId } : {}) },
    },
  })
  return { adapter, client: adapter.connect(CONTEXT) }
}

/** The authorization a fake read echoed back, from an object or the first item of a page. */
async function servedBy(read: Promise<unknown>): Promise<string> {
  const result = (await read) as { authorization?: string; items?: { authorization: string }[] }
  return result.authorization ?? result.items?.[0]?.authorization ?? ""
}

describe("GitHub App without an installation ID", () => {
  test("uses the installation of each request's repository or organization", async () => {
    // Regression proof: return the first source in sourceFor; the client's reads then carry the
    // sixb-ai token.
    const github = fakeGitHub({ "sixb-ai": 42, client: 77 })
    const { client } = connectApp()
    const gh = await client

    const reads = await Promise.all([
      servedBy(gh.repo({ owner: "sixb-ai", repo: "internal" }).get()),
      servedBy(gh.repo({ owner: "Client", repo: "app" }).get()),
      servedBy(gh.repo({ owner: "client", repo: "api" }).get()),
      servedBy(gh.org("client").repos.list()),
    ])

    expect(reads[0]).toMatch(/^Bearer ghs_42_/)
    expect(reads.slice(1).every((auth) => auth.startsWith("Bearer ghs_77_"))).toBe(true)

    // One lookup and one token per account, whatever the casing or how many reads raced.
    const lookups = github.calls.filter((call) => call.path.endsWith("/installation"))
    expect(lookups.map((call) => call.path.toLowerCase()).sort()).toEqual([
      "/repos/client/app/installation",
      "/repos/sixb-ai/internal/installation",
    ])
    expect(github.minted).toBe(2)
  })

  test("refuses a request that addresses no repository or organization", async () => {
    const github = fakeGitHub({ "sixb-ai": 42 })
    const gh = await connectApp().client

    const error = await gh.users.getAuthenticated().catch((caught: unknown) => caught)

    expect(String(error)).toContain("no App installation applies")
    expect(github.calls).toEqual([])
  })

  test("names the repository the App is not installed on, and looks again on the next request", async () => {
    // Regression proof: drop the rejection handler in lookUp; the second read reuses the failed
    // lookup and never sees the new installation.
    const github = fakeGitHub({})
    const gh = await connectApp().client

    const missing = await gh
      .repo({ owner: "client", repo: "app" })
      .get()
      .catch((caught: unknown) => caught)
    expect(String(missing)).toContain("The GitHub App is not installed on client/app.")

    github.installed.set("client", 77)
    expect(await servedBy(gh.repo({ owner: "client", repo: "app" }).get())).toMatch(
      /^Bearer ghs_77_/
    )
  })

  test("finds an account's new installation after the old one is removed", async () => {
    // Regression proof: make forget() a no-op; the account stays on installation 77 and every
    // request fails at its token grant.
    const github = fakeGitHub({ client: 77 })
    const { adapter, client } = connectApp()
    const gh = await client
    const issues = gh.repo({ owner: "client", repo: "app" }).issues
    await issues.create({ title: "first" })

    github.gone.add(77)
    github.installed.set("client", 91)
    // Drops the cached token, as its expiry would, so the next request mints one.
    await adapter.disconnect?.(gh)

    // A write is not retried, so the refused grant surfaces once and the account is forgotten.
    const failed = await issues.create({ title: "second" }).catch((caught: unknown) => caught)
    expect(String(failed)).toContain("installation token request failed with 404")

    expect(await servedBy(issues.create({ title: "third" }))).toMatch(/^Bearer ghs_91_/)
  })

  test("a 401 renews only the token of the installation that served it", async () => {
    const github = fakeGitHub({ "sixb-ai": 42, client: 77 })
    const gh = await connectApp().client
    await gh.repo({ owner: "sixb-ai", repo: "internal" }).get()
    const clientToken = await servedBy(gh.repo({ owner: "client", repo: "app" }).get())

    github.rejectOnce.add("/repos/sixb-ai/internal")
    const renewed = await servedBy(gh.repo({ owner: "sixb-ai", repo: "internal" }).get())

    expect(renewed).toBe("Bearer ghs_42_3")
    expect(await servedBy(gh.repo({ owner: "client", repo: "web" }).get())).toBe(clientToken)
  })

  test("lists installations with the App's JWT and a pinned installation's repositories", async () => {
    const github = fakeGitHub({ client: 77 })
    const gh = await connectApp().client

    const first = await gh.installations.list({ pageSize: 1 })
    const second = await gh.installations.list({ pageToken: first.nextPageToken })
    expect(first.items.map((installation) => installation.id)).toEqual([42])
    expect(first.hasMore).toBe(true)
    expect(second.hasMore).toBe(false)

    const pinned = gh.installation(77)
    expect(gh.installation("77")).toBe(pinned)
    const repositories = await pinned.repositories.list()
    expect(repositories.items.map((repository) => repository.full_name)).toEqual(["client/app"])

    // A pinned client needs no lookup, even for a request that addresses no repository.
    expect(await servedBy(pinned.users.getAuthenticated())).toMatch(/^Bearer ghs_77_/)
    expect(github.calls.some((call) => call.path.endsWith("/installation"))).toBe(false)

    expect(() => gh.installation("not-a-number")).toThrow("installation ID must be a positive")
  })

  test("disconnect revokes the token of every installation it used", async () => {
    const github = fakeGitHub({ "sixb-ai": 42, client: 77 })
    const { adapter, client } = connectApp()
    const gh = await client
    await gh.repo({ owner: "sixb-ai", repo: "internal" }).get()
    await gh.repo({ owner: "client", repo: "app" }).get()

    await adapter.disconnect?.(gh)

    const revoked = github.calls.filter((call) => call.path === "/installation/token")
    expect(revoked.map((call) => call.authorization).sort()).toEqual([
      "Bearer ghs_42_1",
      "Bearer ghs_77_2",
    ])
  })
})

describe("GitHub App with an installation ID", () => {
  test("sends every request with that installation's token, without looking one up", async () => {
    const github = fakeGitHub({ client: 77 })
    const gh = await connectApp(42).client

    expect(await servedBy(gh.repo({ owner: "client", repo: "app" }).get())).toMatch(
      /^Bearer ghs_42_/
    )
    expect(await servedBy(gh.users.getAuthenticated())).toMatch(/^Bearer ghs_42_/)
    expect(github.calls.some((call) => call.path.endsWith("/installation"))).toBe(false)
  })
})

describe("installationTarget", () => {
  test("reads the account from repository and organization paths, under an Enterprise base", () => {
    const ghes = new URL("https://ghe.acme.test/api/v3/")

    expect(installationTarget("/repos/acme/web/issues?state=open", ghes)?.account).toBe("acme")
    expect(installationTarget("/api/v3/repos/acme/web/pulls?page=2", ghes)?.lookupPath).toBe(
      "repos/acme/web/installation"
    )
    expect(installationTarget("/orgs/acme/members", ghes)?.lookupPath).toBe(
      "orgs/acme/installation"
    )
    expect(installationTarget("/user/repos", ghes)).toBeUndefined()
    expect(installationTarget("/repos/acme", ghes)).toBeUndefined()
  })
})

describe("a shared githubApp()", () => {
  test("gives the connector its App and its installation, and shows neither credential", async () => {
    // Regression proof: drop registerGitHubApp from githubApp(); the connector refuses the App.
    // Register the options without installationId; the read looks an installation up.
    const fake = fakeGitHub({ client: 77 })
    const app = githubApp({ appId: "123", privateKey: pem, installationId: 42 })
    const gh = await github({ auth: { app } }).connect(CONTEXT)

    expect(await servedBy(gh.repo({ owner: "client", repo: "app" }).get())).toMatch(
      /^Bearer ghs_42_/
    )
    expect(fake.calls.some((call) => call.path.endsWith("/installation"))).toBe(false)

    const shown = inspect(app, { depth: null, showHidden: true }) + JSON.stringify(app)
    expect(shown).toContain("github-app")
    expect(shown).not.toContain("PRIVATE KEY")
    expect(shown).not.toContain("123")
  })

  test("is the only repository access a connector takes", () => {
    const accounts = defineConnector(
      "accounts",
      github({ auth: { oauth: { clientId: "Iv1.client123", clientSecret: "secret" } } })
    )
    const person = githubOAuth({ connector: accounts })

    // @ts-expect-error: a person's access is no App.
    expect(() => github({ auth: { app: person } })).toThrow("must be what githubApp() returned")
  })
})
