import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { profileSessionStore, readConfig, updateConfig } from "@sixb/cli"
import { startSignInBeside } from "../src/lib/connection"

// A sign-in for a program beside `sixb`, kept in the profiles `sixb` and it share.

const cleanups: (() => unknown)[] = []
let home: string
let previousConfigHome: string | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "sixb-connection-"))
  previousConfigHome = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = home
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = previousConfigHome
  await rm(home, { recursive: true, force: true })
})

const tokens = (name: string) => ({
  accessToken: `${name}-access`,
  refreshToken: `${name}-refresh`,
  accessExpiresAt: "2099-01-01T00:00:00.000Z",
})

/** An API whose sign-in is approved already, for the project it says it is. */
function api(projectId: string) {
  const projectAsked = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { origin, pathname } = new URL(request.url)
      if (pathname === "/api/project") {
        projectAsked.resolve()
        return Response.json({ id: projectId, timeZone: "UTC", locale: "en" })
      }
      if (pathname === "/api/auth/device-authorizations/token") {
        return Response.json({ status: "approved", ...tokens("new"), expiresIn: 900 })
      }
      return Response.json({
        deviceCode: "dev.code",
        userCode: "ABCD-EFGH",
        verificationUri: `${origin}/auth/device`,
        verificationUriComplete: `${origin}/auth/device?user_code=ABCD-EFGH`,
        expiresAt: "2099-01-01T00:00:00.000Z",
        interval: 1,
      })
    },
  })
  cleanups.push(() => server.stop(true))
  return { url: `http://127.0.0.1:${server.port}`, projectAsked: projectAsked.promise }
}

describe("startSignInBeside", () => {
  // Reproduce: save without `exclusive`; the refresh then saves the tokens of the old sign-in.
  test("a new sign-in outlasts a refresh of the one it replaces", async () => {
    const { url, projectAsked } = api("acme")
    await updateConfig(() => ({
      version: 1,
      profiles: { acme: { apiUrl: url, projectId: "acme", session: tokens("old") } },
    }))
    const signIn = await startSignInBeside(url, "Acme on this Mac")

    const store = profileSessionStore("acme")
    let completed: Promise<void> | undefined
    await store.exclusive(async () => {
      completed = signIn.complete(new AbortController().signal)
      await projectAsked
      // Another config is saved again and again: long enough for a sign-in that takes no turn.
      const elsewhere = { env: { XDG_CONFIG_HOME: join(home, "elsewhere") } }
      for (let other = 0; other < 50; other++) await updateConfig((config) => config, elsewhere)
      await store.save(tokens("refreshed"))
    })
    await completed

    expect((await readConfig()).profiles.acme?.session).toMatchObject({ accessToken: "new-access" })
  })

  // Reproduce: drop assertProfileName from profileSessionStore (packages/cli/src/profiles.ts); the
  // lock's path then leaves the config's folder, and the old file there is taken for a stale lock.
  test("a project ID that is no profile name touches no file", async () => {
    const lockfile = join(home, "project", "bun.lock")
    await mkdir(join(home, "project"))
    await mkdir(join(home, "sixb", "session-x"), { recursive: true })
    await writeFile(lockfile, "{}")
    await utimes(lockfile, new Date(0), new Date(0))
    const signIn = await startSignInBeside(api("x/../../project/bun").url, "Acme on this Mac")

    const failed = await signIn
      .complete(new AbortController().signal)
      .catch((error: unknown) => error)

    expect(failed).toMatchObject({ message: expect.stringContaining("Profile names must be") })
    expect(await readFile(lockfile, "utf8")).toBe("{}")
  })
})
