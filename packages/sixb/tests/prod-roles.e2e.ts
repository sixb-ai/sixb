import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { runCliToCompletion, startRoleUntilReadyThenStop } from "./shared/cli-process"

// These boot a full production role (a long-running bun runtime) and wait for it
// to start, so they live as e2e tests: `bun test` skips `*.e2e.ts`, keeping them
// out of the heavily parallel unit run where subprocess cold-starts get starved.

const repoRoot = resolve(import.meta.dir, "..", "..", "..")
const cliEntry = resolve(import.meta.dir, "..", "src", "index.ts")
const fixtureEntry = resolve(import.meta.dir, "fixtures", "prod-roles", "sixb.config.ts")

const ROLE_TIMEOUT_MS = 30_000

/**
 * `app` refuses to serve without the assets `sixb build` produces, so it needs a build output to
 * point at.
 *
 * These are stand-ins, not a real build. What these tests measure is a role's startup
 * budget — which connections it opens and which it does not — and bundling the app to
 * measure that would add tens of seconds and put Bun's bundler on the path of a test
 * that has nothing to do with bundling. The app only requires its ordinary and shared HTML
 * shells.
 */
const buildOutdir = resolve(dirname(fixtureEntry), ".sixb", "dist")

const PREBUILT_APP = [
  join(buildOutdir, "app", "index.html"),
  join(buildOutdir, "app", "shared-index.html"),
] as const

/** Each test writes only what its own role needs, and the output goes away afterwards. */
async function writePrebuiltAssets(paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(
      path,
      path.endsWith(".html") ? "<!doctype html><title>e2e</title>" : "/* e2e */"
    )
  }
}

const tempDirs: string[] = []

interface PortReservation {
  readonly port: number
  readonly close: () => Promise<void>
}

afterEach(async () => {
  await rm(buildOutdir, { recursive: true, force: true })

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

async function reserveFreePort(): Promise<PortReservation> {
  return await new Promise<PortReservation>((resolvePromise, reject) => {
    const server = createServer()
    const fail = (error: Error) => {
      reject(error)
    }

    server.once("error", fail)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", fail)
      const address = server.address()
      if (!address || typeof address === "string") {
        server.close()
        reject(new Error("Could not reserve a free TCP port"))
        return
      }

      resolvePromise({
        port: address.port,
        close: async () => {
          await new Promise<void>((resolveClose, rejectClose) => {
            server.close((error) => {
              if (error) {
                rejectClose(error)
              } else {
                resolveClose()
              }
            })
          })
        },
      })
    })
  })
}

async function getFreePorts(count: number): Promise<readonly number[]> {
  const reservations: PortReservation[] = []

  try {
    for (let index = 0; index < count; index += 1) {
      reservations.push(await reserveFreePort())
    }

    return reservations.map((reservation) => reservation.port)
  } finally {
    await Promise.all(reservations.map((reservation) => reservation.close()))
  }
}

/** The fixture logs `{ type }` objects; the reader hands them back untyped. */
function eventTypes(logEntries: readonly Record<string, unknown>[]): string[] {
  return logEntries.map((entry) => String(entry.type))
}

async function startRole(
  args: readonly string[],
  options: {
    readonly entry?: string
    readonly whileReady?: () => Promise<void>
  } = {}
) {
  const tempDir = await mkdtemp(join(tmpdir(), "sixb-cli-roles-"))
  const logPath = join(tempDir, "operations.log")
  tempDirs.push(tempDir)

  return startRoleUntilReadyThenStop({
    cmd: ["bun", cliEntry, "serve", ...args, "--entry", options.entry ?? fixtureEntry],
    cwd: repoRoot,
    logPath,
    whileReady: options.whileReady,
  })
}

/** The runtime config a served page hands the browser bundle. */
async function servedRuntimeConfig(port: number): Promise<unknown> {
  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text()
  const config = html.match(/<script>window\.__SIXB_RUNTIME__ = (.*?);<\/script>/)?.[1]
  return config ? JSON.parse(config) : null
}

const backgroundRoles: Array<{
  name: string
  command: readonly string[]
  expectProviderClose?: boolean
}> = [
  { name: "orchestrator", command: ["orchestrator"] },
  {
    name: "worker --kinds sync",
    command: ["worker", "--kinds", "sync"],
    expectProviderClose: true,
  },
  {
    name: "worker --kinds lake",
    command: ["worker", "--kinds", "lake"],
    expectProviderClose: true,
  },
]

describe("role startup connection budget", () => {
  for (const role of backgroundRoles) {
    test(
      `sixb ${role.name} migrates storage at startup without touching lake storage`,
      async () => {
        const { ready, logEntries } = await startRole(role.command)

        expect(ready).toBe(true)
        // A role brings the schema up to date before it serves, so a forgotten `sixb db
        // migrate` cannot surface as a missing column on the first request.
        expect(logEntries).toContainEqual({ type: "storage:migrate" })
        // No read-only-probe assertion here: these roles never probe the schema at all
        // (startSchemaValidation hangs off SixbServer.start), so it would pass whatever
        // the probe does. It lives in the `api` test below, where it bites.
        // Roles do not open the lake catalog at startup either.
        expect(logEntries.some((entry) => entry.type === "lake:assert")).toBe(false)
        if (role.expectProviderClose) {
          expect(logEntries).toContainEqual({ type: "broker:close" })
          expect(logEntries).toContainEqual({ type: "lake-storage:close" })
          expect(logEntries).toContainEqual({ type: "storage:close" })

          // Order, not just presence. Storage closes after the broker because the broker's
          // final outbox drain reads from it; closing storage first would lose whatever that
          // drain had left to publish.
          const closes = eventTypes(logEntries).filter((type) => type.endsWith(":close"))
          expect(closes.indexOf("broker:close")).toBeLessThan(closes.indexOf("storage:close"))
        }
      },
      ROLE_TIMEOUT_MS
    )
  }

  test(
    "sixb serve web migrates storage before probing the schema, without touching lake storage, and serves both app and API on one port",
    async () => {
      await writePrebuiltAssets(PREBUILT_APP)
      const [port] = await getFreePorts(1)
      let runtimeConfig: unknown = null
      let healthStatus = 0
      const { ready, logEntries } = await startRole(
        [
          "web",
          "--port",
          String(port),
          "--host",
          "127.0.0.1",
          "--public-origin",
          `http://localhost:${port}`,
        ],
        {
          whileReady: async () => {
            runtimeConfig = await servedRuntimeConfig(port)
            healthStatus = (await fetch(`http://127.0.0.1:${port}/health`)).status
          },
        }
      )

      expect(ready).toBe(true)
      expect(healthStatus).toBe(200)
      expect(runtimeConfig).toMatchObject({
        api: { baseUrl: `http://localhost:${port}` },
        auth: { enabled: false },
      })
      expect(logEntries.some((entry) => entry.type === "lake:assert")).toBe(false)

      // `web` is the only role that probes the schema at boot: startSchemaValidation()
      // hangs off SixbServer.start(), so the background roles never reach it.
      expect(logEntries).toContainEqual({ type: "storage:status" })
      const migrations = logEntries.filter((entry) => entry.type === "storage:migrate")
      expect(migrations).toHaveLength(1)

      const types = eventTypes(logEntries)
      expect(types.indexOf("storage:migrate")).toBeGreaterThanOrEqual(0)
      expect(types.indexOf("storage:migrate")).toBeLessThan(types.indexOf("storage:status"))
    },
    ROLE_TIMEOUT_MS
  )

  test(
    "sixb serve web --api-only serves the API without a built app",
    async () => {
      const [port] = await getFreePorts(1)
      let healthStatus = 0
      let rootStatus = 0
      const { ready } = await startRole(
        [
          "web",
          "--api-only",
          "--port",
          String(port),
          "--host",
          "127.0.0.1",
          "--public-origin",
          `http://localhost:${port}`,
        ],
        {
          whileReady: async () => {
            healthStatus = (await fetch(`http://127.0.0.1:${port}/health`)).status
            rootStatus = (await fetch(`http://127.0.0.1:${port}/`)).status
          },
        }
      )

      expect(ready).toBe(true)
      expect(healthStatus).toBe(200)
      expect(rootStatus).toBe(404)
    },
    ROLE_TIMEOUT_MS
  )

  test(
    "sixb serve runs web, orchestrator, and workers together in one process",
    async () => {
      const [port] = await getFreePorts(1)
      let healthStatus = 0
      const { ready, logEntries } = await startRole(
        [
          "--api-only",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--public-origin",
          `http://localhost:${port}`,
        ],
        {
          whileReady: async () => {
            const response = await fetch(`http://127.0.0.1:${port}/health`)
            healthStatus = response.status
          },
        }
      )

      expect(ready).toBe(true)
      expect(healthStatus).toBe(200)
      expect(logEntries).toContainEqual({ type: "storage:migrate" })
      expect(logEntries).toContainEqual({ type: "storage:close" })
      expect(logEntries).toContainEqual({ type: "lake-storage:close" })
    },
    ROLE_TIMEOUT_MS
  )

  test(
    "sixb serve web refuses to start without a built app unless --api-only is passed",
    async () => {
      const [port] = await getFreePorts(1)
      const result = await runCliToCompletion({
        cmd: [
          "bun",
          cliEntry,
          "serve",
          "web",
          "--entry",
          fixtureEntry,
          "--port",
          String(port),
          "--public-origin",
          `http://localhost:${port}`,
        ],
        cwd: repoRoot,
        timeoutMs: ROLE_TIMEOUT_MS,
      })

      expect(result.exitCode).toBe(1)
      expect(result.stdout + result.stderr).toContain("No built app found")
      expect(result.stdout + result.stderr).toContain("--api-only")
    },
    ROLE_TIMEOUT_MS
  )

  test(
    "sixb serve web logs why it could not start when its output is not a terminal",
    async () => {
      await writePrebuiltAssets(PREBUILT_APP)
      const [port] = await getFreePorts(1)
      // Outside a terminal the role prints the failure as plain lines, with the reason.
      const result = await runCliToCompletion({
        cmd: ["bun", cliEntry, "serve", "web", "--entry", fixtureEntry, "--port", String(port)],
        cwd: repoRoot,
        env: { SIXB_PUBLIC_ORIGIN: undefined },
        timeoutMs: ROLE_TIMEOUT_MS,
      })

      expect(result.exitCode).toBe(1)
      expect(result.stdout + result.stderr).toContain(
        "Production serving requires SIXB_PUBLIC_ORIGIN or --public-origin."
      )
    },
    ROLE_TIMEOUT_MS
  )

  test(
    "sixb serve orchestrator --no-migrate starts without migrating storage",
    async () => {
      const { ready, logEntries } = await startRole(["orchestrator", "--no-migrate"])

      expect(ready).toBe(true)
      expect(logEntries.some((entry) => entry.type === "storage:migrate")).toBe(false)
    },
    ROLE_TIMEOUT_MS
  )
})
