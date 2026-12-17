import { expect, test } from "bun:test"
import {
  defineAction,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

// Bun keeps a timeout a route set on its socket once the response ends, so the connection's next
// requests would inherit it, and a kept-alive connection could stay idle for good. That the
// timeout reaches Bun at all is request-idle-timeout.e2e.ts's.
//
// Removal proof: return the response as it is in `closeAfterOwnTimeout`; the Action's connection
// stays open.
test("closes the connection of a request whose route set its idle timeout", async () => {
  const quick = defineAction("quick")
    .params({})
    .writeback(() => {})
  const host = new SixbHost({
    id: "request-idle-timeout",
    ontology: [],
    actions: [quick],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  const server = new SixbServer({
    host,
    port: 0,
    hostname: "127.0.0.1",
    quiet: true,
    browser: createTestBrowserPolicy(),
  })

  await server.start()
  try {
    const api = `http://127.0.0.1:${server.getPort()}`

    // An Action may outlast Bun's 10 seconds, so its route lifts the timeout.
    const action = await fetch(`${api}/api/actions/quick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "act_quick" }),
    })
    expect(action.status).toBe(200)
    expect(action.headers.get("connection")).toBe("close")
    expect(await action.json()).toMatchObject({ id: "act_quick", status: "succeeded" })

    // Listing them keeps Bun's timeout, and its connection.
    const listed = await fetch(`${api}/api/actions`)
    expect(listed.status).toBe(200)
    expect(listed.headers.get("connection")).not.toBe("close")
    await listed.body?.cancel()
  } finally {
    await server.stop()
  }
})
