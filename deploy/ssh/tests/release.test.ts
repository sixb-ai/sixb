import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { DeployRelease } from "@sixb/core/deploy"
import {
  type DeploySlot,
  deploymentLayout,
  legacyLayout,
  releaseLayout,
  SLOT_PORTS,
  slotLayout,
} from "../src/layout"
import { parseEvent, type ReleasePlan, releaseStepLabels } from "../src/plan"
import { releaseForSlot, renderProcessManifest } from "../src/render"
import {
  isExclusiveService,
  loadProcessManifest,
  type ProcessManifest,
} from "../src/server/manifest"
import type { Readiness } from "../src/server/readiness"
import {
  carryAssets,
  type ReleaseHost,
  runRelease,
  type SuperviseOptions,
} from "../src/server/release"
import type { ProcessState } from "../src/server/state"
import { release } from "./fixtures/release"

let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "sixb-release-"))
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const PROJECT = "examples/northline"

function plan(overrides: Partial<ReleasePlan> = {}): ReleasePlan {
  return {
    version: 1,
    release,
    record: { commit: "c2", ref: "main", deployedAt: "2026-11-20T12:00:00.000Z", deployedBy: "ci" },
    releaseId: "r2",
    projectPath: PROJECT,
    ...overrides,
  }
}

/**
 * systemd, Caddy and the supervisors, as the rollout sees them. A started slot's processes run
 * from its manifest; `crashes` names services that exit as soon as they start.
 */
class FakeServer implements ReleaseHost {
  readonly calls: string[] = []
  readonly printed: string[] = []
  readonly active = new Set<string>()
  /** Units that start at boot. */
  readonly enabled = new Set<string>()
  readonly states = new Map<string, ProcessState>()
  readonly crashes = new Set<string>()
  /** Calls that throw, as `calls` records them. */
  readonly refuses = new Set<string>()
  /** How long each supervisor command may take, by call. */
  readonly timeouts = new Map<string, number | undefined>()
  /** Units that keep running after `stop --no-block`, as a draining service does. */
  readonly drains = new Set<string>()
  routes: string | null = null
  /** The preview this server runs, rather than the deployment itself. */
  preview: { readonly namespace: string } | undefined
  /** Loopback ports something else listens on. */
  readonly takenPorts = new Set<number>()
  /** Loopback ports another deployment's routes lead to, listening or not. */
  readonly routed = new Set<number>()
  ready = true
  /** What `/ready` says when `ready` is false. */
  unready: Readiness = { status: "outdated" }
  caddyAccepts = true
  /** Whether `sixb db migrate --check` finds migrations pending. */
  pendingMigrations = false
  /** Whether an ontology migration run is past its point of no return: `--check` exits 4. */
  migrationApplying = false
  /** Whether `sixb check --migrate` starts an ontology migration run: it writes the marker. */
  migrationRuns = false
  /** What `sixb check --migrate` says the project has work for, or nothing at all. */
  neededServices: Readonly<Record<string, boolean>> | null = null
  /** Makes `sixb check --migrate` fail, after starting its run when `migrationRuns`. */
  migrateFails = false

  async run(
    command: readonly string[],
    options: { readonly env?: Readonly<Record<string, string | undefined>> } = {}
  ) {
    const words = command.map((word) =>
      word
        .replace(/.*\/node_modules\/@sixb\/sixb\/src\/index\.ts$/, "sixb")
        .replace(/.*\/node_modules\/\.bin\//, "")
        .replace(/.*\/\.sixb\/bun\/[^/]+\/bun$/, "bun")
    )
    this.calls.push(words.join(" "))
    const line = words.join(" ")
    if (line.endsWith("db migrate --check")) {
      if (this.migrationApplying) return 4
      return this.pendingMigrations ? 3 : 0
    }
    if (line.includes("check --migrate")) {
      const marker = options.env?.SIXB_MIGRATION_RUN_MARKER
      if (this.migrationRuns && marker) {
        await mkdir(dirname(marker), { recursive: true })
        await writeFile(marker, "migration_run\n")
      }
      const needed = options.env?.SIXB_NEEDED_SERVICES
      if (this.neededServices && needed) {
        await mkdir(dirname(needed), { recursive: true })
        await writeFile(needed, JSON.stringify(this.neededServices))
      }
      return this.migrateFails ? 1 : 0
    }
    return 0
  }

  projectSixb(project: string) {
    return `${project}/node_modules/@sixb/sixb/src/index.ts`
  }

  async systemctl(...args: string[]) {
    const call = `systemctl ${args.join(" ")}`
    this.calls.push(call)
    if (this.refuses.has(call)) throw new Error(`refused: ${call}`)
    const unit = args.at(-1) ?? ""
    if (args[0] === "start") {
      this.active.add(unit)
      await this.startSlot(unit)
    }
    if (args[0] === "stop" && !(args[1] === "--no-block" && this.drains.has(unit))) {
      this.active.delete(unit)
    }
    if (args[0] === "enable") this.enabled.add(unit)
    if (args[0] === "disable") this.enabled.delete(unit)
    return 0
  }

  async isPortFree(port: number) {
    return !this.takenPorts.has(port)
  }

  async routedPorts() {
    return this.routed
  }

  async isActive(unit: string) {
    return this.active.has(unit)
  }

  async isEnabled(unit: string) {
    return this.enabled.has(unit)
  }

  async readRoutes() {
    return this.routes
  }

  async writeRoutes(_path: string, routes: string | null) {
    this.routes = routes
  }

  async validateCaddy() {
    return this.caddyAccepts ? null : "Error: adapting config"
  }

  async reloadCaddy() {
    this.calls.push(`reload caddy -> ${this.routedPort()}`)
    return true
  }

  async readiness(url: string) {
    this.calls.push(`ready ${url}`)
    return this.ready ? ({ status: "ready" } as const) : this.unready
  }

  async supervise(
    runDir: string,
    command: string,
    service: string,
    options: SuperviseOptions = {}
  ) {
    const slot = runDir.split("/").at(-1)
    const call = `${slot} ${options.drain ? "drain" : command} ${service}`
    this.calls.push(call)
    this.timeouts.set(call, options.timeoutMs)
    if (this.refuses.has(call)) throw new Error(`refused: ${call}`)
    const state = this.states.get(runDir)
    if (!state) throw new Error("not running")
    this.states.set(runDir, {
      ...state,
      instances: state.instances.map((instance) =>
        instance.service !== service
          ? instance
          : command === "stop"
            ? { ...instance, status: "stopped" }
            : this.crashes.has(service)
              ? { ...instance, status: "exited", restarts: 1 }
              : { ...instance, status: "running" }
      ),
    })
  }

  async readState(runDir: string) {
    return this.states.get(runDir) ?? null
  }

  async sleep(_ms: number) {}

  print(line: string) {
    this.printed.push(line)
  }

  steps() {
    return this.printed.flatMap((line) => {
      const event = parseEvent(line)
      return event && "step" in event && event.status === "done" ? [event.step] : []
    })
  }

  /** Where Caddy sends the web domain. */
  routedPort() {
    return (
      this.routes?.match(/^example\.com \{[\s\S]*?\treverse_proxy 127\.0\.0\.1:(\d+)/m)?.[1] ??
      "none"
    )
  }

  private async startSlot(unit: string) {
    const slot = unit.match(/@(blue|green)\.service$/)?.[1] as DeploySlot | undefined
    if (!slot) return
    const layout = deploymentLayout({
      home,
      user: "deploy",
      name: "northline",
      ...(this.preview ? { preview: this.preview } : {}),
    })
    const manifest = await loadProcessManifest(slotLayout(layout, slot).manifest)
    this.states.set(slotLayout(layout, slot).runDir, {
      version: 1,
      name: "northline",
      supervisorPid: process.pid,
      updatedAt: "2026-11-20T12:00:00.000Z",
      instances: manifest.services.flatMap((service) =>
        Array.from({ length: service.instances }, (_, instance) => {
          const held = manifest.holdExclusive && isExclusiveService(service)
          const crashed = !held && this.crashes.has(service.name)
          return {
            service: service.name,
            processName: service.processName,
            instance,
            status: held
              ? ("stopped" as const)
              : crashed
                ? ("exited" as const)
                : ("running" as const),
            restarts: crashed ? 1 : 0,
            logPath: "",
          }
        })
      ),
    })
  }
}

/** A server whose `blue` slot serves release `r1`, as an earlier slot deploy left it. */
async function liveInBlue(server: FakeServer, live: DeployRelease = release): Promise<void> {
  const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
  const blue = slotLayout(layout, "blue")
  const r1 = releaseLayout(layout, { id: "r1", projectPath: PROJECT, bunVersion: "1.4.2" })
  await mkdir(r1.project, { recursive: true })
  // What the bootstrap unpacked for this deploy.
  await mkdir(join(layout.releasesDir, "r2", PROJECT), { recursive: true })
  await mkdir(layout.deployDir, { recursive: true })
  await symlink("releases/r1", layout.currentLink)
  await symlink("current", layout.code)
  await writeFile(layout.liveSlotFile, "blue\n")
  const manifest = renderProcessManifest(releaseForSlot(live, SLOT_PORTS.blue), {
    layout,
    slot: blue,
    release: r1,
    projectSixb: `${r1.project}/node_modules/@sixb/sixb/src/index.ts`,
    holdExclusive: false,
  })
  await writeFile(blue.manifest, JSON.stringify(manifest))
  server.active.add(blue.unit)
  server.enabled.add(blue.unit)
  server.routes = "example.com {\n\treverse_proxy 127.0.0.1:3001 {"
  await server.systemctl("start", blue.unit)
  server.calls.length = 0
}

/** A server whose one service from before slots serves from `code/`, on the green ports. */
async function legacyInGreen(server: FakeServer): Promise<void> {
  const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
  const legacy = legacyLayout(layout)
  await mkdir(join(layout.code, PROJECT), { recursive: true })
  await writeFile(join(layout.code, PROJECT, "package.json"), "{}")
  await mkdir(join(layout.releasesDir, "r2", PROJECT), { recursive: true })
  await mkdir(layout.deployDir, { recursive: true })
  await mkdir(layout.unitDir, { recursive: true })
  await writeFile(legacy.unitPath, "[Service]\n")
  await writeFile(join(layout.deployDir, "ports.txt"), "3011\n")
  await writeFile(
    legacy.manifest,
    JSON.stringify({
      ...renderProcessManifest(releaseForSlot(release, SLOT_PORTS.green), {
        layout,
        slot: slotLayout(layout, "green"),
        release: releaseLayout(layout, { id: "x", projectPath: PROJECT, bunVersion: "1.4.2" }),
        projectSixb: `/x/node_modules/@sixb/sixb/src/index.ts`,
        holdExclusive: false,
      }),
      slot: "green",
    })
  )
  server.active.add(legacy.unit)
  server.enabled.add(legacy.unit)
  server.routes = "example.com {\n\treverse_proxy 127.0.0.1:3011 {"
}

/** The processes a slot runs, by service. */
async function runningIn(server: FakeServer, slot: DeploySlot): Promise<string[]> {
  const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
  const state = await server.readState(slotLayout(layout, slot).runDir)
  return state!.instances.filter(({ status }) => status === "running").map(({ service }) => service)
}

/** The fixture's release with everything `sixb deploy` runs. */
function fullRelease(): DeployRelease {
  const orchestrator = release.services.find(({ name }) => name === "orchestrator")!
  return {
    ...release,
    services: [
      ...release.services,
      { ...orchestrator, name: "agents", kind: "agents" },
      { ...orchestrator, name: "workers", kind: "workers" },
    ],
  }
}

/** Releases a later deploy drained and the next one prunes. */
async function oldReleases(...ids: string[]): Promise<void> {
  for (const id of ids) await mkdir(join(home, "northline", "releases", id), { recursive: true })
}

describe("a first deploy", () => {
  test("starts the blue slot with everything, routes to it, and records it", async () => {
    const server = new FakeServer()
    await mkdir(join(home, "northline", "releases", "r2", PROJECT), { recursive: true })

    await runRelease(plan(), server, { home, user: "deploy" })

    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    // Nothing is live, so nothing needs to stop while the schema migrates.
    expect(server.calls[1]).toBe("bun sixb check --migrate --lake")
    expect(server.calls).toContain("systemctl start sixb-northline@blue.service")
    expect(server.calls).toContain("ready http://127.0.0.1:3001/ready")
    expect(server.routedPort()).toBe("3001")
    expect(await readlink(layout.currentLink)).toBe("releases/r2")
    expect(await readFile(layout.liveSlotFile, "utf8")).toBe("blue\n")
    expect(await readFile(layout.releaseRecord, "utf8")).toContain('"commit":"c2"')
    expect(await readFile(layout.ctl, "utf8")).toContain("--manifest '")
    expect(server.calls).toContain("systemctl enable sixb-northline@blue.service")
    expect((await loadProcessManifest(slotLayout(layout, "blue").manifest)).holdExclusive).toBe(
      undefined
    )
    expect(server.steps()).toEqual([
      "sixb build",
      "sixb check --migrate --lake",
      "Start new release",
      "Check services",
      "Update routes",
      "Move singletons",
      "Move workers",
      "Retire previous release",
    ])
    // `sixb deploy` marks the steps it was told to expect, and prints any other as plain output. The
    // first four belong to the laptop and the bootstrap.
    expect(releaseStepLabels(plan().release).slice(4)).toEqual(server.steps())
  })
})

describe("a deploy beside the live release", () => {
  test("starts green beside blue, moves the routes and singletons, then lets blue drain", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    await oldReleases("r0")

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(server.calls).toEqual([
      "bun sixb build",
      "bun sixb db migrate --check",
      "bun sixb check --migrate --lake",
      "systemctl daemon-reload",
      "systemctl start sixb-northline@green.service",
      "ready http://127.0.0.1:3011/ready",
      "reload caddy -> 3011",
      "blue stop orchestrator",
      "blue stop watcher",
      "green start orchestrator",
      "green start watcher",
      "systemctl disable sixb-northline@blue.service",
      "systemctl enable sixb-northline@green.service",
      "systemctl stop --no-block sixb-northline@blue.service",
    ])
    // The previous release drains, and a rollback may need it; older ones go.
    expect((await readdir(join(home, "northline", "releases"))).sort()).toEqual(["r1", "r2"])
  })

  // Reproduce: start green without `holdExclusive`; it then runs a second orchestrator beside
  // blue's until the routes move.
  test("keeps green's singletons stopped until the routes have moved", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    const green = slotLayout(deploymentLayout({ home, user: "deploy", name: "northline" }), "green")
    let heldAtRouting: string[] = []
    const reload = server.reloadCaddy.bind(server)
    server.reloadCaddy = async () => {
      heldAtRouting = (await server.readState(green.runDir))!.instances
        .filter((instance) => instance.status === "stopped")
        .map((instance) => instance.service)
      return reload()
    }

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(heldAtRouting).toEqual(["orchestrator", "watcher", "watcher"])
  })

  test("a new API that never answers leaves blue serving and stops green", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.ready = false

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("The API did not answer http://127.0.0.1:3011/ready")
    expect(String(error)).toContain("The previous release is still serving.")
    expect(server.routedPort()).toBe("3001")
    expect(server.active).toEqual(new Set(["sixb-northline@blue.service"]))
    expect(server.calls).not.toContain("blue stop orchestrator")
    expect(await readlink(join(home, "northline", "current"))).toBe("releases/r1")
  })

  test("a process that exits as it starts fails the check before any traffic moves", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.crashes.add("web")

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("web did not stay up")
    expect(server.routedPort()).toBe("3001")
    expect(server.active.has("sixb-northline@green.service")).toBe(false)
  })

  test("routes Caddy rejects are put back, and green stops", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.caddyAccepts = false

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("Caddy rejected the routes")
    expect(server.routes).toBe("example.com {\n\treverse_proxy 127.0.0.1:3001 {")
    expect(server.active.has("sixb-northline@green.service")).toBe(false)
  })

  // Reproduce: leave out the undo that stops green's singletons, or push it before blue's; blue's
  // orchestrator then starts while green's still runs.
  test("a singleton that fails after the switch rolls everything back to blue", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.crashes.add("orchestrator")

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("orchestrator did not stay up")
    expect(String(error)).toContain("The previous release is still serving.")
    expect(server.routedPort()).toBe("3001")
    // Undone in reverse: green's singletons stop before blue's start, then the routes, then green.
    expect(server.calls.slice(-6)).toEqual([
      "green stop orchestrator",
      "green stop watcher",
      "blue start orchestrator",
      "blue start watcher",
      "reload caddy -> 3001",
      "systemctl stop sixb-northline@green.service",
    ])
    expect(await readFile(join(home, "northline", "deploy", "live-slot"), "utf8")).toBe("blue\n")
  })

  // Reproduce: push the undo that starts blue's singletons after the loop that stops them; the
  // orchestrator blue stopped before the failure then stays stopped.
  test("a singleton blue fails to stop is undone with the ones it did stop", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.refuses.add("blue stop watcher")

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("refused: blue stop watcher")
    expect(server.calls.slice(server.calls.indexOf("blue stop watcher"))).toEqual([
      "blue stop watcher",
      "blue start orchestrator",
      "blue start watcher",
      "reload caddy -> 3001",
      "systemctl stop sixb-northline@green.service",
    ])
  })

  // Reproduce: write `live-slot` in retire instead of after the routes move; it still names blue
  // while green serves, and a deploy that dies there makes the next one stop green.
  test("names green live as soon as the routes move", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    let recordedAtSwitch = ""
    const supervise = server.supervise.bind(server)
    server.supervise = async (runDir, command, service) => {
      if (command === "stop" && !recordedAtSwitch) {
        recordedAtSwitch = await readFile(layout.liveSlotFile, "utf8")
      }
      return supervise(runDir, command, service)
    }

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(recordedAtSwitch).toBe("green\n")
  })

  // Reproduce: make green live in the cleanup, after the commit, as retire once did; this failure
  // then leaves blue starting at boot, `current` on r1 and green serving.
  test("a failure making green live rolls the whole deploy back", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    await writeFile(layout.ctl, "blue's ctl")
    server.refuses.add("systemctl enable sixb-northline@green.service")

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("The previous release is still serving.")
    expect(server.routedPort()).toBe("3001")
    expect(
      server.calls.slice(server.calls.indexOf("systemctl enable sixb-northline@green.service"))
    ).toEqual([
      "systemctl enable sixb-northline@green.service",
      "systemctl disable sixb-northline@green.service",
      "systemctl enable sixb-northline@blue.service",
      "green stop orchestrator",
      "green stop watcher",
      "blue start orchestrator",
      "blue start watcher",
      "reload caddy -> 3001",
      "systemctl stop sixb-northline@green.service",
    ])
    expect(await readlink(layout.currentLink)).toBe("releases/r1")
    expect(await readFile(layout.ctl, "utf8")).toBe("blue's ctl")
    expect(await readFile(layout.liveSlotFile, "utf8")).toBe("blue\n")
  })

  // Reproduce: disable only the live slot's unit in makeLive; blue, stopped but still enabled, then
  // boots beside green with a second orchestrator.
  test("disables a stopped slot that would otherwise start at boot beside the new one", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    // The OOM killer took blue's supervisor: nothing serves, but blue still starts at boot.
    server.active.delete("sixb-northline@blue.service")

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(server.enabled).toEqual(new Set(["sixb-northline@green.service"]))
  })

  test("a project with a source, deploying a commit from before it, keeps the live values", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    await writeFile(layout.envToken, "token")
    await mkdir(join(layout.root, "shared"), { recursive: true })
    await writeFile(layout.sharedEnv, "A=stale\n")
    await writeFile(join(layout.code, PROJECT, ".env"), "A=live\n")
    const { env: _pull, ...steps } = release.steps

    await runRelease(plan({ release: { ...release, steps } }), server, { home, user: "deploy" })

    expect(await readFile(join(layout.releasesDir, "r2", PROJECT, ".env"), "utf8")).toBe("A=live\n")
  })

  test("a failure stopping blue after green is live says green serves", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.refuses.add("systemctl stop --no-block sixb-northline@blue.service")

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    expect(String(error)).toContain("The new release is serving; cleaning up after the previous")
    expect(server.routedPort()).toBe("3011")
    expect(await readlink(layout.currentLink)).toBe("releases/r2")
    expect(server.calls).toContain("systemctl enable sixb-northline@green.service")
  })

  // Reproduce: prune by `readlink(current)`, as retire once did; a release `current` no longer
  // names but blue still drains on then goes.
  test("keeps the release the other slot runs, whatever `current` says", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    await oldReleases("r0")
    // A crash once left `current` behind on r0 while blue ran r1.
    await rm(layout.currentLink)
    await symlink("releases/r0", layout.currentLink)

    await runRelease(plan(), server, { home, user: "deploy" })

    expect((await readdir(layout.releasesDir)).sort()).toEqual(["r1", "r2"])
  })
})

describe("agents and workers", () => {
  // Two sets of workers take more database connections than a small PostgreSQL has, and twice the
  // memory. Reproduce: let `isExclusiveService` leave the workers out, and green runs them beside
  // blue's from the start.
  test("starts green's workers once blue's have finished, and its agents at once", async () => {
    const server = new FakeServer()
    await liveInBlue(server, fullRelease())
    let atRouting: string[] = []
    const reload = server.reloadCaddy.bind(server)
    server.reloadCaddy = async () => {
      atRouting = await runningIn(server, "green")
      return reload()
    }

    await runRelease(plan({ release: fullRelease() }), server, { home, user: "deploy" })

    expect(atRouting).toEqual(["web", "agents"])
    expect(server.calls.filter((call) => /^(blue|green) /.test(call))).toEqual([
      "blue stop orchestrator",
      "blue stop watcher",
      "green start orchestrator",
      "green start watcher",
      "blue drain workers",
      "green start workers",
    ])
    // Long enough for the whole window a supervisor gives them.
    expect(server.timeouts.get("blue drain workers")).toBeGreaterThan(300_000)
    // Blue's agents finish their turns as its slot stops, which the deploy does not wait for.
    expect(await runningIn(server, "blue")).toEqual(["web", "agents"])
  })

  // Going back to an older release runs that release's server half, which reads the live manifest and
  // refuses a kind it does not know. Reproduce: write the manifest as it is in
  // `saveProcessManifest`, and `agents` is among the kinds.
  test("leaves a manifest that a release from before the agents service can read", async () => {
    const server = new FakeServer()

    await runRelease(plan({ release: fullRelease() }), server, { home, user: "deploy" })

    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    const path = slotLayout(layout, "blue").manifest
    const saved = JSON.parse(await readFile(path, "utf8")) as ProcessManifest
    const read = await loadProcessManifest(path)
    const kinds = ({ services }: ProcessManifest) =>
      Object.fromEntries(services.map(({ name, kind }) => [name, kind]))

    expect(kinds(saved)).toEqual({ ...kinds(read), agents: "workers" })
    expect(kinds(read).agents).toBe("agents")
  })

  // Reproduce: drop the undo that starts blue's workers, and nothing does the queued work.
  test("goes back to blue's workers when green's do not stay up", async () => {
    const server = new FakeServer()
    await liveInBlue(server, fullRelease())
    server.crashes.add("workers")

    const error = await runRelease(plan({ release: fullRelease() }), server, {
      home,
      user: "deploy",
    }).catch((failure: unknown) => failure)

    expect(String(error)).toContain("workers did not stay up")
    expect(String(error)).toContain("The previous release is still serving.")
    expect(server.calls.slice(server.calls.indexOf("green start workers"))).toEqual([
      "green start workers",
      "green stop workers",
      "blue start workers",
      "green stop orchestrator",
      "green stop watcher",
      "blue start orchestrator",
      "blue start watcher",
      "reload caddy -> 3001",
      "systemctl stop sixb-northline@green.service",
    ])
  })

  // Reproduce: pass `plan.release` to `writeServiceFiles`.
  test("starts no agents for a project that has none", async () => {
    const server = new FakeServer()
    await liveInBlue(server, fullRelease())
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    const deployed = async () =>
      (await loadProcessManifest(slotLayout(layout, "green").manifest)).services.map(
        ({ name }) => name
      )

    server.neededServices = { agents: false }
    await runRelease(plan({ release: fullRelease() }), server, { home, user: "deploy" })

    expect(await deployed()).toEqual(["web", "orchestrator", "watcher", "workers"])
  })

  // What `sixb check` says is not known: an older `sixb` writes nothing.
  test("starts them when the project says it has some, or says nothing", async () => {
    for (const needed of [{ agents: true }, null]) {
      await rm(join(home, "northline"), { recursive: true, force: true })
      const server = new FakeServer()
      await liveInBlue(server, fullRelease())
      server.neededServices = needed

      await runRelease(plan({ release: fullRelease() }), server, { home, user: "deploy" })

      expect(await runningIn(server, "green")).toContain("agents")
    }
  })
})

describe("a release with storage migrations", () => {
  // Reproduce: run the migrations with blue serving; blue then runs against a schema it was
  // never built for.
  test("stops blue while they run, then starts green cold", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true

    await runRelease(plan(), server, { home, user: "deploy" })

    const migrate = server.calls.indexOf("bun sixb check --migrate --lake")
    expect(server.calls.indexOf("systemctl stop sixb-northline@blue.service")).toBeGreaterThan(-1)
    expect(server.calls.indexOf("systemctl stop sixb-northline@blue.service")).toBeLessThan(migrate)
    // Nothing else runs the singletons, so green starts them at once.
    const green = slotLayout(deploymentLayout({ home, user: "deploy", name: "northline" }), "green")
    expect(
      (await server.readState(green.runDir))!.instances.every(
        (instance) => instance.status === "running"
      )
    ).toBe(true)
    expect(server.routedPort()).toBe("3011")
  })

  // A worker finishes a sync while it stops, and only a running orchestrator hears of it. Reproduce:
  // stop the services in the order of the manifest, or stop the unit first.
  test("stops blue's orchestrator last, once its workers have finished", async () => {
    const server = new FakeServer()
    const orchestrator = release.services.find(({ name }) => name === "orchestrator")!
    await liveInBlue(server, {
      ...release,
      services: [
        ...release.services,
        { ...orchestrator, name: "workers", kind: "workers", instances: 3 },
      ],
    })
    server.pendingMigrations = true
    server.sleep = async (ms) => {
      server.calls.push(`sleep ${ms}`)
    }

    await runRelease(plan(), server, { home, user: "deploy" })

    const migrate = server.calls.indexOf("bun sixb check --migrate --lake")
    const stopping = server.calls.slice(0, migrate).filter((call) => /stop|sleep/.test(call))
    expect(stopping).toEqual([
      "blue stop web",
      "blue stop workers",
      "blue stop watcher",
      "sleep 2000",
      "blue stop orchestrator",
      "systemctl stop sixb-northline@blue.service",
    ])
    // Three workers stop one after the other: giving up earlier would stop the orchestrator first.
    expect(server.timeouts.get("blue stop workers")).toBeGreaterThan(
      3 * orchestrator.process.killTimeoutMs
    )
  })

  // The app is down until both have stopped. Reproduce: stop the services one after the other; the
  // workers are then asked only once the agents have stopped, and this waits for them forever.
  test("stops blue's agents and workers together", async () => {
    const server = new FakeServer()
    const web = release.services.find(({ name }) => name === "web")!
    await liveInBlue(server, {
      ...release,
      services: [
        ...release.services,
        { ...web, name: "agents", kind: "agents" },
        { ...web, name: "workers", kind: "workers" },
      ],
    })
    server.pendingMigrations = true

    const bothAsked = Promise.withResolvers<void>()
    const supervise = server.supervise.bind(server)
    server.supervise = async (runDir, command, service, options) => {
      await supervise(runDir, command, service, options)
      if (service === "workers") bothAsked.resolve()
      if (service === "agents") await bothAsked.promise
    }

    await runRelease(plan(), server, { home, user: "deploy" })

    const migrate = server.calls.indexOf("bun sixb check --migrate --lake")
    expect(server.calls.slice(0, migrate).filter((call) => call.startsWith("blue stop"))).toEqual([
      "blue stop web",
      "blue stop agents",
      "blue stop workers",
      "blue stop watcher",
      "blue stop orchestrator",
    ])
  })

  // Reproduce: drop the undo that starts blue again; a release that fails after migrating then
  // leaves nothing serving. Or have `startLive` return "whole" without asking `/ready`: blue's
  // orchestrator then runs on a database newer than it.
  test("starts blue's web server alone when the release fails after they ran", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.ready = false

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(server.active).toEqual(new Set(["sixb-northline@blue.service"]))
    expect(server.routedPort()).toBe("3001")
    expect(server.calls.at(-1)).toBe("ready http://127.0.0.1:3001/ready")
    expect(await runningIn(server, "blue")).toEqual(["web"])
    expect(String(error)).toContain("has started again. It serves the app only")
    expect(String(error)).toContain("orchestrator, watcher stay stopped")
    expect(String(error)).toContain("Fix this release and deploy again")
  })

  // PostgreSQL went away as the migration began, and stayed away. Reproduce: leave the status out of
  // `webOnlyNotice`; the deploy then sends people to a backup for a database nothing changed.
  for (const [what, reason, said] of [
    ["the database is away", "Storage is unreachable.", "its web server says: Storage is unreach"],
    ["the web server is silent", null, "its web server did not answer"],
  ] as const) {
    test(`says no more than it knows when ${what}`, async () => {
      const server = new FakeServer()
      await liveInBlue(server)
      server.pendingMigrations = true
      server.migrateFails = true
      server.ready = false
      server.unready = { status: "unready", reason }

      const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
        (failure: unknown) => failure
      )

      expect(await runningIn(server, "blue")).toEqual(["web"])
      expect(String(error)).toContain(`orchestrator, watcher stay stopped, because ${said}`)
      expect(String(error)).toContain("Check that the database answers, then deploy again")
      expect(String(error)).not.toMatch(/newer|backup/)
    })
  }

  // The database is back, and still what blue knows: the next deploy fails too, and finds that out.
  // Reproduce: pass `live.manifest` as it is to `webOnlyNotice`.
  test("starts all of blue again once the database is back, even if the deploy fails", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.migrateFails = true
    server.ready = false
    server.unready = { status: "unready", reason: "Storage is unreachable." }
    await runRelease(plan(), server, { home, user: "deploy" }).catch(() => {})

    server.ready = true
    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(await runningIn(server, "blue")).toEqual(["web", "orchestrator", "watcher", "watcher"])
    expect(String(error)).toEndWith("stopped for the migration, has started again.")
  })

  // systemd starts a unit it was not told to stop: after a crash of the supervisor, or at boot,
  // which may come while the migrations run. Reproduce: write the manifest in `startLive` only.
  test("leaves nothing but blue's web server to a restart or a reboot", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.ready = false
    const run = server.run.bind(server)
    let startedMeanwhile: string[] = []
    server.run = async (command, options) => {
      if (command.includes("--migrate")) {
        await server.systemctl("start", "sixb-northline@blue.service")
        startedMeanwhile = await runningIn(server, "blue")
      }
      return run(command, options)
    }

    await runRelease(plan(), server, { home, user: "deploy" }).catch(() => {})
    await server.systemctl("start", "sixb-northline@blue.service")

    expect(startedMeanwhile).toEqual(["web"])
    expect(await runningIn(server, "blue")).toEqual(["web"])
  })

  // The command failed before it changed anything. Reproduce: return "webOnly" from `startLive`
  // whatever `/ready` says.
  test("starts all of blue again once its web server says the database still fits", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.migrateFails = true

    await runRelease(plan(), server, { home, user: "deploy" }).catch(() => {})

    const migrate = server.calls.indexOf("bun sixb check --migrate --lake")
    expect(server.calls.slice(migrate + 1)).toEqual([
      "systemctl start sixb-northline@blue.service",
      "ready http://127.0.0.1:3001/ready",
      "blue stop web",
      "systemctl stop sixb-northline@blue.service",
      "systemctl start sixb-northline@blue.service",
    ])
    expect(await runningIn(server, "blue")).toEqual(["web", "orchestrator", "watcher", "watcher"])
  })

  test("starts everything with the fixed release, and nothing of blue beside it", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.ready = false
    await runRelease(plan(), server, { home, user: "deploy" }).catch(() => {})

    server.pendingMigrations = false
    server.ready = true
    server.calls.length = 0
    await mkdir(join(home, "northline", "releases", "r3", PROJECT), { recursive: true })
    await runRelease(plan({ releaseId: "r3" }), server, { home, user: "deploy" })

    expect(await runningIn(server, "green")).toEqual(["web", "orchestrator", "watcher", "watcher"])
    expect(server.calls.filter((call) => call.startsWith("blue start"))).toEqual([])
    expect(server.routedPort()).toBe("3011")
  })

  // The database is already migrated, so blue keeps serving beside this deploy, which moves the
  // singletons back as it fails. Reproduce: leave `heldBack` in the manifest's `services`.
  test("keeps the rest of blue stopped when the next release fails too, and says so", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.ready = false
    await runRelease(plan(), server, { home, user: "deploy" }).catch(() => {})

    server.pendingMigrations = false
    server.readiness = async (url) =>
      url.includes(":3001") ? { status: "outdated" } : { status: "ready" }
    server.crashes.add("orchestrator")
    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("still serving. It serves the app only: the database is newer")
    expect(await runningIn(server, "blue")).toEqual(["web"])
  })

  // Nothing says whether it fits. Reproduce: drop the refusal from `startLive`.
  test("keeps a release without a web server stopped", async () => {
    const server = new FakeServer()
    await liveInBlue(server, {
      ...release,
      services: release.services.filter(({ name }) => name !== "web"),
    })
    server.pendingMigrations = true
    server.migrateFails = true

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(server.active).toEqual(new Set())
    expect(server.printed.join("\n")).toContain(
      "it has no web server to tell whether it still fits"
    )
    expect(String(error)).toContain("didn't start again: see why above")
  })

  // A deploy that retyped a property both ways (string to double) and failed after recording it:
  // blue's roles refuse the recorded shape and exit. Reproduce: drop the health check from
  // `startLive`; the deploy then says blue started again over services that never stayed up.
  test("says blue didn't start again when its services don't stay up", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.crashes.add("web")

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain(
      "The previous release, stopped for the migration, didn't start again: see why above."
    )
    expect(String(error)).not.toContain("has started again")
    expect(server.printed.join("\n")).toContain("[SshTarget] web did not stay up.")
  })

  // Reproduce: drop the marker read in `runRelease`; blue then starts again on objects a run has
  // half rewritten, whatever the failed command's exit code says.
  test("keeps blue stopped when the migrating command fails after a run started", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.migrationRuns = true
    server.migrateFails = true

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("The previous release stays stopped: an ontology migration ran")
    expect(server.printed.join("\n")).toContain("the deploy only goes forward")
    expect(server.active).toEqual(new Set())
    // Not at the next boot either.
    expect(server.enabled).toEqual(new Set())
  })

  // The first upgrade with a storage migration and a removal: `--check` says 3, and only the
  // marker tells that the run applied. Reproduce: read the marker only after a failed command.
  test("keeps blue stopped when the release fails after its migrations applied", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.migrationRuns = true
    server.ready = false

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("The previous release stays stopped: an ontology migration ran")
    expect(server.active).not.toContain("sixb-northline@blue.service")
  })

  test("starts blue again when the migrating command fails before its point of no return", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.pendingMigrations = true
    server.migrateFails = true

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toEndWith(
      "The previous release, stopped for the migration, has started again."
    )
    expect(server.active).toEqual(new Set(["sixb-northline@blue.service"]))
  })

  // Reproduce: treat exit 4 of `--check` like 0 in `pendingMigrations`; blue then serves while
  // the run it was stopped for is resumed.
  test("stops blue for a run an earlier deploy left under way, then finishes it", async () => {
    const server = new FakeServer()
    await liveInBlue(server)
    server.migrationApplying = true

    await runRelease(plan(), server, { home, user: "deploy" })

    const migrate = server.calls.indexOf("bun sixb check --migrate --lake")
    const stop = server.calls.indexOf("systemctl stop sixb-northline@blue.service")
    expect(stop).toBeGreaterThan(-1)
    expect(stop).toBeLessThan(migrate)
    expect(server.routedPort()).toBe("3011")
  })

  test("without any, blue keeps serving throughout", async () => {
    const server = new FakeServer()
    await liveInBlue(server)

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(server.calls).not.toContain("systemctl stop sixb-northline@blue.service")
    expect(server.calls).toContain("systemctl stop --no-block sixb-northline@blue.service")
  })
})

describe("the first web release over one with an app and an API", () => {
  const appOrigin = "https://northline-app.example.com"
  const apiOrigin = "https://northline-api.example.com"
  const origins = { SIXB_APP_PUBLIC_ORIGIN: appOrigin, SIXB_API_PUBLIC_ORIGIN: apiOrigin }

  /** What a release from before `web` ran: the app and the API on their default domains. */
  function appAndApi(services: readonly ("app" | "api")[]): DeployRelease {
    const [web, ...others] = release.services
    const http = web?.http
    if (!web || !http) throw new Error("The fixture's first service is web.")

    return {
      ...release,
      env: { ...release.env, ...origins },
      services: [
        ...services.map((name, index) => ({
          ...web,
          name,
          command: {
            program: "sixb" as const,
            args: ["serve", name, "--port", String(3001 + index)],
          },
          env: { ...web.env, ...origins },
          http: {
            ...http,
            port: 3001 + index,
            domain: `northline-${name}.example.com`,
            publicOrigin: `https://northline-${name}.example.com`,
          },
        })),
        ...others,
      ],
    }
  }

  function webOn(domain: string): DeployRelease {
    return {
      ...release,
      services: release.services.map((service) =>
        service.http
          ? { ...service, http: { ...service.http, domain, publicOrigin: `https://${domain}` } }
          : service
      ),
    }
  }

  // Reproduce: drop `assertKeepsBrowserDomain` from `runRelease`; the deploy then builds and
  // moves the routes to example.com, and northline-app.example.com stops answering.
  test("refuses to move off the app's domain before building or stopping anything", async () => {
    const server = new FakeServer()
    await liveInBlue(server, appAndApi(["app", "api"]))

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (caught: unknown) => caught
    )

    expect(String(error)).toContain("would stop serving northline-app.example.com")
    expect(String(error)).toContain('`services.web.domain` to "northline-app.example.com"')
    expect(server.calls).toEqual([])
    expect(server.active.has("sixb-northline@blue.service")).toBe(true)
  })

  test("keeps the API's domain when the live release served the API alone", async () => {
    const server = new FakeServer()
    await liveInBlue(server, appAndApi(["api"]))

    const error = await runRelease(plan(), server, { home, user: "deploy" }).catch(
      (caught: unknown) => caught
    )

    expect(String(error)).toContain("would stop serving northline-api.example.com")
  })

  test("deploys when web keeps the app's domain", async () => {
    const server = new FakeServer()
    await liveInBlue(server, appAndApi(["app", "api"]))

    await runRelease(plan({ release: webOn("northline-app.example.com") }), server, {
      home,
      user: "deploy",
    })

    expect(server.routes).toContain("northline-app.example.com {")
    expect(server.calls).toContain("systemctl start sixb-northline@green.service")
  })

  test("lets a web release move to another domain", async () => {
    const server = new FakeServer()
    await liveInBlue(server, webOn("northline-app.example.com"))

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(server.routedPort()).toBe("3011")
  })
})

describe("the first slot deploy on a server from before slots", () => {
  // Reproduce: look only at `live-slot` in findLive; the old service then keeps serving and the
  // new one fails to bind its ports.
  test("adopts the running service as the live slot, then retires it", async () => {
    const server = new FakeServer()
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    const legacy = legacyLayout(layout)
    await legacyInGreen(server)

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(server.calls).toContain("systemctl start sixb-northline@blue.service")
    expect(server.calls).toContain(`${layout.ctl} stop orchestrator`)
    expect(server.routedPort()).toBe("3001")
    expect(server.calls).toContain("systemctl stop --no-block sixb-northline.service")
    expect(server.calls).toContain("systemctl disable sixb-northline.service")
    expect(await readlink(layout.code)).toBe("current")
    expect(
      await readFile(join(layout.releasesDir, "legacy", PROJECT, "package.json"), "utf8")
    ).toBe("{}")
    expect(await Bun.file(legacy.unitPath).exists()).toBe(false)
    expect(await Bun.file(join(layout.deployDir, "ports.txt")).exists()).toBe(false)
  })

  // Reproduce: pass retire what still serves instead of what was live; the old service stays
  // enabled and starts beside the slot at the next boot.
  // Reproduce: disable the old service after writing `ctl` or enabling blue; a crash in between
  // then boots both, two supervisors on blue's manifest.
  test("disables the old service before `ctl` names blue or blue starts at boot", async () => {
    const server = new FakeServer()
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    await legacyInGreen(server)
    await writeFile(layout.ctl, "the old service's ctl")
    let ctlAtDisable = ""
    const systemctl = server.systemctl.bind(server)
    server.systemctl = async (...args: string[]) => {
      if (args.join(" ") === "disable sixb-northline.service" && !ctlAtDisable) {
        ctlAtDisable = await readFile(layout.ctl, "utf8")
      }
      return systemctl(...args)
    }

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(ctlAtDisable).toBe("the old service's ctl")
    expect(server.calls.indexOf("systemctl disable sixb-northline.service")).toBeLessThan(
      server.calls.indexOf("systemctl enable sixb-northline@blue.service")
    )
  })

  // Reproduce: leave the previous manifest's release out of `keep` in cleanUp; a server main
  // deployed then loses the folder its old service is still draining from.
  test("keeps the release the old service drains from", async () => {
    const server = new FakeServer()
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    await legacyInGreen(server)
    // Main already ran releases: its service runs from `releases/x`, which its manifest names.
    await oldReleases("x", "older")

    await runRelease(plan(), server, { home, user: "deploy" })

    expect((await readdir(layout.releasesDir)).sort()).toEqual(["legacy", "r2", "x"])
  })

  // Reproduce: retire the old service in "Start new release"; a release that then fails leaves no
  // unit or manifest to bring the old deployment back with.
  test("leaves a failed old service as it was when the new release fails", async () => {
    const server = new FakeServer()
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    const legacy = legacyLayout(layout)
    await legacyInGreen(server)
    server.active.delete(legacy.unit)
    server.ready = false

    await runRelease(plan(), server, { home, user: "deploy" }).catch(() => {})

    expect(await Bun.file(legacy.unitPath).exists()).toBe(true)
    expect(await Bun.file(legacy.manifest).exists()).toBe(true)
  })

  // Reproduce: read the old service's slot from `manifest.slot` alone; one on the green ports
  // without it then has the new release start on the ports it holds.
  test("takes the slot whose ports the old service does not listen on", async () => {
    const server = new FakeServer()
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    await legacyInGreen(server)
    const { slot: _slot, ...withoutSlot } = JSON.parse(
      await readFile(legacyLayout(layout).manifest, "utf8")
    )
    await writeFile(legacyLayout(layout).manifest, JSON.stringify(withoutSlot))

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(server.calls).toContain("systemctl start sixb-northline@blue.service")
  })

  // Reproduce: stop the old unit alone, which signals its orchestrator and its workers at once.
  test("with migrations pending, stops the old service's orchestrator last", async () => {
    const server = new FakeServer()
    await legacyInGreen(server)
    server.pendingMigrations = true

    await runRelease(plan(), server, { home, user: "deploy" })

    const migrate = server.calls.indexOf("bun sixb check --migrate --lake")
    const stopping = server.calls.slice(0, migrate).filter((call) => call.includes(" stop "))
    expect(stopping.slice(-2)).toEqual([
      expect.stringMatching(/ctl stop orchestrator$/),
      "systemctl stop sixb-northline.service",
    ])
    expect(stopping.length).toBeGreaterThan(2)
  })

  test("with migrations pending, still retires the service it stopped", async () => {
    const server = new FakeServer()
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    const legacy = legacyLayout(layout)
    await legacyInGreen(server)
    server.pendingMigrations = true

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(server.calls).toContain("systemctl disable sixb-northline.service")
    expect(await Bun.file(legacy.unitPath).exists()).toBe(false)
    expect(await Bun.file(join(layout.deployDir, "ports.txt")).exists()).toBe(false)
  })

  // Reproduce: drop the `retireLegacy` call from "Start new release"; the next deploy then starts
  // green on the ports the old service still drains on.
  test("keeps its files while it drains, and the next deploy stops it first", async () => {
    const server = new FakeServer()
    const layout = deploymentLayout({ home, user: "deploy", name: "northline" })
    const legacy = legacyLayout(layout)
    const ports = join(layout.deployDir, "ports.txt")
    await legacyInGreen(server)
    server.drains.add(legacy.unit)

    await runRelease(plan(), server, { home, user: "deploy" })

    expect(server.active.has(legacy.unit)).toBe(true)
    expect(await Bun.file(legacy.unitPath).exists()).toBe(false)
    expect(await Bun.file(ports).exists()).toBe(true)

    await mkdir(join(layout.releasesDir, "r3", PROJECT), { recursive: true })
    server.calls.length = 0
    await runRelease(plan({ releaseId: "r3" }), server, { home, user: "deploy" })

    const startGreen = server.calls.indexOf("systemctl start sixb-northline@green.service")
    expect(server.calls.indexOf(`systemctl stop ${legacy.unit}`)).toBeGreaterThan(-1)
    expect(server.calls.indexOf(`systemctl stop ${legacy.unit}`)).toBeLessThan(startGreen)
    expect(server.active.has(legacy.unit)).toBe(false)
    expect(await Bun.file(ports).exists()).toBe(false)
  })
})

describe("a branch's preview", () => {
  const CHURN = "feature-churn-1a2b3c4d"

  function previewPlan(namespace: string, max = 3, memory = "2G"): ReleasePlan {
    const preview = { branch: namespace, namespace, max, memory }
    return plan({ release: { ...release, preview } })
  }

  function previewLayout(namespace: string) {
    return deploymentLayout({ home, user: "deploy", name: "northline", preview: { namespace } })
  }

  /** Deploys a preview the way the bootstrap leaves it: its release unpacked, its settings beside. */
  async function deployPreview(
    namespace: string,
    options: {
      readonly max?: number
      readonly memory?: string
      readonly takenPorts?: readonly number[]
      readonly routed?: readonly number[]
    } = {}
  ): Promise<FakeServer> {
    const server = new FakeServer()
    server.preview = { namespace }
    for (const port of options.takenPorts ?? []) server.takenPorts.add(port)
    for (const port of options.routed ?? []) server.routed.add(port)
    const layout = previewLayout(namespace)
    await mkdir(join(layout.releasesDir, "r2", PROJECT), { recursive: true })
    await mkdir(layout.deployDir, { recursive: true })
    const plan = previewPlan(namespace, options.max, options.memory)
    await runRelease(plan, server, { home, user: "deploy" })
    return server
  }

  async function portsOf(namespace: string) {
    return JSON.parse(await readFile(previewLayout(namespace).portsFile, "utf8"))
  }

  test("runs in its own folder and units, on ports it claims", async () => {
    const server = await deployPreview(CHURN)

    const layout = previewLayout(CHURN)
    expect(layout.root).toBe(join(home, "northline", "previews", CHURN))
    expect(server.calls).toContain(`systemctl start sixb-northline--${CHURN}@blue.service`)
    expect(server.calls).toContain("ready http://127.0.0.1:3100/ready")
    expect(server.routedPort()).toBe("3100")
    expect(await portsOf(CHURN)).toEqual({ blue: { web: 3100 }, green: { web: 3101 } })
  })

  // Reproduce: drop `mode` from `saveProcessManifest` (`server/manifest.ts`); any account of the server
  // then reads the login of the preview's copy, which is all of production's data.
  test("keeps its manifest, which holds its copy's login, for its account alone", async () => {
    await deployPreview(CHURN)

    const { manifest } = slotLayout(previewLayout(CHURN), "blue")
    expect((await stat(manifest)).mode & 0o777).toBe(0o600)
  })

  // Reproduce: write the limits in the template both slots share (`renderSlotUnit`): systemd applies
  // a push's lower ones to the release that serves, and kills it before the new one is up.
  test("gives a push its limits, and leaves the release that serves its own", async () => {
    const layout = previewLayout(CHURN)
    const limitsOf = (slot: "blue" | "green") => readFile(slotLayout(layout, slot).limits, "utf8")

    await deployPreview(CHURN)
    const serving = await limitsOf("blue")
    expect(serving).toContain(`MemoryMax=${2 * 1024 ** 3}`)

    await writeFile(layout.liveSlotFile, "blue\n")
    await deployPreview(CHURN, { memory: "512M" })

    expect(await limitsOf("green")).toContain(`MemoryMax=${512 * 1024 ** 2}`)
    expect(await limitsOf("blue")).toBe(serving)
    expect(await readFile(layout.unitTemplate, "utf8")).not.toContain("MemoryMax")
  })

  // Reproduce: drop the ports other previews claimed from `claimPreviewPorts` (`server/previews.ts`).
  // One that is stopped, or between two slots, listens on nothing: the next preview takes its ports.
  test("claims ports no other preview has, listening or not, and nothing else holds", async () => {
    await deployPreview("a")
    const server = await deployPreview("b", { takenPorts: [3102] })

    expect(await portsOf("b")).toEqual({ blue: { web: 3103 }, green: { web: 3104 } })
    expect(server.routedPort()).toBe("3103")
  })

  test("keeps the ports it claimed from one deploy to the next", async () => {
    await deployPreview(CHURN)
    const server = await deployPreview(CHURN, { takenPorts: [3100] })

    expect(server.routedPort()).toBe("3101")
    expect(await portsOf(CHURN)).toEqual({ blue: { web: 3100 }, green: { web: 3101 } })
  })

  // Two projects' previews on one server, each under its own account: neither reads what the other
  // claimed, and nothing listens on the port of the slot that rests. Reproduce: return `own` whatever
  // listens, in `claimPreviewPorts` (`server/previews.ts`): each push fails from then on.
  test("starts on another port when one it kept is another account's by now", async () => {
    await deployPreview(CHURN)
    const server = await deployPreview(CHURN, { takenPorts: [3100, 3101, 3102] })

    expect(server.routedPort()).toBe("3103")
    expect(await portsOf(CHURN)).toEqual({ blue: { web: 3100 }, green: { web: 3103 } })
  })

  // Reproduce: ask `isPortFree` alone in `runRelease` (`server/release.ts`): the stopped preview's
  // address then serves another project's.
  test("leaves alone the port of another account's preview that is stopped", async () => {
    const server = await deployPreview(CHURN, { routed: [3100] })

    expect(server.routedPort()).toBe("3101")
    expect(await portsOf(CHURN)).toEqual({ blue: { web: 3101 }, green: { web: 3102 } })
  })

  // Reproduce: count every folder in `deployedPreviews` (`server/previews.ts`): a first deploy that
  // failed takes room for good.
  test("counts the previews that run against `max`, its own aside", async () => {
    await deployPreview("a", { max: 2 })
    await mkdir(join(previewLayout("failed").releasesDir, "r1"), { recursive: true })
    await deployPreview("b", { max: 2 })

    const refused = await deployPreview("c", { max: 2 }).catch((error: unknown) => error)
    expect(String(refused)).toContain("2 previews already run here, and previews.max is 2: a, b.")
    expect(await Bun.file(previewLayout("c").portsFile).exists()).toBe(false)

    await deployPreview("b", { max: 2 })
  })
})

describe("carrying assets", () => {
  test("keeps the previous build's hashed chunks, so open tabs still load them", async () => {
    const previous = join(home, "previous")
    const next = join(home, "next")
    await mkdir(join(previous, ".sixb", "dist", "app", "assets"), { recursive: true })
    await mkdir(join(next, ".sixb", "dist", "app", "assets"), { recursive: true })
    await writeFile(join(previous, ".sixb", "dist", "app", "assets", "chunk-old.js"), "old")
    await writeFile(join(previous, ".sixb", "dist", "app", "index.html"), "old page")
    await writeFile(join(next, ".sixb", "dist", "app", "assets", "chunk-new.js"), "new")
    await writeFile(join(next, ".sixb", "dist", "app", "index.html"), "new page")

    await carryAssets(previous, next)

    const app = join(next, ".sixb", "dist", "app")
    expect(await readFile(join(app, "assets", "chunk-old.js"), "utf8")).toBe("old")
    expect(await readFile(join(app, "index.html"), "utf8")).toBe("new page")
    // Only one generation: the next deploy carries what this build made, not what it carried.
    expect(await readFile(join(next, ".sixb", "dist", ".own-assets"), "utf8")).toBe(
      "assets/chunk-new.js\nindex.html\n"
    )
  })
})
