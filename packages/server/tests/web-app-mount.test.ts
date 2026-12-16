import { describe, expect, test } from "bun:test"
import {
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { SixbServer, type SixbWebAppAttachRuntime } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

function createHost() {
  return new SixbHost({
    id: "web-mount-test",
    ontology: [],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
}

describe("SixbServer webApp mount", () => {
  // Reproduce: drop the `!isSixbServerPath(...)` branch in `startApiServer`; non-API paths fall
  // through to Elysia and return 404 instead of the mounted web app.
  test("serves API, WebSocket, and mounted webApp routes on one Bun.serve", async () => {
    let attached: SixbWebAppAttachRuntime | undefined
    let version = 1

    const server = new SixbServer({
      host: createHost(),
      hostname: "127.0.0.1",
      port: 0,
      quiet: true,
      ontologyMaintenance: false,
      browser: createTestBrowserPolicy(),
      webApp: {
        routes: () => ({
          "/__sixb/version": new Response(`v${version}`),
          // Reproduce: drop `appRoutes` in `startApiServer`; the app's file answers `/health`.
          "/health": new Response("app's file"),
        }),
        fetch(request) {
          const url = new URL(request.url)
          return new Response(`app:${url.pathname}`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          })
        },
        attach(runtime) {
          attached = runtime
        },
      },
    })

    await server.start()
    const base = `http://127.0.0.1:${server.getPort()}`
    try {
      expect(attached).toBeDefined()
      expect((attached as SixbWebAppAttachRuntime).internalOrigin).toBe(base)

      // Server-owned paths still go to Elysia.
      const health = await fetch(`${base}/health`)
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ status: "ok" })

      const project = await fetch(`${base}/api/project`)
      expect(project.status).toBe(200)
      // Decoded as the API reads it: never the app's.
      expect((await fetch(`${base}/%61pi/project`)).status).not.toBe(200)
      expect(await (await fetch(`${base}/%61pi/project`)).text()).not.toContain("app:")

      // Non-API paths go to the mounted webApp handler and static routes.
      const home = await fetch(`${base}/`)
      expect(home.status).toBe(200)
      expect(await home.text()).toBe("app:/")

      const deepLink = await fetch(`${base}/objects/Customer/123`)
      expect(deepLink.status).toBe(200)
      expect(await deepLink.text()).toBe("app:/objects/Customer/123")

      const routeBefore = await fetch(`${base}/__sixb/version`)
      expect(await routeBefore.text()).toBe("v1")

      // Reloading updates Bun.serve routes in place on the shared server.
      version = 2
      ;(attached as SixbWebAppAttachRuntime).reload()
      const routeAfter = await fetch(`${base}/__sixb/version`)
      expect(await routeAfter.text()).toBe("v2")
    } finally {
      await server.stop({ timeoutMs: 0 })
    }
  })
})
