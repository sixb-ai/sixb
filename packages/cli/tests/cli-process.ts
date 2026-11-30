import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { updateConfig } from "../src/profiles"

const repoRoot = resolve(import.meta.dir, "..", "..", "..")
const cliEntry = resolve(import.meta.dir, "..", "src", "main.ts")
const PROCESS_TIMEOUT_MS = 10_000

export interface CliRun {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** Runs `@sixb/cli` from source in a child process, killed if it outlives the bound. */
export async function runCli(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  stdin?: string
): Promise<CliRun> {
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...env })) {
    if (value !== undefined) merged[key] = value
  }
  const child = Bun.spawn(["bun", cliEntry, ...args], {
    cwd: repoRoot,
    env: merged,
    stdin: stdin === undefined ? "ignore" : new Response(stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill("SIGKILL"), PROCESS_TIMEOUT_MS)
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { exitCode, stdout, stderr }
  } finally {
    clearTimeout(timer)
  }
}

/** A config folder of its own, with no connection coming from the test's environment. */
export async function isolatedConfig(): Promise<{
  readonly root: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cleanup: () => Promise<void>
}> {
  const root = await mkdtemp(join(tmpdir(), "sixb-cli-config-"))
  return {
    root,
    env: {
      XDG_CONFIG_HOME: root,
      SIXB_API_URL: undefined,
      SIXB_API_TOKEN: undefined,
      SIXB_PROFILE: undefined,
      SIXB_RUN_ID: undefined,
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

/** A config whose current profile, `acme`, is signed in to `apiUrl`. */
export async function signedInProfile(apiUrl: string, accessToken: string) {
  const config = await isolatedConfig()
  await updateConfig(
    () => ({
      version: 1,
      currentProfile: "acme",
      profiles: {
        acme: {
          apiUrl,
          projectId: "acme",
          session: {
            accessToken,
            refreshToken: "sixb_rt_ses_cli.secret",
            accessExpiresAt: "2099-01-01T00:00:00.000Z",
          },
        },
      },
    }),
    { env: { XDG_CONFIG_HOME: config.root } }
  )
  return config
}
