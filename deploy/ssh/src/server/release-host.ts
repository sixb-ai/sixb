import { readdir, readFile, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { dirname, join } from "node:path"
import { resolveProjectSixb } from "./project-sixb"
import { askReadiness } from "./readiness"
import type { ReleaseHost } from "./release"
import { isMissing, readProcessState, writeFileAtomically } from "./state"
import { sendSupervisorCommand } from "./supervisor"

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once("error", () => resolve(false))
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)))
  })
}

/**
 * Each account writes its deployments' routes in a folder of its own beside the others'
 * (`/etc/caddy/sixb.d/<account>/<name>.caddy`), which every account may read unless it was closed.
 */
async function routedPorts(ownRoutes: string): Promise<ReadonlySet<number>> {
  const accounts = dirname(dirname(ownRoutes))
  const ports = new Set<number>()

  for (const account of await readdir(accounts).catch(() => [])) {
    for (const name of await readdir(join(accounts, account)).catch(() => [])) {
      const path = join(accounts, account, name)
      if (path === ownRoutes || !name.endsWith(".caddy")) continue

      const routes = await readFile(path, "utf8").catch(() => "")
      for (const [, port] of routes.matchAll(/\breverse_proxy 127\.0\.0\.1:(\d+)/g)) {
        ports.add(Number(port))
      }
    }
  }
  return ports
}

/** The server itself: commands share the release's log, and systemd is the account's own. */
export function createReleaseHost(): ReleaseHost {
  const run: ReleaseHost["run"] = async (command, options = {}) => {
    const child = Bun.spawn([...command], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: { ...process.env, ...options.env },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    })
    return child.exited
  }
  const quiet = async (command: readonly string[]) => {
    const child = Bun.spawn([...command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, output: `${stdout}${stderr}` }
  }

  return {
    run,
    systemctl: (...args) => run(["systemctl", "--user", ...args]),
    // Not `is-active`, which fails for a unit that is still stopping: a draining slot holds its
    // ports, and a legacy service reads its files, until it reaches `inactive` or `failed`.
    isEnabled: async (unit) =>
      (await quiet(["systemctl", "--user", "is-enabled", "--quiet", unit])).code === 0,
    isActive: async (unit) => {
      const { output } = await quiet([
        "systemctl",
        "--user",
        "show",
        "-p",
        "ActiveState",
        "--value",
        unit,
      ])
      return !["inactive", "failed", ""].includes(output.trim())
    },
    readRoutes: async (path) =>
      readFile(path, "utf8").catch((error: unknown) => {
        if (isMissing(error)) return null
        throw error
      }),
    writeRoutes: async (path, routes) => {
      if (routes === null) await rm(path, { force: true })
      else await writeFileAtomically(path, routes)
    },
    validateCaddy: async () => {
      const result = await quiet([
        "caddy",
        "validate",
        "--config",
        "/etc/caddy/Caddyfile",
        "--adapter",
        "caddyfile",
      ])
      return result.code === 0 ? null : result.output.trimEnd().split("\n").slice(-20).join("\n")
    },
    reloadCaddy: async () =>
      (await run(["sudo", "-n", "/usr/bin/systemctl", "reload", "caddy"])) === 0,
    readiness: askReadiness,
    supervise: async (runDir, command, service, options) => {
      await sendSupervisorCommand({ runDir }, command, { service, ...options })
    },
    readState: (runDir) => readProcessState(join(runDir, "state.json")),
    projectSixb: resolveProjectSixb,
    isPortFree,
    routedPorts,
    sleep: (ms) => Bun.sleep(ms),
    print: (line) => console.log(line),
  }
}
