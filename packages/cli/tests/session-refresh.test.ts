import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { InMemoryAuthStorage } from "@sixb/core/storage"
import { login } from "../src/commands/auth"
import { profileSessionStore, readConfig, resolveProfile, updateConfig } from "../src/profiles"
import type { SixbSessionTokens } from "../src/session"
import { isolatedConfig, runCli } from "./cli-process"

const MINUTE = 60_000
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe("a sign-in shared by commands that run at once", () => {
  // Reproduce: drop `exclusive` from profileSessionStore (src/profiles.ts). Each command then
  // presents refresh-0, and the API accepts a replaced refresh token once.
  test("sixb processes refresh it once, and stay signed in", async () => {
    const api = await sessionApi()
    const { env, options } = await signedIn(api, { expiresInMs: 0 })

    const runs = await Promise.all(
      Array.from({ length: 6 }, () => runCli(["project", "show"], env))
    )

    expect(runs.map((run) => run.stderr)).toEqual(runs.map(() => ""))
    expect(runs.map((run) => JSON.parse(run.stdout))).toEqual(runs.map(() => ({ id: "acme" })))
    expect(api.refreshes()).toBe(1)

    // The tokens kept are the ones the API holds: the next refresh, past its grace window, works.
    api.advance(16 * MINUTE)
    await expireStored(options)
    expect(await runCli(["project", "show"], env)).toMatchObject({ exitCode: 0 })
  }, 20_000)

  // Reproduce: drop `renewToken` from instanceTarget's production (src/branch-use.ts).
  test("a command whose token another one's refresh retired carries on with the new one", async () => {
    const api = await sessionApi()
    const { env, options } = await signedIn(api, { expiresInMs: 10 * MINUTE })
    api.onRequest(async () => {
      const tokens = await api.refresh("refresh-0")
      if (tokens) await replaceStored(options, (session) => ({ ...session, ...tokens }))
    })

    const run = await runCli(["project", "show"], env)

    expect(run).toMatchObject({ exitCode: 0, stderr: "" })
    expect(api.refreshes()).toBe(1)
  })

  test("a session the API ended signs every command out, and is forgotten", async () => {
    const api = await sessionApi()
    const { env, options } = await signedIn(api, { expiresInMs: 10 * MINUTE })
    await api.revoke()

    const together = await Promise.all([1, 2].map(() => runCli(["project", "show"], env)))
    const later = await runCli(["project", "show"], env)

    for (const run of [...together, later]) {
      expect(JSON.parse(run.stderr).error).toMatchObject({
        code: "signed_out",
        hint: `sixb login ${api.url} --profile acme`,
      })
    }
    expect(await storedSession(options)).toBeUndefined()
  })

  // A project pins its own sixb, so one from before refreshes took turns may share the config.
  // Reproduce: clear without loading again in renewSessionAccessToken (src/session.ts).
  test("a refused refresh keeps the tokens an older sixb saved meanwhile", async () => {
    const api = await sessionApi()
    const { options } = await signedIn(api, { expiresInMs: 0 })
    api.onRefresh(async () => {
      await api.refresh("refresh-0")
      const tokens = await api.refresh("refresh-0")
      if (tokens) await replaceStored(options, (session) => ({ ...session, ...tokens }))
    })

    expect(await resolveProfile(options)).toMatchObject({ token: "access-2" })
    expect((await storedSession(options))?.refreshToken).toBe("refresh-2")
  })

  // The second refresh starts a second before the others give up, and still gets its 20 seconds: an
  // answer that comes too late has replaced the tokens, and two of those end the sign-in.
  // Reproduce: drop TURN_TIMEOUT_MS in renewSessionAccessToken (src/session.ts); each command then
  // waits out a refresh of its own. Drop the signal, and this test times out.
  test("commands give up together on an API that stopped answering", async () => {
    const api = await sessionApi()
    const { options } = await signedIn(api, { expiresInMs: 0 })
    let clock = 0
    const limits: number[] = []
    const now = spyOn(performance, "now").mockImplementation(() => clock)
    // A limit is reached as soon as the refresh arrives.
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      limits.push(ms)
      const limit = new AbortController()
      api.onRefresh(() => {
        clock += 39_000
        limit.abort(new Error("The operation timed out."))
        return new Promise(() => {})
      })
      return limit.signal
    })
    cleanups.push(
      () => now.mockRestore(),
      () => timeout.mockRestore()
    )

    const failed = await Promise.all(
      Array.from({ length: 6 }, () => resolveProfile(options).catch((error: unknown) => error))
    )

    expect(failed).toEqual(failed.map(() => expect.objectContaining({ apiUrl: api.url })))
    expect(limits).toEqual([20_000, 20_000])
    expect((await storedSession(options))?.refreshToken).toBe("refresh-0")
  })

  // Commands that keep coming can go before one that waits, since turns are in no order.
  // Reproduce: drop TURN_TIMEOUT_MS from store.exclusive in renewSessionAccessToken
  // (src/session.ts); the command then waits for as long as the lock is held.
  test("a command whose turn doesn't come gives up", async () => {
    const api = await sessionApi()
    const { options } = await signedIn(api, { expiresInMs: 0 })

    const failed = await profileSessionStore("acme", options).exclusive(async () => {
      let clock = 0
      const now = spyOn(performance, "now").mockImplementation(() => (clock += 10_000))
      cleanups.push(() => now.mockRestore())
      return resolveProfile(options).catch((error: unknown) => error)
    })

    expect(failed).toMatchObject({ message: expect.stringContaining("waiting too long") })
    expect(api.refreshes()).toBe(0)
    expect((await storedSession(options))?.refreshToken).toBe("refresh-0")
  })

  // Reproduce: save without `exclusive` in login (src/commands/auth.ts); the refresh then saves the
  // tokens of the sign-in that was replaced.
  test("a new sign-in outlasts a refresh of the one it replaces", async () => {
    const asked = Promise.withResolvers<void>()
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        asked.resolve()
        return Response.json({ id: "acme" })
      },
    })
    cleanups.push(() => server.stop(true))
    const url = `http://127.0.0.1:${server.port}`
    const { options } = await signedIn({ url }, { expiresInMs: 0 })
    const { XDG_CONFIG_HOME } = process.env
    process.env.XDG_CONFIG_HOME = options.env.XDG_CONFIG_HOME
    const output = spyOn(process.stdout, "write").mockImplementation(() => true)
    cleanups.push(
      () => output.mockRestore(),
      () => {
        if (XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME
        else process.env.XDG_CONFIG_HOME = XDG_CONFIG_HOME
      }
    )

    const store = profileSessionStore("acme")
    let signingIn: Promise<void> | undefined
    await store.exclusive(async () => {
      signingIn = login([url, "--profile", "acme", "--json"])
      await asked.promise
      // Another config is saved again and again: long enough for a login that takes no turn.
      const elsewhere = { env: { XDG_CONFIG_HOME: join(options.env.XDG_CONFIG_HOME, "elsewhere") } }
      for (let other = 0; other < 50; other++) await updateConfig((config) => config, elsewhere)
      await store.save({
        accessToken: "access-1",
        refreshToken: "refresh-1",
        accessExpiresAt: new Date(Date.now() + 15 * MINUTE).toISOString(),
      })
    })
    await signingIn

    expect((await readConfig()).profiles.acme).toEqual({ apiUrl: url, projectId: "acme" })
  })

  // Reproduce: drop `signed_out` from answer (src/branches.ts).
  test("a branch command says the sign-in ended, and how to sign in", async () => {
    const api = await sessionApi()
    const { env } = await signedIn(api, { expiresInMs: 10 * MINUTE })
    await api.revoke()

    const run = await runCli(["branches", "--json"], env)

    expect(JSON.parse(run.stderr).error).toMatchObject({
      code: "signed_out",
      hint: `sixb login ${api.url} --profile acme`,
    })
  })

  test("a refresh the API doesn't answer leaves the sign-in, and the next command, alone", async () => {
    const api = await sessionApi()
    const { options } = await signedIn(api, { expiresInMs: 0 })
    api.onRefresh(() => {
      throw new Error("The API restarts.")
    })
    const failed = await resolveProfile(options).catch((error: unknown) => error)
    expect(failed).toMatchObject({ name: "ProfileUnansweredError" })

    expect(await resolveProfile(options)).toMatchObject({ tokenSource: "session" })
  })
})

/** An API whose sessions are core's own, so refresh tokens rotate and are refused as in production. */
async function sessionApi() {
  const storage = new InMemoryAuthStorage()
  let offsetMs = 0
  let refreshes = 0
  let generation = 0
  let beforeRequest: (() => unknown) | undefined
  let beforeRefresh: (() => unknown) | undefined
  const now = () => new Date(Date.now() + offsetMs)
  const session = { projectId: "acme", id: "ses_cli" }

  await storage.sessions.create({
    ...session,
    userId: "usr_1",
    strategyId: "device",
    tokenHash: hash("access-0"),
    createdAt: now(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * MINUTE),
    bearer: {
      clientName: "sixb CLI",
      accessExpiresAt: new Date(Date.now() + 15 * MINUTE),
      refreshTokenHash: hash("refresh-0"),
    },
  })

  const refresh = async (refreshToken: string) => {
    refreshes += 1
    generation += 1
    const next = generation
    const rotated = await storage.sessions.rotateRefreshToken({
      ...session,
      refreshTokenHash: hash(refreshToken),
      now: now(),
      reuseGraceMs: MINUTE,
      next: {
        tokenHash: hash(`access-${next}`),
        accessExpiresAt: new Date(now().getTime() + 15 * MINUTE),
        refreshTokenHash: hash(`refresh-${next}`),
        expiresAt: new Date(now().getTime() + 30 * 24 * 60 * MINUTE),
      },
    })
    if (rotated.status !== "rotated") return null
    return { accessToken: `access-${next}`, refreshToken: `refresh-${next}`, expiresIn: 900 }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    error: () => new Response("Down", { status: 500 }),
    async fetch(request) {
      if (new URL(request.url).pathname === "/api/auth/refresh") {
        const { refreshToken } = (await request.json()) as { refreshToken: string }
        const before = beforeRefresh
        beforeRefresh = undefined
        await before?.()
        const tokens = await refresh(refreshToken)
        return tokens
          ? Response.json(tokens)
          : Response.json({ error: "Invalid refresh token" }, { status: 401 })
      }
      const before = beforeRequest
      beforeRequest = undefined
      await before?.()
      const token = request.headers.get("authorization")?.replace("Bearer ", "") ?? ""
      const live = await storage.sessions.findValidByAccessTokenHash({
        ...session,
        tokenHash: hash(token),
        now: now(),
      })
      return live
        ? Response.json({ id: "acme" })
        : Response.json({ error: "Authentication required" }, { status: 401 })
    },
  })
  cleanups.push(() => server.stop(true))

  return {
    url: `http://127.0.0.1:${server.port}`,
    refresh,
    /** Runs `work` once, as the next request arrives; `onRefresh`, as the next refresh does. */
    onRequest: (work: () => unknown) => {
      beforeRequest = work
    },
    onRefresh: (work: () => unknown) => {
      beforeRefresh = work
    },
    refreshes: () => refreshes,
    revoke: () => storage.sessions.revoke({ ...session, revokedAt: now() }),
    advance: (ms: number) => {
      offsetMs += ms
    },
  }
}

/** A config whose current profile holds the API's first tokens. */
async function signedIn(api: { readonly url: string }, input: { readonly expiresInMs: number }) {
  const { root, env, cleanup } = await isolatedConfig()
  cleanups.push(cleanup)
  const options = { env: { XDG_CONFIG_HOME: root } }
  await updateConfig(
    () => ({
      version: 1,
      currentProfile: "acme",
      profiles: {
        acme: {
          apiUrl: api.url,
          projectId: "acme",
          session: {
            accessToken: "access-0",
            refreshToken: "refresh-0",
            accessExpiresAt: new Date(Date.now() + input.expiresInMs).toISOString(),
          },
        },
      },
    }),
    options
  )
  return { env, options }
}

async function storedSession(options: { readonly env: Record<string, string> }) {
  return (await readConfig(options)).profiles.acme?.session
}

async function replaceStored(
  options: { readonly env: Record<string, string> },
  change: (session: SixbSessionTokens) => SixbSessionTokens
) {
  await updateConfig((config) => {
    const acme = config.profiles.acme
    if (!acme?.session) throw new Error("The profile is signed out.")
    return { ...config, profiles: { acme: { ...acme, session: change(acme.session) } } }
  }, options)
}

function expireStored(options: { readonly env: Record<string, string> }) {
  return replaceStored(options, (session) => ({
    ...session,
    accessExpiresAt: new Date(0).toISOString(),
  }))
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}
