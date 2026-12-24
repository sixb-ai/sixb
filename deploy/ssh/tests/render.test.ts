import { describe, expect, test } from "bun:test"
import type { DeployRelease } from "@sixb/core/deploy"
import { deploymentLayout, releaseLayout, SLOT_PORTS, slotLayout } from "../src/layout"
import {
  releaseForSlot,
  renderCaddySnippet,
  renderCtl,
  renderLauncher,
  renderProcessManifest,
  renderSlotLimits,
  renderSlotUnit,
} from "../src/render"
import { release } from "./fixtures/release"

const layout = deploymentLayout({ home: "/home/deploy", user: "deploy", name: "northline" })
const green = slotLayout(layout, "green")
const next = releaseLayout(layout, {
  id: "r1",
  projectPath: "examples/northline",
  bunVersion: "1.4.2",
})

function manifestFor(candidate: DeployRelease, holdExclusive = false) {
  return renderProcessManifest(releaseForSlot(candidate, SLOT_PORTS.green), {
    layout,
    slot: green,
    release: next,
    projectSixb: `${next.project}/node_modules/@sixb/sixb/src/index.ts`,
    holdExclusive,
  })
}

describe("deployment files", () => {
  test("keep a deployment in one folder, each slot's state in its own, and Bun per version", () => {
    expect(next.project).toBe("/home/deploy/northline/releases/r1/examples/northline")
    expect(next.bun).toBe("/home/deploy/.sixb/bun/1.4.2/bun")
    expect(layout.currentLink).toBe("/home/deploy/northline/current")
    expect(layout.sharedEnv).toBe("/home/deploy/northline/shared/.env")
    expect(layout.unitTemplate).toBe("/home/deploy/.config/systemd/user/sixb-northline@.service")
    expect(layout.caddySnippet).toBe("/etc/caddy/sixb.d/deploy/northline.caddy")
    expect(green).toEqual({
      slot: "green",
      unit: "sixb-northline@green.service",
      limits: "/home/deploy/.config/systemd/user/sixb-northline@green.service.d/limits.conf",
      manifest: "/home/deploy/northline/deploy/green.json",
      launcher: "/home/deploy/northline/deploy/green",
      runDir: "/home/deploy/northline/run/green",
      logDir: "/home/deploy/northline/run/green/logs",
    })
  })

  test("run Sixb services from their release folder, on their slot's ports", () => {
    const manifest = manifestFor(release)

    expect(manifest).toMatchObject({ slot: "green", cwd: next.project, runDir: green.runDir })
    expect(manifest.holdExclusive).toBeUndefined()
    expect(manifest.services[0]).toMatchObject({
      kind: "http",
      processName: "northline-web",
      command: next.bun,
      args: [
        `${next.project}/node_modules/@sixb/sixb/src/index.ts`,
        "serve",
        "web",
        "--host",
        "127.0.0.1",
        "--port",
        "3011",
      ],
      env: { NODE_ENV: "production", POSTGRES_POOL_MAX: "6", SIXB_DRAIN_TIMEOUT_MS: "290000" },
    })
    expect(manifest.services.at(-1)).toMatchObject({
      kind: "script",
      command: next.bun,
      args: ["scripts/watch.ts"],
      instances: 2,
      maxMemory: "256M",
    })
    expect(manifestFor(release, true).holdExclusive).toBe(true)
  })

  // Reproduce: give `serviceEnvWithDrain` a fixed 290000 again; a 15-minute kill timeout then
  // still drains for 290 seconds.
  test("drain a retiring web server until just before the supervisor's SIGINT", () => {
    const web = release.services[0]
    if (!web) throw new Error("The fixture has a web service.")
    const longTurns: DeployRelease = {
      ...release,
      services: [{ ...web, process: { ...web.process, killTimeoutMs: 900_000 } }],
    }

    expect(manifestFor(release).services[0]?.env.SIXB_DRAIN_TIMEOUT_MS).toBe("290000")
    expect(manifestFor(longTurns).services[0]?.env.SIXB_DRAIN_TIMEOUT_MS).toBe("890000")
  })

  // Reproduce: drop hostEnv from renderProcessManifest; every process then assumes it is one of
  // three, and two workers beside the web server and the orchestrator take a third of the memory each.
  test("tell each process how many share the server, its scripts aside, unless the project does", () => {
    const [web] = release.services
    const script = release.services.at(-1)
    if (!web || script?.kind !== "script") throw new Error("The fixture has a web and a script.")

    const workers = { ...web, name: "workers", kind: "workers", instances: 2 } as const
    const stated = { ...workers, env: { ...web.env, SIXB_HOST_PROCESSES: "6" } }
    const hostProcesses = (services: DeployRelease["services"]) =>
      manifestFor({ ...release, services }).services.map(({ env }) => env.SIXB_HOST_PROCESSES)

    expect(hostProcesses([web, workers, script])).toEqual(["3", "3", "3"])
    expect(hostProcesses([web])).toEqual(["1"])
    expect(hostProcesses([web, stated])).toEqual(["3", "6"])
  })

  test("start each slot's supervisor from a template unit that outlasts its drain", () => {
    const unit = renderSlotUnit(release, layout)

    expect(unit).toContain("Description=Sixb deployment northline, %i slot")
    // `/tmp` is memory on Debian 13: what a projection keeps out of memory goes to disk.
    expect(unit).toContain("Environment=TMPDIR=/var/tmp")
    expect(unit).toContain("ExecStart=/home/deploy/northline/deploy/%i")
    expect(unit).toContain("KillMode=mixed")
    expect(unit).toContain("TimeoutStopSec=315")
    expect(unit).toContain("WantedBy=default.target")
  })

  test("cap a preview's processes together, where they read what they may use", () => {
    const preview = { branch: "feature/churn", namespace: "churn", max: 3, memory: "2G" }
    const own = deploymentLayout({
      home: "/home/deploy",
      user: "deploy",
      name: "northline",
      preview,
    })
    const unit = renderSlotUnit({ ...release, preview }, own)

    expect(own.unitTemplate).toEndWith("/sixb-northline--churn@.service")
    expect(own.caddySnippet).toBe("/etc/caddy/sixb.d/deploy/northline--churn.caddy")
    // Its settings are the ones every preview of the project runs with.
    expect(own.sharedEnv).toBe("/home/deploy/northline/shared/.env")
    expect(unit).toContain("Description=Sixb deployment northline--churn, %i slot")
    expect(unit).toContain("ExecStart=/home/deploy/northline/previews/churn/deploy/%i")

    expect(slotLayout(own, "blue").limits).toEndWith(
      "/sixb-northline--churn@blue.service.d/limits.conf"
    )
    const limits = renderSlotLimits({ ...preview, cpu: 0.5 })
    expect(limits).toContain(`[Service]\nMemoryMax=${2 * 1024 ** 3}\nCPUQuota=50%\n`)
    expect(renderSlotLimits(preview)).not.toContain("CPUQuota")
  })

  test("run the release's own server half, with its Bun first on PATH", () => {
    expect(renderLauncher(next, green)).toContain(
      `exec '/home/deploy/.sixb/bun/1.4.2/bun' '${next.project}/node_modules/.bin/sixb-deploy-ssh' 'supervise' --manifest '${green.manifest}'`
    )
    expect(renderCtl(next, green)).toContain(
      `exec '/home/deploy/.sixb/bun/1.4.2/bun' '${next.project}/node_modules/.bin/sixb-deploy-ssh' "$@" --manifest '${green.manifest}'`
    )
    expect(renderCtl(next, green)).toContain("PATH='/home/deploy/.sixb/bun/1.4.2':\"$PATH\"")
  })

  test("route the web domain with JSON compression, dial retries, WebSocket keepalive, and update page", () => {
    const snippet = renderCaddySnippet(release)

    expect(snippet).toContain(
      [
        "example.com {",
        "\tencode {",
        "\t\tzstd",
        "\t\tgzip",
        "\t\tmatch {",
        "\t\t\tstatus 200",
        "\t\t\theader Content-Type application/json*",
        "\t\t}",
        "\t}",
        "\treverse_proxy 127.0.0.1:3001 {",
        "\t\tlb_try_duration 5s",
        "\t\tstream_close_delay 300s",
        "\t}",
        "\thandle_errors 502 503 504 {",
      ].join("\n")
    )
    expect(snippet.match(/handle_errors/g)?.length).toBe(1)
    expect(snippet.match(/\tencode /g)?.length).toBe(1)
  })

  test("route the share domain straight to the unified web service", () => {
    const snippet = renderCaddySnippet({ ...release, shares: { domain: "share.example.com" } })
    const site = snippet.slice(snippet.indexOf("share.example.com {"))

    expect(site).toStartWith(
      [
        "share.example.com {",
        "\tencode {",
        "\t\tzstd",
        "\t\tgzip",
        "\t\tmatch {",
        "\t\t\tstatus 200",
        "\t\t\theader Content-Type application/json*",
        "\t\t}",
        "\t}",
        "\treverse_proxy 127.0.0.1:3001 {",
        "\t\tlb_try_duration 5s",
        "\t\tstream_close_delay 300s",
        "\t}",
        "\thandle_errors 502 503 504 {",
      ].join("\n")
    )
    expect(renderCaddySnippet(release)).not.toContain("share.example.com")
  })

  // Reproduce: leave `stream_close_delay` out of the web site; Caddy's reload then closes every
  // open WebSocket with 1001 before the retiring server can send 1012, and each page shows a drop.
  test("keep WebSockets on the retiring release through Caddy's reload", () => {
    const web = release.services[0]
    if (!web) throw new Error("The fixture has a web service.")
    const longTurns: DeployRelease = {
      ...release,
      services: [{ ...web, process: { ...web.process, killTimeoutMs: 900_000 } }],
    }

    expect(renderCaddySnippet(release)).toContain("\t\tstream_close_delay 300s\n")
    expect(renderCaddySnippet(release).match(/stream_close_delay/g)?.length).toBe(1)
    expect(renderCaddySnippet(longTurns)).toContain("\t\tstream_close_delay 900s\n")
  })
})
