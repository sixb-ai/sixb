import { afterEach, describe, expect, test } from "bun:test"
import {
  apiDocsUrl,
  apiEventsUrl,
  apiUrl,
  devAppApiBaseUrl,
  resolveBrowserTopology,
  servedUrl,
} from "../src/lib/browser-topology"

const PUBLIC_ORIGIN_ENV = [
  "SIXB_PUBLIC_ORIGIN",
  "SIXB_SHARE_PUBLIC_ORIGIN",
  "SIXB_ALLOWED_ORIGINS",
] as const
const originalEnv = Object.fromEntries(PUBLIC_ORIGIN_ENV.map((name) => [name, process.env[name]]))

describe("browser topology", () => {
  afterEach(() => {
    for (const name of PUBLIC_ORIGIN_ENV) {
      const originalValue = originalEnv[name]
      if (originalValue === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = originalValue
      }
    }
  })

  test("derives one localhost origin on port 3000 for development", () => {
    const topology = resolveBrowserTopology({ role: "dev" })

    expect(topology).toMatchObject({
      // Loopback, not every interface. `--host 0.0.0.0` opts back in for reaching it from a phone.
      host: "127.0.0.1",
      port: 3000,
      publicOrigin: "http://localhost:3000",
      sharePublicOrigin: null,
    })
    expect(topology.allowedBrowserOrigins).toEqual(["http://localhost:3000"])
    expect(servedUrl(topology)).toBe("http://localhost:3000")
    expect(apiUrl(topology)).toBe("http://localhost:3000/api")
    expect(apiDocsUrl(topology)).toBe("http://localhost:3000/docs")
    expect(apiEventsUrl(topology)).toBe("ws://localhost:3000/ws/events")
  })

  test("moves the dev port and inferred origin together with --port", () => {
    const dev = resolveBrowserTopology({ role: "dev", port: "8080" })

    expect(dev).toMatchObject({
      port: 8080,
      publicOrigin: "http://localhost:8080",
      allowedBrowserOrigins: ["http://localhost:8080"],
    })
  })

  test("binds every interface in production", () => {
    process.env.SIXB_PUBLIC_ORIGIN = "https://app.example.com"

    const topology = resolveBrowserTopology({ role: "web" })

    expect(topology).toMatchObject({
      host: "0.0.0.0",
      port: 3000,
      publicOrigin: "https://app.example.com",
    })
    expect(topology.allowedBrowserOrigins).toEqual(["https://app.example.com"])
  })

  test("requires an explicit public origin in production", () => {
    expect(() => resolveBrowserTopology({ role: "web" })).toThrow("SIXB_PUBLIC_ORIGIN")
  })

  test("uses configured production origin, host, and port", () => {
    process.env.SIXB_PUBLIC_ORIGIN = "https://ops.example.com"

    const topology = resolveBrowserTopology({
      role: "web",
      host: "127.0.0.1",
      port: "8080",
    })

    expect(topology).toMatchObject({
      host: "127.0.0.1",
      port: 8080,
      publicOrigin: "https://ops.example.com",
    })
    expect(topology.allowedBrowserOrigins).toEqual(["https://ops.example.com"])
    expect(servedUrl(topology)).toBe("https://ops.example.com")
    expect(apiEventsUrl(topology)).toBe("wss://ops.example.com/ws/events")
  })

  test("admits no browser app origin when apiOnly is set", () => {
    process.env.SIXB_PUBLIC_ORIGIN = "https://api.example.com"

    const topology = resolveBrowserTopology({ role: "web", apiOnly: true })

    expect(topology.publicOrigin).toBe("https://api.example.com")
    expect(topology.allowedBrowserOrigins).toEqual([])
  })

  // Reproduce: drop `listedOrigins` from `resolveBrowserTopology`; an app served elsewhere is
  // refused with "Browser origin is not allowed".
  test("admits an app served elsewhere from SIXB_ALLOWED_ORIGINS, after the role's own", () => {
    process.env.SIXB_PUBLIC_ORIGIN = "https://api.example.com"
    process.env.SIXB_ALLOWED_ORIGINS = "https://shop.example.com, https://admin.example.com/"

    expect(resolveBrowserTopology({ role: "web", apiOnly: true }).allowedBrowserOrigins).toEqual([
      "https://shop.example.com",
      "https://admin.example.com",
    ])
    expect(resolveBrowserTopology({ role: "web" }).allowedBrowserOrigins).toEqual([
      "https://api.example.com",
      "https://shop.example.com",
      "https://admin.example.com",
    ])

    process.env.SIXB_ALLOWED_ORIGINS = "shop.example.com"
    expect(() => resolveBrowserTopology({ role: "web" })).toThrow("SIXB_ALLOWED_ORIGINS")
  })

  // Reproduce: drop `local` from `allowedBrowserOrigins`, or have devAppApiBaseUrl return
  // `undefined`. A page on localhost is refused when it writes, or calls the API on localhost while
  // sign-in and artifact frames answer on the tunnel.
  test("sends a page on localhost to the tunnel's API in development, and admits it there", () => {
    const topology = resolveBrowserTopology({
      role: "dev",
      publicOrigin: "https://tunnel.example.dev",
    })

    expect(topology.publicOrigin).toBe("https://tunnel.example.dev")
    expect(devAppApiBaseUrl(topology)).toBe("https://tunnel.example.dev")
    expect(topology.allowedBrowserOrigins).toEqual([
      "https://tunnel.example.dev",
      "http://localhost:3000",
    ])

    expect(devAppApiBaseUrl(resolveBrowserTopology({ role: "dev", port: "4310" }))).toBeUndefined()
  })

  test("opens shared links on a deployment's share domain, and on the app in development", () => {
    process.env.SIXB_PUBLIC_ORIGIN = "https://app.example.com"
    process.env.SIXB_SHARE_PUBLIC_ORIGIN = "https://share.example.com/"

    expect(resolveBrowserTopology({ role: "web" }).sharePublicOrigin).toBe(
      "https://share.example.com"
    )
    expect(resolveBrowserTopology({ role: "dev" }).sharePublicOrigin).toBeNull()
    // Not a browser origin of the API's: the share domain's pages never hold a member's session.
    expect(resolveBrowserTopology({ role: "web" }).allowedBrowserOrigins).toEqual([
      "https://app.example.com",
    ])

    process.env.SIXB_SHARE_PUBLIC_ORIGIN = "https://share.example.com/s"
    expect(() => resolveBrowserTopology({ role: "web" })).toThrow("must be an origin")
  })

  test("names the flag the operator typed when a port is invalid", () => {
    expect(() => resolveBrowserTopology({ role: "web", port: "abc" })).toThrow(
      "--port must be a valid TCP port"
    )
  })

  test("rejects full URLs where a public origin is expected", () => {
    expect(() =>
      resolveBrowserTopology({ role: "dev", publicOrigin: "https://app.example.com/api" })
    ).toThrow("must be an origin")
  })
})
