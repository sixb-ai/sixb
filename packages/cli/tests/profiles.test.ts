import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { readConfig, resolveConfigPath, resolveProfile, updateConfig } from "../src/profiles"

const tempDirectories: string[] = []

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((path) => rm(path, { recursive: true })))
})

async function tempConfigRoot(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "sixb-profiles-"))
  tempDirectories.push(path)
  return path
}

describe("Sixb profiles", () => {
  test("uses XDG_CONFIG_HOME and safely creates a private config", async () => {
    const root = await tempConfigRoot()
    const options = { env: { XDG_CONFIG_HOME: root } }
    expect(resolveConfigPath(options)).toBe(join(root, "sixb", "config.json"))
    expect(await readConfig(options)).toEqual({ version: 1, profiles: {} })

    await updateConfig(
      () => ({
        version: 1,
        currentProfile: "production",
        profiles: {
          production: {
            apiUrl: "https://api.example.com/api",
            projectId: "acme",
            token: "secret-value",
          },
        },
      }),
      options
    )

    const configPath = resolveConfigPath(options)
    expect((await stat(dirname(configPath))).mode & 0o777).toBe(0o700)
    expect((await stat(configPath)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
      version: 1,
      currentProfile: "production",
      profiles: {
        production: {
          apiUrl: "https://api.example.com",
          projectId: "acme",
          token: "secret-value",
        },
      },
    })
  })

  // Reproduce: drop withFileLock from updateConfig (src/profiles.ts); most profiles are lost.
  test("commands saving at once lose nothing of each other's", async () => {
    const options = { env: { XDG_CONFIG_HOME: await tempConfigRoot() } }
    const names = Array.from({ length: 12 }, (_, index) => `profile-${index}`)

    await Promise.all(
      names.map((name) =>
        updateConfig(
          (config) => ({
            ...config,
            profiles: {
              ...config.profiles,
              [name]: { apiUrl: "https://api.example.com", projectId: name },
            },
          }),
          options
        )
      )
    )

    expect(Object.keys((await readConfig(options)).profiles).sort()).toEqual(names.sort())
    expect(await readdir(dirname(resolveConfigPath(options)))).toEqual(["config.json"])
  })

  test("resolves explicit URLs without inheriting stored credentials", async () => {
    const root = await tempConfigRoot()
    const options = { env: { XDG_CONFIG_HOME: root } }
    await updateConfig(
      () => ({
        version: 1,
        currentProfile: "production",
        profiles: {
          production: {
            apiUrl: "https://stored.example.com",
            projectId: "acme",
            token: "stored-secret",
          },
        },
      }),
      options
    )

    expect(
      await resolveProfile({
        apiUrl: "https://adhoc.example.com/api",
        env: { XDG_CONFIG_HOME: root, SIXB_API_TOKEN: "environment-secret" },
      })
    ).toEqual({ apiUrl: "https://adhoc.example.com", source: "api-url-flag" })
  })

  test("resolves profile and environment precedence", async () => {
    const root = await twoProfiles()

    expect(
      await resolveProfile({
        profile: "selected",
        env: { XDG_CONFIG_HOME: root, SIXB_API_URL: "https://env.example.com" },
      })
    ).toMatchObject({
      apiUrl: "https://selected.example.com",
      token: "profile-token",
      profile: "selected",
      source: "profile-flag",
    })

    expect(
      await resolveProfile({
        env: {
          XDG_CONFIG_HOME: root,
          SIXB_API_URL: "https://env.example.com",
          SIXB_API_TOKEN: "environment-token",
        },
      })
    ).toMatchObject({
      apiUrl: "https://env.example.com",
      token: "environment-token",
      source: "environment",
    })

    expect(
      await resolveProfile({
        env: {
          XDG_CONFIG_HOME: root,
          SIXB_API_URL: "unix:/tmp/sixb-forwarder.sock",
          SIXB_RUN_ID: "agt_run_1",
        },
      })
    ).toEqual({
      apiUrl: "unix:/tmp/sixb-forwarder.sock",
      runId: "agt_run_1",
      source: "environment",
    })
  })

  test("SIXB_PROFILE chooses a saved profile, after SIXB_API_URL", async () => {
    const root = await twoProfiles()
    expect(
      await resolveProfile({ env: { XDG_CONFIG_HOME: root, SIXB_PROFILE: "selected" } })
    ).toMatchObject({ profile: "selected", source: "profile-environment" })
    expect(
      await resolveProfile({
        env: {
          XDG_CONFIG_HOME: root,
          SIXB_PROFILE: "selected",
          SIXB_API_URL: "https://env.example.com",
        },
      })
    ).toEqual({ apiUrl: "https://env.example.com", source: "environment" })
  })

  test("reads a blank variable as unset", async () => {
    const root = await twoProfiles()
    expect(
      await resolveProfile({ env: { XDG_CONFIG_HOME: root, SIXB_PROFILE: "", SIXB_API_URL: " " } })
    ).toMatchObject({ profile: "current", source: "current-profile" })
  })

  test("--token overrides the profile's and the environment's", async () => {
    const root = await twoProfiles()
    const env = { XDG_CONFIG_HOME: root }
    for (const input of [
      { profile: "selected", env },
      { env: { ...env, SIXB_API_URL: "https://env.example.com", SIXB_API_TOKEN: "environment" } },
    ]) {
      expect(await resolveProfile({ ...input, token: "flag" })).toMatchObject({
        token: "flag",
        tokenSource: "--token",
      })
    }
  })

  test("SIXB_API_TOKEN goes with SIXB_API_URL alone", async () => {
    const env = { XDG_CONFIG_HOME: await twoProfiles(), SIXB_API_TOKEN: "environment" }
    expect(await resolveProfile({ env })).not.toHaveProperty("token")
    expect(
      await resolveProfile({
        env: { XDG_CONFIG_HOME: await tempConfigRoot(), SIXB_API_TOKEN: "t" },
        cwd: await tempConfigRoot(),
      })
    ).toEqual({ apiUrl: "", source: "default" })
  })

  // Reproduce: drop the project's default in resolveProfile (src/profiles.ts); `bun sixb objects
  // list` beside `bun sixb dev` then answers that no API is configured.
  test("with nothing naming an instance, a project's commands talk to its sixb dev", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfigRoot() }
    const project = await tempConfigRoot()
    await mkdir(join(project, "app"))
    await writeFile(join(project, "sixb.config.ts"), "export default {}\n")

    expect(await resolveProfile({ env, cwd: join(project, "app") })).toEqual({
      apiUrl: "http://localhost:3000",
      source: "default",
    })
    expect(await resolveProfile({ env, cwd: await tempConfigRoot() })).toEqual({
      apiUrl: "",
      source: "default",
    })
  })

  test("a wrong name or address is the person's to correct, not an API failure", async () => {
    const env = { XDG_CONFIG_HOME: await twoProfiles() }
    expect(
      await resolveProfile({ profile: "typo", env }).catch((error: unknown) => error)
    ).toMatchObject({ exitCode: 2, body: { code: "profile_not_found" } })
    expect(
      await resolveProfile({ apiUrl: "foo", env }).catch((error: unknown) => error)
    ).toMatchObject({ exitCode: 2, body: { code: "invalid_arguments" } })
  })
})

async function twoProfiles(): Promise<string> {
  const root = await tempConfigRoot()
  await updateConfig(
    () => ({
      version: 1,
      currentProfile: "current",
      profiles: {
        current: { apiUrl: "https://current.example.com", projectId: "current" },
        selected: {
          apiUrl: "https://selected.example.com",
          projectId: "selected",
          token: "profile-token",
        },
      },
    }),
    { env: { XDG_CONFIG_HOME: root } }
  )
  return root
}
