import { describe, expect, test } from "bun:test"
import { createRuntimeCommand, probeNorthlineApi, resolveDevPort } from "../scripts/dev"

describe("Northline development script", () => {
  test("forwards its arguments to the Sixb dev command", () => {
    const command = createRuntimeCommand(["--port", "4100", "--host", "127.0.0.1"])

    expect(command.slice(2)).toEqual(["dev", "--port", "4100", "--host", "127.0.0.1"])
  })

  test("waits for the API on the port Sixb dev was given", () => {
    expect(resolveDevPort([])).toBe(3000)
    expect(resolveDevPort(["--port", "4100"])).toBe(4100)
    expect(resolveDevPort(["--host", "127.0.0.1", "--port=4200"])).toBe(4200)
    expect(() => resolveDevPort(["--port", "web"])).toThrow("--port must be a port number")
  })

  test("accepts readiness only from the Northline project", async () => {
    const requests: string[] = []
    const probe = await probeNorthlineApi("http://localhost:3000/api", async (url) => {
      requests.push(url)
      return Response.json({ id: "northline" })
    })

    expect(requests).toEqual(["http://localhost:3000/api/project"])
    expect(probe).toEqual({ status: "ready" })
  })

  test("identifies a different Sixb project on the port", async () => {
    const probe = await probeNorthlineApi("http://localhost:3000/api", async () =>
      Response.json({ id: "apic" })
    )

    expect(probe).toEqual({ status: "wrong-project", projectId: "apic" })
  })

  test("keeps waiting for an unavailable or malformed API", async () => {
    const unavailable = await probeNorthlineApi("http://localhost:3000/api", async () =>
      Response.json({ error: "starting" }, { status: 503 })
    )
    const malformed = await probeNorthlineApi("http://localhost:3000/api", async () =>
      Response.json({ status: "ok" })
    )

    expect(unavailable).toEqual({ status: "unavailable" })
    expect(malformed).toEqual({ status: "unavailable" })
  })
})
