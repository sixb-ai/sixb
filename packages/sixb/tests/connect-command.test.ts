import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { FAST_CLI_TIMEOUT_MS, runCliToCompletion } from "./shared/cli-process"

// `sixb connect` against a fake API: what a supervisor reads of it is its exit code and JSON lines.

const CLI = resolve(import.meta.dir, "..", "src", "index.ts")
const cleanups: (() => Promise<unknown> | unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function project() {
  const sessions: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      const path = new URL(request.url).pathname
      if (path === "/ws/agents") {
        return server.upgrade(request) ? undefined : new Response(null, { status: 426 })
      }
      if (path === "/api/project") {
        return Response.json({ id: "acme", timeZone: "UTC", locale: "en" })
      }
      if (path === "/api/auth/session") {
        return Response.json({ authenticated: false, authEnabled: false })
      }
      if (path.startsWith("/api/agent-computers/sessions/")) {
        sessions.push(request.method)
        if (request.method === "DELETE") return new Response(null, { status: 204 })
        return Response.json({ expiresAt: "2026-10-31T09:01:00.000Z", waiting: [] })
      }
      return new Response("not found", { status: 404 })
    },
    websocket: { message() {} },
  })
  cleanups.push(() => server.stop(true))

  const root = await realpath(await mkdtemp(join(tmpdir(), "sixb-connect-command-")))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const notes = join(root, "notes")
  await mkdir(notes)
  return {
    notes,
    root,
    sessions,
    allowedFile: join(root, "sixb", "allowed-folders.json"),
    env: {
      XDG_CONFIG_HOME: root,
      SIXB_API_URL: `http://127.0.0.1:${server.port}`,
      SIXB_API_TOKEN: "sixb_pat_test.secret",
      SIXB_API_PUBLIC_ORIGIN: undefined,
      SIXB_PROFILE: undefined,
    },
  }
}

describe("sixb connect", () => {
  // Guard proof: answer "session-ended" for whatever resolveProfile throws, in connect; a service
  // manager starting this before the network is up is told the person's sign-in ended, and stops
  // restarting it.
  test("says so when its sign-in couldn't be refreshed for want of an answer", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("Bad gateway", { status: 502 }),
    })
    cleanups.push(() => server.stop(true))
    const root = await realpath(await mkdtemp(join(tmpdir(), "sixb-connect-command-")))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const apiUrl = `http://127.0.0.1:${server.port}`
    await Bun.write(
      join(root, "sixb", "config.json"),
      JSON.stringify({
        version: 1,
        currentProfile: "acme",
        profiles: {
          acme: {
            apiUrl,
            projectId: "acme",
            session: {
              accessToken: "sixb_at_test.old",
              refreshToken: "sixb_rt_test.old",
              accessExpiresAt: "2020-01-01T00:00:00.000Z",
            },
          },
        },
      })
    )
    const result = await runCliToCompletion({
      cmd: [process.execPath, CLI, "connect"],
      cwd: root,
      env: {
        XDG_CONFIG_HOME: root,
        SIXB_API_URL: undefined,
        SIXB_API_TOKEN: undefined,
        SIXB_API_PUBLIC_ORIGIN: undefined,
        SIXB_PROFILE: undefined,
        SIXB_RUN_ID: undefined,
      },
      stdin: "",
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.stdout + result.stderr).toContain(`isn't answering at ${apiUrl}`)
    expect(result.exitCode).toBe(1)
  })

  // Guard proof: drop the check on `interactive` from allowFolders; a service manager's restart
  // allows whatever folder its command line names, with nobody asked.
  test("refuses a folder nobody allowed, when nobody can be asked", async () => {
    const { notes, env, root, sessions, allowedFile } = await project()
    const result = await runCliToCompletion({
      cmd: [process.execPath, CLI, "connect", notes],
      cwd: root,
      env,
      stdin: "",
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("isn't allowed for acme yet")
    expect(sessions).toEqual([])
    expect(await Bun.file(allowedFile).exists()).toBe(false)
  })

  // Guard proof: read every project's folders in allowFolders; connecting to a new project goes
  // straight to running messages from it in a folder chosen for another.
  test("asks again for a folder allowed only for another project", async () => {
    const { notes, env, root, sessions, allowedFile } = await project()
    await mkdir(join(root, "sixb"), { recursive: true })
    await Bun.write(allowedFile, JSON.stringify({ "acme at https://another.test": [notes] }))
    const result = await runCliToCompletion({
      cmd: [process.execPath, CLI, "connect", notes],
      cwd: root,
      env,
      stdin: "",
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("isn't allowed for acme yet")
    expect(sessions).toEqual([])
  })

  // Guard proof: offer this folder under --yes as well, in allowFolders; a service started with --yes
  // and no folder allows whatever directory it was started in, / or home included.
  test("doesn't take --yes as a choice of this folder", async () => {
    const { env, root, allowedFile } = await project()
    const result = await runCliToCompletion({
      cmd: [process.execPath, CLI, "connect", "--yes"],
      cwd: root,
      env,
      stdin: "",
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("No folders are allowed")
    expect(await Bun.file(allowedFile).exists()).toBe(false)
  })

  test("says what's wrong with a folder that doesn't exist", async () => {
    const { env, root } = await project()
    const result = await runCliToCompletion({
      cmd: [process.execPath, CLI, "connect", join(root, "missing"), "--yes"],
      cwd: root,
      env,
      stdin: "",
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("isn't a folder")
  })

  // Reproduce: resolve the instance with resolveProfile in `forget`; with nothing named it falls
  // back to a default address, forgets nothing, and says it did.
  test("with --forget and no instance named, refuses rather than forget nothing", async () => {
    const { notes, env, root, allowedFile } = await project()
    const allowed = { [`acme at ${env.SIXB_API_URL}`]: [notes] }
    await Bun.write(allowedFile, JSON.stringify(allowed))

    const result = await runCliToCompletion({
      cmd: [process.execPath, CLI, "connect", "--forget", notes],
      cwd: root,
      env: { ...env, SIXB_API_URL: undefined },
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stdout + result.stderr).toContain("Name the instance with --api-url or --profile")
    expect(JSON.parse(await readFile(allowedFile, "utf-8"))).toEqual(allowed)
  })

  // Reproduce: drop the `forget` branch from runConnect; it connects and runs until stopped instead.
  test("with --forget, takes a folder back for this instance alone, without connecting", async () => {
    const { notes, env, root, sessions, allowedFile } = await project()
    await Bun.write(
      allowedFile,
      JSON.stringify({
        [`acme at ${env.SIXB_API_URL}`]: [notes],
        "acme at https://another.test": [notes],
      })
    )

    const result = await runCliToCompletion({
      cmd: [process.execPath, CLI, "connect", "--forget", notes],
      cwd: root,
      env,
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })

    expect(result.exitCode, result.stderr).toBe(0)
    expect(JSON.parse(await readFile(allowedFile, "utf-8"))).toEqual({
      [`acme at ${env.SIXB_API_URL}`]: [],
      "acme at https://another.test": [notes],
    })
    expect(sessions).toEqual([])
  })

  // Reproduce: read the instance from the config without `selectInstance` in `forget`: a blank
  // SIXB_PROFILE hides the current profile, and a name that isn't saved reads as none given.
  test("with --forget, chooses its instance as every command does", async () => {
    const { notes, env, root, allowedFile } = await project()
    const apiUrl = env.SIXB_API_URL
    await Bun.write(allowedFile, JSON.stringify({ [`acme at ${apiUrl}`]: [notes] }))
    await Bun.write(
      join(root, "sixb", "config.json"),
      JSON.stringify({
        version: 1,
        currentProfile: "acme",
        profiles: { acme: { apiUrl, projectId: "acme" } },
      })
    )
    const forget = (args: readonly string[]) =>
      runCliToCompletion({
        cmd: [process.execPath, CLI, "connect", "--forget", notes, "--json", ...args],
        cwd: root,
        env: { ...env, SIXB_API_URL: undefined, SIXB_PROFILE: "" },
        timeoutMs: FAST_CLI_TIMEOUT_MS,
      })

    const typo = await forget(["--profile", "typo"])
    expect(JSON.parse(typo.stderr).error).toMatchObject({ code: "profile_not_found" })
    const another = await forget([root])
    expect(JSON.parse(another.stderr).error.message).toContain("name no others")

    const forgotten = await forget([])
    expect(forgotten.exitCode, forgotten.stderr).toBe(0)
    expect(JSON.parse(forgotten.stdout)).toEqual({ type: "forgotten", folder: notes, apiUrl })
    expect(JSON.parse(await readFile(allowedFile, "utf-8"))).toEqual({ [`acme at ${apiUrl}`]: [] })
  })

  // Reproduce: answer "session-ended" for whatever resolveProfile throws, in `connect`
  // (src/lib/connection.ts); it says to sign in, and the desktop app reads exit 3 as signed out.
  test("says a profile doesn't exist, rather than that its sign-in ended", async () => {
    const { env, root } = await project()
    const result = await runCliToCompletion({
      cmd: [process.execPath, CLI, "connect", "--profile", "typo", "--json"],
      cwd: root,
      env,
      timeoutMs: FAST_CLI_TIMEOUT_MS,
    })
    expect(result.exitCode).toBe(2)
    expect(JSON.parse(result.stderr).error.code).toBe("profile_not_found")
  })

  // Guard proof: leave the session open on SIGTERM, dropping stopOnHangUp from runConnect; a stopped
  // computer reads as online for a minute, and messages sent then wait with nobody told.
  test("with --yes, allows the folder, reports it as JSON, and closes its session when stopped", async () => {
    const { notes, env, root, sessions, allowedFile } = await project()
    const child = Bun.spawn([process.execPath, CLI, "connect", notes, "--yes", "--json"], {
      cwd: root,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const killTimer = setTimeout(() => child.kill("SIGKILL"), FAST_CLI_TIMEOUT_MS)
    cleanups.push(() => {
      clearTimeout(killTimer)
      child.kill("SIGKILL")
    })

    const reader = child.stdout.getReader()
    const { value } = await reader.read()
    expect(JSON.parse(new TextDecoder().decode(value).split("\n")[0] ?? "")).toEqual({
      type: "folders",
      folders: [notes],
    })
    expect(JSON.parse(await readFile(allowedFile, "utf-8"))).toEqual({
      [`acme at ${env.SIXB_API_URL}`]: [notes],
    })

    child.kill("SIGTERM")
    expect(await child.exited).toBe(143)
    expect(sessions).toContain("DELETE")
  })
})
