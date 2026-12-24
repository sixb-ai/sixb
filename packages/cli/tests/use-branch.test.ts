import { afterEach, describe, expect, test } from "bun:test"
import { stat } from "node:fs/promises"
import { join } from "node:path"
import { markBranchHere } from "../src/branch-here"
import { selectProduction } from "../src/branch-use"
import { runUse } from "../src/commands/use"
import { readConfig, resolveConfigPath, type SixbProfile, updateConfig } from "../src/profiles"
import { isolatedConfig, runCli } from "./cli-process"

// `sixb use`: where the profile's instance commands go, against a production and a branch served
// here, which hand out codes and tokens and check them. What it proves for real, production's
// handover and a branch worker included, runs in `sixb`'s `dev-on-branch.e2e.ts`.

const PRODUCTION_TOKEN = "sixb_pat_production"
const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A branch on its own origin: trades codes for tokens, answers the holder of a live one. */
function branchServer(options: { readonly answer?: () => Response | null } = {}) {
  const live = new Map<string, number>()
  const seen: { path: string; authorization: string | null }[] = []
  const signedOut: string[] = []
  let issued = 0

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const authorization = request.headers.get("authorization")
      seen.push({ path: pathname, authorization })

      const scripted = options.answer?.()
      if (scripted) return scripted

      if (pathname === "/api/branch-handover/token") {
        const { code } = (await request.json()) as { code: string }
        if (!code.startsWith("code-")) return Response.json({ error: "used" }, { status: 400 })
        issued += 1
        const token = `sixb_at_${issued}`
        const expiresAt = Date.now() + 4 * 60 * 60_000
        live.set(token, expiresAt)
        return Response.json({ token, expiresAt: new Date(expiresAt).toISOString() })
      }

      const token = authorization?.replace(/^Bearer /, "") ?? ""
      const until = live.get(token)
      if (!until || until <= Date.now()) {
        return Response.json({ error: "Unauthorized" }, { status: 401 })
      }
      if (pathname === "/api/auth/sign-out") {
        live.delete(token)
        signedOut.push(token)
        return Response.json({ success: true })
      }
      return Response.json({ id: "shop", on: "branch" })
    },
  })
  cleanups.push(async () => server.stop(true))

  return {
    origin: `http://127.0.0.1:${server.port}`,
    seen,
    signedOut,
    /** A token the branch takes until `expiresAt`, as though handed over earlier. */
    grant: (token: string, expiresAt: number) => live.set(token, expiresAt),
    /** Ends every token, as a refresh's new database does. */
    forget: () => live.clear(),
  }
}

/**
 * Production: hands Ada's sign-in a code for the branch at `origin`, or refuses as `refusal`
 * says, and answers its own instance commands.
 */
function production(origin: string, refusal?: () => Response | null | Promise<Response | null>) {
  const asked: string[] = []
  const seen: { path: string; authorization: string | null }[] = []
  let codes = 0

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const authorization = request.headers.get("authorization")
      seen.push({ path: pathname, authorization })
      if (authorization !== `Bearer ${PRODUCTION_TOKEN}`) {
        return Response.json({ error: "Unauthorized" }, { status: 401 })
      }

      if (pathname === "/api/branches/cli-sign-in") {
        const { name } = (await request.json()) as { name: string }
        asked.push(name)
        const refused = await refusal?.()
        if (refused) return refused
        codes += 1
        return Response.json({ origin, code: `code-${codes}` })
      }
      if (pathname === "/api/branches") {
        return Response.json({
          branches: [],
          unavailable: null,
          sandboxUnavailable: null,
          now: new Date().toISOString(),
        })
      }
      return Response.json({ id: "shop", on: "production" })
    },
  })
  cleanups.push(async () => server.stop(true))

  return { apiUrl: `http://127.0.0.1:${server.port}`, asked, seen }
}

/** Ada's config: her profile `shop`, signed in to production with a personal access token. */
async function profileStore(apiUrl: string, profile: Partial<SixbProfile> = {}) {
  const config = await isolatedConfig()
  cleanups.push(config.cleanup)
  const store = { env: { XDG_CONFIG_HOME: config.root } }
  await updateConfig(
    () => ({
      version: 1,
      currentProfile: "shop",
      profiles: { shop: { apiUrl, projectId: "shop", token: PRODUCTION_TOKEN, ...profile } },
    }),
    store
  )
  return { env: config.env, store }
}

const stored = async (store: { readonly env: Record<string, string> }) =>
  (await readConfig(store)).profiles.shop

/** The error `sixb` reported, as a program reads it: its last line on stderr. */
const reported = (stderr: string) => JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}")

/** Production's refusal while the branch's preview doesn't run, as production words it. */
const notRunning = () =>
  Response.json(
    { error: "[Sixb] The preview of 'feature/churn' does not run: start it first." },
    { status: 400 }
  )

const NOT_RUNNING =
  "Production would not let this computer's commands into the branch: The preview of 'feature/churn' does not run: start it first."

describe("sixb use", () => {
  test("keeps the branch and its token on the profile, its owner's alone, until production", async () => {
    const branch = branchServer()
    const { apiUrl, asked } = production(branch.origin)
    const { env, store } = await profileStore(apiUrl)

    const chose = await runCli(["use", "feature/churn", "--json"], env)
    expect(chose.exitCode, chose.stderr).toBe(0)
    expect(JSON.parse(chose.stdout)).toMatchObject({
      using: "branch",
      profile: "shop",
      branch: "feature/churn",
      reached: "origin",
      url: branch.origin,
    })
    expect(asked).toEqual(["feature/churn"])
    expect((await stored(store))?.branch).toEqual({
      name: "feature/churn",
      token: { value: "sixb_at_1", origin: branch.origin, expiresAt: expect.any(String) },
    })
    expect((await stat(resolveConfigPath(store))).mode & 0o777).toBe(0o600)

    const shown = await runCli(["use", "--json"], env)
    expect(JSON.parse(shown.stdout)).toMatchObject({ using: "branch", branch: "feature/churn" })

    // Back to production: the branch's token is signed out there, and gone from the profile.
    const back = await runCli(["use", "production", "--json"], env)
    expect(JSON.parse(back.stdout)).toEqual({ using: "production", profile: "shop" })
    expect(branch.signedOut).toEqual(["sixb_at_1"])
    expect((await stored(store))?.branch).toBeUndefined()
    expect((await stored(store))?.token).toBe(PRODUCTION_TOKEN)
  }, 15_000)

  // Guard check: drop the branch's sign-out from `logout` (`commands/auth.ts`): its token lives on
  // at the branch for up to 4 hours.
  test("signs the branch's token out with sixb logout", async () => {
    const branch = branchServer()
    const { apiUrl } = production(branch.origin)
    const { env } = await profileStore(apiUrl)
    await runCli(["use", "feature/churn"], env)

    const run = await runCli(["logout"], env)

    expect(run.exitCode, run.stderr).toBe(0)
    expect(branch.signedOut).toEqual(["sixb_at_1"])
  }, 15_000)

  // The branch refused: the profile keeps sending its commands where they went.
  test("leaves the profile as it was when production refuses, and says why", async () => {
    const branch = branchServer()
    const { apiUrl } = production(branch.origin, notRunning)
    const { env, store } = await profileStore(apiUrl)

    const run = await runCli(["use", "feature/churn"], env)

    expect(run.exitCode).toBe(3)
    expect(reported(run.stderr).error).toMatchObject({ status: 400, message: NOT_RUNNING })
    expect((await stored(store))?.branch).toBeUndefined()
  })

  test("says who may manage branches, and a branch production doesn't have", async () => {
    const branch = branchServer()
    const forbidden = production(branch.origin, () =>
      Response.json({ error: "Forbidden" }, { status: 403 })
    )
    const unknown = production(branch.origin, () =>
      Response.json(
        { error: "[Sixb] There is no branch 'feature/nope'. Open it first." },
        { status: 400 }
      )
    )

    const refused = await runCli(
      ["use", "feature/churn"],
      (await profileStore(forbidden.apiUrl)).env
    )
    const missing = await runCli(["use", "feature/nope"], (await profileStore(unknown.apiUrl)).env)

    expect(reported(refused.stderr).error.message).toBe(
      "You may not manage branches in production, so it would not let this computer's commands into the branch."
    )
    expect(reported(missing.stderr).error.message).toBe(
      "Production would not let this computer's commands into the branch: There is no branch 'feature/nope'. Open it first."
    )
  }, 15_000)

  // Guard check: title `whereView` (`commands/use.ts`) "production" again: a staging profile's
  // commands read as if they went to production.
  test("names the profile's instance when commands go back to it", async () => {
    const config = await isolatedConfig()
    cleanups.push(config.cleanup)
    const store = { env: { XDG_CONFIG_HOME: config.root } }
    await updateConfig(
      () => ({
        version: 1,
        currentProfile: "staging",
        profiles: {
          staging: { apiUrl: "http://127.0.0.1:9", projectId: "shop", token: PRODUCTION_TOKEN },
        },
      }),
      store
    )

    const back = await printed(() => runUse({ name: "production", dependencies: { store } }))
    expect(back).toContain("Commands go to staging again")

    const shown = await printed(() => runUse({ dependencies: { store } }))
    expect(shown).toContain("Commands go to staging")
    expect(shown).not.toContain("production")
  })

  test("says it keeps its choice on a profile when the environment chooses the address", async () => {
    const config = await isolatedConfig()
    cleanups.push(config.cleanup)

    const run = await runCli(["use", "feature/churn"], {
      ...config.env,
      SIXB_API_URL: "http://127.0.0.1:9",
    })

    expect(reported(run.stderr).error).toMatchObject({
      message:
        "'sixb use' keeps its choice on a profile, and SIXB_API_URL chooses where commands go here.",
      hint: "Unset SIXB_API_URL, or pass --profile <name>.",
    })
  })
})

describe("an instance command", () => {
  test("goes to production, with production's sign-in, until a branch is in use", async () => {
    const branch = branchServer()
    const { apiUrl, seen } = production(branch.origin)
    const { env } = await profileStore(apiUrl)

    const run = await runCli(["project", "show"], env)

    expect(JSON.parse(run.stdout)).toEqual({ id: "shop", on: "production" })
    expect(run.stderr).toBe("")
    expect(seen).toEqual([{ path: "/api/project", authorization: `Bearer ${PRODUCTION_TOKEN}` }])
  })

  // `--json` output is the command's alone: the branch is named on stderr.
  // Guard check: write the marker to stdout in `runInstanceCommand` (`cli.ts`): the JSON parse
  // fails.
  test("goes to the branch in use, with its token alone, and says so on stderr", async () => {
    const branch = branchServer()
    const { apiUrl } = production(branch.origin)
    const { env } = await profileStore(apiUrl)
    await runCli(["use", "feature/churn"], env)

    const run = await runCli(["project", "show"], env)

    expect(run.stderr).toBe("→ feature/churn\n")
    expect(JSON.parse(run.stdout)).toEqual({ id: "shop", on: "branch" })
    expect(branch.seen.at(-1)).toEqual({ path: "/api/project", authorization: "Bearer sixb_at_1" })
    // Production's sign-in never reaches the branch.
    expect(JSON.stringify(branch.seen)).not.toContain(PRODUCTION_TOKEN)
  }, 15_000)

  // Guard check: drop `PRODUCTION_COMMANDS` from `runInstanceCommand` (`cli.ts`): `sixb branches`
  // asks the branch for production's branches.
  test("leaves the branches to production", async () => {
    const branch = branchServer()
    const { apiUrl, seen } = production(branch.origin)
    const { env } = await profileStore(apiUrl)
    await runCli(["use", "feature/churn"], env)

    const run = await runCli(["branches", "--json"], env)

    expect(run.stderr).toBe("")
    expect(seen.at(-1)).toEqual({
      path: "/api/branches",
      authorization: `Bearer ${PRODUCTION_TOKEN}`,
    })
  }, 15_000)

  // In a project, a command with no instance named goes to its `sixb dev`, whose answers would be
  // about this computer's local data. Guard check: drop the `profile_required` refusal from
  // `runInstanceCommand` (`cli.ts`): the command reaches no production.
  test("needs a profile signed in to production for the branches", async () => {
    const config = await isolatedConfig()
    cleanups.push(config.cleanup)

    for (const command of ["branches", "preview"]) {
      const run = await runCli([command, "--json"], config.env)

      expect(run.exitCode).not.toBe(0)
      expect(reported(run.stderr).error).toMatchObject({
        code: "profile_required",
        message: "Branches run next to production, as you: no profile is signed in to it.",
      })
    }
  }, 15_000)

  // Guard check: return the origin whatever `branchRunningHere` says, in `instanceTarget`; or
  // drop the here target's token from `runInstanceCommand` (`cli.ts`): the local runtime refuses.
  test("goes to this computer's runtime while `sixb dev --branch` runs the branch here", async () => {
    const branch = branchServer()
    const local = branchServer({
      answer: () =>
        Response.json({ id: "shop", on: "this computer", branch: { name: "feature/churn" } }),
    })
    const { apiUrl, asked } = production(branch.origin)
    const { env, store } = await profileStore(apiUrl)
    // What `sixb dev --branch` says once its dev process serves: the token it signed you in with.
    const unmark = await markBranchHere(
      {
        productionApiUrl: apiUrl,
        branch: "feature/churn",
        apiOrigin: local.origin,
        token: { value: "sixb_here_1", expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
      },
      store
    )

    const chose = await runCli(["use", "feature/churn", "--json"], env)
    expect(JSON.parse(chose.stdout)).toMatchObject({ reached: "here", url: local.origin })
    expect(asked).toEqual([])

    const run = await runCli(["project", "show"], env)
    expect(run.stderr).toBe("→ feature/churn · this computer\n")
    expect(JSON.parse(run.stdout)).toMatchObject({ on: "this computer" })
    // The local runtime lets in only who its supervisor signed in: its own token, never another.
    expect(local.seen.every((request) => request.authorization === "Bearer sixb_here_1")).toBe(true)

    // `sixb dev --branch` stopped: the next command signs into the branch's origin.
    await unmark()
    const after = await runCli(["project", "show"], env)
    expect(after.stderr).toBe("→ feature/churn\n")
    expect(JSON.parse(after.stdout)).toEqual({ id: "shop", on: "branch" })
    expect(asked).toEqual(["feature/churn"])
  }, 15_000)

  // Guard check: drop `--local` from what `preview` parses (`commands/branches.ts`), or pass it no
  // `here`: Ada can't open what runs beside her once her first link is spent.
  test("opens what runs here with sixb preview --local", async () => {
    const door = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ url: "http://localhost:4100/auth/branch-handover?code=2" }),
    })
    cleanups.push(async () => door.stop(true))
    const { apiUrl, seen } = production("http://127.0.0.1:9")
    const { env, store } = await profileStore(apiUrl)
    const local = ["preview", "feature/churn", "--local", "--json"]

    const none = await runCli(local, env)
    await markBranchHere(
      {
        productionApiUrl: apiUrl,
        branch: "feature/churn",
        apiOrigin: "http://127.0.0.1:9",
        signIn: { url: `http://127.0.0.1:${door.port}/sign-in`, secret: "s3cret" },
      },
      store
    )
    const run = await runCli(local, env)

    expect(reported(none.stderr).error.message).toBe("feature/churn doesn't run on this computer.")
    expect(JSON.parse(run.stdout)).toEqual({
      name: "feature/churn",
      url: "http://localhost:4100/auth/branch-handover?code=2",
    })
    expect(seen).toEqual([])
  }, 15_000)

  // Its dev process answers a moment before `sixb dev --branch` signed `sixb use` in, and refused
  // a command then with a bare 401. Guard check: drop the starting answer from `branchFailure`.
  test("says the branch is still starting here before `sixb dev --branch` signed it in", async () => {
    const branch = branchServer()
    const local = branchServer()
    const { apiUrl } = production(branch.origin)
    const { env, store } = await profileStore(apiUrl, { branch: { name: "feature/churn" } })
    await markBranchHere(
      { productionApiUrl: apiUrl, branch: "feature/churn", apiOrigin: local.origin },
      store
    )

    const run = await runCli(["project", "show"], env)

    expect(run.exitCode).not.toBe(0)
    expect(reported(run.stderr).error).toEqual({
      code: "branch_unavailable",
      message: "feature/churn is still starting on this computer.",
      hint: "Wait until its 'sixb dev --branch' says it is ready.",
    })
  }, 15_000)

  // Guard check: return the file whatever `isRunning` says, in `branchRunningHere`.
  test("takes a file a crashed `sixb dev --branch` left for nothing", async () => {
    const branch = branchServer()
    const { apiUrl } = production(branch.origin)
    const { env, store } = await profileStore(apiUrl, { branch: { name: "feature/churn" } })
    await markBranchHere(
      { productionApiUrl: apiUrl, branch: "feature/churn", apiOrigin: "http://x" },
      store
    )
    // As though another process wrote it, one that no longer runs.
    const path = join(store.env.XDG_CONFIG_HOME, "sixb", "branches-here")
    const [file = ""] = await Array.fromAsync(new Bun.Glob("*.json").scan(path))
    const written = await Bun.file(join(path, file)).json()
    await Bun.write(join(path, file), JSON.stringify({ ...written, pid: 2 ** 22 + 1 }))

    const run = await runCli(["project", "show"], env)

    expect(JSON.parse(run.stdout)).toEqual({ id: "shop", on: "branch" })
  })

  // The number a crashed `sixb dev --branch` had went to another of Ada's processes, a plain
  // `sixb dev` on the same port say: it runs no branch, so commands go to the branch's preview.
  // Guard check: return `here` whatever `servedBranch` says, in `branchRunningHere`.
  test("goes to the branch's preview when the local API runs no such branch", async () => {
    const branch = branchServer()
    const other = branchServer({ answer: () => Response.json({ id: "shop", on: "local data" }) })
    const { apiUrl } = production(branch.origin)
    const { env, store } = await profileStore(apiUrl)
    await markBranchHere(
      { productionApiUrl: apiUrl, branch: "feature/churn", apiOrigin: other.origin },
      store
    )

    await runCli(["use", "feature/churn"], env)
    const run = await runCli(["project", "show"], env)

    expect(run.stderr).toBe("→ feature/churn\n")
    expect(JSON.parse(run.stdout)).toEqual({ id: "shop", on: "branch" })
  }, 15_000)

  test("says when this computer's `sixb dev --branch` doesn't answer yet", async () => {
    const { apiUrl } = production("http://127.0.0.1:9")
    const { env, store } = await profileStore(apiUrl)
    const unanswered = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
    const port = unanswered.port
    unanswered.stop(true)
    await markBranchHere(
      { productionApiUrl: apiUrl, branch: "feature/churn", apiOrigin: `http://127.0.0.1:${port}` },
      store
    )
    await runCli(["use", "feature/churn"], env)

    const run = await runCli(["project", "show"], env)

    expect(reported(run.stderr)).toEqual({
      error: {
        code: "branch_unavailable",
        message: `feature/churn runs on this computer, but its 'sixb dev --branch' doesn't answer at http://127.0.0.1:${port}.`,
        hint: "Wait until it says it is ready, or stop it: commands then reach the branch's preview.",
      },
    })
  }, 15_000)

  test("says a branch production no longer has is gone", async () => {
    let gone = false
    const branch = branchServer({
      answer: () => (gone ? new Response("No branch runs here.", { status: 404 }) : null),
    })
    const { apiUrl } = production(branch.origin)
    const { env } = await profileStore(apiUrl)
    await runCli(["use", "feature/churn"], env)
    gone = true

    const run = await runCli(["project", "show"], env)

    expect(reported(run.stderr)).toEqual({
      error: {
        code: "branch_unavailable",
        status: 404,
        message: "feature/churn is no longer next to production.",
        hint: "Run 'sixb branches create feature/churn' to create it again. Run 'sixb use production' to work on production meanwhile.",
      },
    })
  }, 15_000)

  // A stopped branch keeps its data, and its preview host says it isn't running: the command
  // says how to start it. Guard check: drop the "isn't running" case from `branchFailure`
  // (`branch-use.ts`): production's own sentence comes out as an HTTP error.
  test("says a branch stopped in its sandbox isn't running, and how to start it", async () => {
    let stopped = false
    const branch = branchServer({
      answer: () =>
        stopped
          ? new Response("This branch isn't running. Whoever works on it can start it.", {
              status: 503,
            })
          : null,
    })
    const { apiUrl } = production(branch.origin)
    const { env } = await profileStore(apiUrl)
    await runCli(["use", "feature/churn"], env)
    stopped = true

    const run = await runCli(["project", "show"], env)

    expect(run.exitCode).toBe(3)
    expect(reported(run.stderr)).toEqual({
      error: {
        code: "branch_unavailable",
        status: 503,
        message: "feature/churn isn't running in its sandbox.",
        hint: "Run 'sixb branches start feature/churn' to start it. Run 'sixb use production' to work on production meanwhile.",
      },
    })
  }, 15_000)

  // `--token` is a production credential: it never goes to the branch. Guard check: route by the
  // profile's branch alone in `runInstanceCommand` (`cli.ts`).
  test("goes to production with --token, whatever the profile uses", async () => {
    const branch = branchServer()
    const { apiUrl, seen } = production(branch.origin)
    const { env } = await profileStore(apiUrl)
    await runCli(["use", "feature/churn"], env)

    const run = await runCli(["project", "show", "--token", PRODUCTION_TOKEN], env)

    expect(run.stderr).toBe("")
    expect(JSON.parse(run.stdout)).toEqual({ id: "shop", on: "production" })
    expect(seen.at(-1)?.path).toBe("/api/project")
    expect(JSON.stringify(branch.seen)).not.toContain(PRODUCTION_TOKEN)
  }, 15_000)

  // A token that ends within the minute is asked for again before the command, not after it fails.
  // Guard check: use `branch.token` whatever its `expiresAt`, in `instanceTarget`.
  test("asks for a new token as the one it holds ends, and keeps one that lasts", async () => {
    const branch = branchServer()
    const { apiUrl, asked } = production(branch.origin)
    const lasting = Date.now() + 10 * 60_000
    const ending = Date.now() + 30_000
    branch.grant("sixb_at_lasting", lasting)
    branch.grant("sixb_at_ending", ending)
    const holding = (value: string, expiresAt: number) => ({
      branch: {
        name: "feature/churn",
        token: { value, origin: branch.origin, expiresAt: new Date(expiresAt).toISOString() },
      },
    })

    const kept = await profileStore(apiUrl, holding("sixb_at_lasting", lasting))
    await runCli(["project", "show"], kept.env)
    expect(asked).toEqual([])
    expect(branch.seen.at(-1)?.authorization).toBe("Bearer sixb_at_lasting")

    const renewed = await profileStore(apiUrl, holding("sixb_at_ending", ending))
    const run = await runCli(["project", "show"], renewed.env)

    expect(JSON.parse(run.stdout)).toMatchObject({ on: "branch" })
    expect(asked).toEqual(["feature/churn"])
    // Asked before the command: the branch never saw the ending token.
    expect(branch.seen.map((request) => request.authorization)).not.toContain(
      "Bearer sixb_at_ending"
    )
    expect((await stored(renewed.store))?.branch?.token?.value).toBe("sixb_at_1")
  }, 15_000)

  // A refresh of the branch makes its database anew: the token it held is refused, and the
  // command gets a new one and goes through, without a word. Guard check: drop the 401 branch
  // from `ApiClient.fetch` (`api-client.ts`).
  test("asks for a new token when the branch refuses the one it holds", async () => {
    const branch = branchServer()
    const { apiUrl, asked } = production(branch.origin)
    const { env, store } = await profileStore(apiUrl)
    await runCli(["use", "feature/churn"], env)
    branch.forget()

    const run = await runCli(["project", "show"], env)

    expect(run.stderr).toBe("→ feature/churn\n")
    expect(JSON.parse(run.stdout)).toMatchObject({ on: "branch" })
    expect(asked).toHaveLength(2)
    expect(branch.seen.slice(-3).map((request) => request.authorization)).toEqual([
      "Bearer sixb_at_1",
      null,
      "Bearer sixb_at_2",
    ])
    expect((await stored(store))?.branch?.token?.value).toBe("sixb_at_2")
  }, 15_000)

  test("says plainly that the branch is starting", async () => {
    let starting = false
    const branch = branchServer({
      answer: () =>
        starting
          ? new Response("The branch is starting. Reload in a moment.", { status: 503 })
          : null,
    })
    const { apiUrl } = production(branch.origin)
    const { env } = await profileStore(apiUrl)
    await runCli(["use", "feature/churn"], env)
    starting = true

    expect(reported((await runCli(["project", "show"], env)).stderr)).toEqual({
      error: {
        code: "branch_unavailable",
        status: 503,
        message: "feature/churn is starting in production.",
        hint: "Try again in a moment: 'sixb branches' says how it stands.",
      },
    })
  }, 15_000)

  test("says plainly why production would not sign it in again", async () => {
    const branch = branchServer()
    let refuse = false
    const { apiUrl } = production(branch.origin, () => (refuse ? notRunning() : null))
    const { env } = await profileStore(apiUrl)
    await runCli(["use", "feature/churn"], env)
    branch.forget()
    refuse = true

    const run = await runCli(["project", "show"], env)

    expect(run.exitCode).toBe(3)
    expect(reported(run.stderr).error).toMatchObject({ status: 400, message: NOT_RUNNING })
  }, 15_000)
})

describe("sixb use production, while a command signs in again", () => {
  // The new token serves nobody: it is signed out, and the command says to run again. Guard
  // check: drop the `signOutOfBranch` call from `mintBranchToken`.
  test("signs out the token it got, and saves nothing", async () => {
    const branch = branchServer()
    let store: { readonly env: Record<string, string> } | undefined
    let race = false
    // Production hands the code over just as `sixb use production` lands.
    const { apiUrl } = production(branch.origin, async () => {
      if (race && store) await selectProduction({}, { store })
      return null
    })
    const config = await profileStore(apiUrl)
    store = config.store
    await runCli(["use", "feature/churn"], config.env)
    branch.forget()
    race = true

    const run = await runCli(["project", "show"], config.env)

    expect(reported(run.stderr).error.message).toBe(
      "'sixb use' left feature/churn as this command ran."
    )
    expect(branch.signedOut).toEqual(["sixb_at_2"])
    expect((await stored(config.store))?.branch).toBeUndefined()
  }, 15_000)
})

/** What `run` printed, as a person at a terminal reads it. */
async function printed(run: () => Promise<void>): Promise<string> {
  const terminal = process.stdout.isTTY
  const write = process.stdout.write
  let output = ""
  process.stdout.isTTY = true
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += String(chunk)
    return true
  }) as typeof process.stdout.write
  try {
    await run()
  } finally {
    process.stdout.isTTY = terminal
    process.stdout.write = write
  }
  return Bun.stripANSI(output)
}
