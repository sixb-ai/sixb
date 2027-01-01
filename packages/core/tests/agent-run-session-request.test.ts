import { afterEach, describe, expect, jest, test } from "bun:test"
import { lostConnectionCode } from "../src/agents/model-call-retry"
import {
  JSON_LINES,
  SESSION_HEARTBEAT_MS,
  withHeartbeats,
} from "../src/agents/run-session-heartbeat"
import {
  requestBytes,
  requestResult,
  requestStream,
  type SendRequest,
  type ServerRequest,
} from "../src/agents/run-session-request"
import { underFakeTime } from "./helpers/fake-time"

// How a runner's request reaches its server over a network that drops, sleeps and goes silent, and
// how the server says it is still there.

const url = new URL("http://sixb.test/api/agent-runs/run-1/session/plan")
const asked = (over: Partial<ServerRequest> = {}): ServerRequest => ({
  url,
  method: "POST",
  headers: {},
  body: "{}",
  ...over,
})
const lost = (code: string) => Object.assign(new TypeError(code), { code })
const answer = (body: unknown, status = 200) =>
  new Response(`${JSON.stringify(body)}\n`, { status })

/** Sends that go as `steps` says, one each, the last for every send after it. */
function sending(...steps: ((request: Request) => Response | Promise<Response>)[]) {
  const sent: Request[] = []
  const send: SendRequest = async (request) => {
    sent.push(request)
    const step = steps[Math.min(sent.length, steps.length) - 1]
    if (!step) throw new Error("No send expected.")
    return Promise.race([step(request), silent(request)])
  }
  return { send, sent }
}
const fails = (code: string) => () => Promise.reject(lost(code))

/** A send whose connection never says anything, until the request is given up. */
const silent = (request: Request) =>
  new Promise<Response>((_resolve, reject) => {
    request.signal.addEventListener("abort", () => reject(request.signal.reason))
  })

afterEach(() => {
  jest.useRealTimers()
})

describe("a request whose connection is lost", () => {
  // Guard proof: rethrow every error from requestAgain; one dropped request then fails the turn.
  // For ENOTFOUND alone, read only lostConnectionCode there; a computer briefly offline fails it.
  test.each([
    ["reset", fails("ECONNRESET")],
    ["never opened, as the server restarts", fails("ECONNREFUSED")],
    ["offline, where no host is found", fails("ENOTFOUND")],
    ["answered by a proxy", () => new Response("<html>Bad gateway</html>", { status: 502 })],
    ["cut short", () => new Response('{"result":{"mod')],
  ])("is made again: %s", async (_how, failure) => {
    jest.useFakeTimers()
    const { send, sent } = sending(failure, () => answer({ result: "planned" }))

    expect(await underFakeTime(requestResult<string>(send, asked()))).toBe("planned")
    expect(sent).toHaveLength(2)
  })

  // Guard proof: count the wait by the clock, or halve the tries; a request that meets a server
  // restart, or a run's whole lease offline, then gives up while the run still holds.
  test("is made again for about a minute, then says the project is out of reach", async () => {
    jest.useFakeTimers()
    const { send, sent } = sending(fails("ENOTFOUND"))
    const started = Date.now()

    const error = await underFakeTime(
      requestResult(send, asked()).catch((caught: unknown) => caught)
    )

    expect(error).toHaveProperty("message", "[Sixb] The project could not be reached.")
    expect(sent.length).toBeGreaterThan(5)
    expect(Date.now() - started).toBeGreaterThan(55_000)
    expect(Date.now() - started).toBeLessThan(90_000)
    // Nor does a model call ask again what was asked again for a minute.
    expect(lostConnectionCode(error)).toBeUndefined()
  })

  test("is not made again for an answer the session gave, whatever it says", async () => {
    // The model's provider broke off: its loop asks again, as it does in process.
    const wire = { error: { kind: "ModelConnectionLost", message: "Lost.", code: "ECONNRESET" } }
    const { send, sent } = sending(() => answer(wire, 502))

    const error = await requestResult(send, asked()).catch((caught) => caught)
    expect(lostConnectionCode(error)).toBe("ECONNRESET")
    expect(sent).toHaveLength(1)
  })

  // Guard proof: treat `unopened` as `lost`; a tool whose answer was lost runs a second time.
  test("runs what must not run twice again only when none of it arrived", async () => {
    jest.useFakeTimers()
    const arrived = sending(fails("ECONNRESET"), () => answer({ result: "twice" }))
    const once = asked({ repeat: "unopened" })
    await expect(requestResult(arrived.send, once)).rejects.toThrow("connection to the project")
    expect(arrived.sent).toHaveLength(1)

    const unopened = sending(fails("ENOTFOUND"), () => answer({ result: "ran" }))
    expect(await underFakeTime(requestResult<string>(unopened.send, once))).toBe("ran")
  })

  test("stops as soon as its caller does", async () => {
    const stop = new AbortController()
    const { send, sent } = sending(() => {
      setTimeout(() => stop.abort(new Error("Stopped.")), 0)
      return Promise.reject(lost("ECONNRESET"))
    })
    await expect(requestResult(send, asked({ signal: stop.signal }))).rejects.toThrow("Stopped.")
    expect(sent).toHaveLength(1)
  })

  test("reads a file again from its start when it breaks off midway", async () => {
    jest.useFakeTimers()
    const cut = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array([1]))
            controller.error(lost("ECONNRESET"))
          },
        })
      )
    const { send } = sending(cut, () => new Response(new Uint8Array([1, 2, 3])))
    expect([...(await underFakeTime(requestBytes(send, asked({ method: "GET" }))))]).toEqual([
      1, 2, 3,
    ])
  })
})

describe("a connection that goes silent", () => {
  // Guard proof: send without watching the silence; the request waits for good, as the turn did
  // after its computer changed networks.
  test("counts as lost, before its answer and within it", async () => {
    jest.useFakeTimers()
    const { send, sent } = sending(silent, () => answer({ result: "answered" }))
    const started = Date.now()
    expect(await underFakeTime(requestResult<string>(send, asked({ silenceMs: 30_000 })))).toBe(
      "answered"
    )
    expect(sent).toHaveLength(2)
    expect(Date.now() - started).toBeLessThan(40_000)

    const { send: sendStream } = sending(
      (request) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"event":1}\n'))
              request.signal.addEventListener("abort", () =>
                controller.error(request.signal.reason)
              )
            },
          })
        )
    )
    const reader = (await requestStream(sendStream, asked({ silenceMs: 30_000 }))).getReader()
    expect((await reader.read()).done).toBe(false)
    const error = await underFakeTime(reader.read().catch((caught) => caught))
    // As a lost connection, which the model loop asks again.
    expect(lostConnectionCode(error)).toBe("ETIMEDOUT")
  })

  // Guard proof: drop the body's share of the wait; a slow upload is taken for a dead connection.
  test("waits longer for a large body to go up", async () => {
    jest.useFakeTimers()
    const { send, sent } = sending(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60_000))
      return answer({ result: "stored" })
    })
    const body = new Uint8Array(5 * 1024 * 1024)
    expect(
      await underFakeTime(requestResult<string>(send, asked({ body, silenceMs: 30_000 })))
    ).toBe("stored")
    expect(sent).toHaveLength(1)
  })
})

describe("an answer still being made", () => {
  const never = () => {}
  const later = (ms: number, response: () => Response) =>
    new Promise<Response>((resolve) => setTimeout(() => resolve(response()), ms))

  // Guard proof: return the answer as it is from withHeartbeats; the runner takes a tool that runs
  // for minutes for a dead connection, and never hears what it returned.
  test("keeps its runner waiting however long it takes, and arrives whole", async () => {
    jest.useFakeTimers()
    const { send, sent } = sending(() =>
      withHeartbeats(
        later(5 * 60_000, () => answer({ result: "built" })),
        never
      )
    )
    const waiting = requestResult<string>(send, asked({ silenceMs: 3 * SESSION_HEARTBEAT_MS }))
    expect(await underFakeTime(waiting, 1_000)).toBe("built")
    expect(sent).toHaveLength(1)
  })

  test("still throws the error it ends in", async () => {
    jest.useFakeTimers()
    const refused = { error: { kind: "AgentRunRefusedError", message: "Not this one." } }
    const { send } = sending(() =>
      withHeartbeats(
        later(60_000, () => answer(refused, 400)),
        never
      )
    )
    await expect(underFakeTime(requestResult(send, asked()), 1_000)).rejects.toThrow(
      "Not this one."
    )
  })

  test("leaves one that is ready as it is", async () => {
    const ready = answer({ result: 1 }, 409)
    expect(await withHeartbeats(Promise.resolve(ready), never)).toBe(ready)
  })

  // Guard proof: send a heartbeat whatever the last chunk ended with; the line it lands in, one of
  // a model's events, no longer parses.
  test("beats between a stream's lines, never inside one", async () => {
    jest.useFakeTimers()
    const chunks = ['{"event":"a"}\n', '{"event":', '"b"}\n']
    const lines = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunk = chunks.shift()
        if (chunk === undefined) return controller.close()
        await new Promise((resolve) => setTimeout(resolve, 25_000))
        controller.enqueue(new TextEncoder().encode(chunk))
      },
    })
    const response = await withHeartbeats(
      Promise.resolve(new Response(lines, { headers: { "content-type": JSON_LINES } })),
      never
    )
    expect(await underFakeTime(response.text(), 1_000)).toBe(
      '\n\n{"event":"a"}\n\n\n{"event":"b"}\n'
    )
  })

  // Guard proof: drop `gone` from the stream's cancel; a tool goes on for a runner that left.
  test("hears its runner leave", async () => {
    jest.useFakeTimers()
    const left: unknown[] = []
    const response = await underFakeTime(
      withHeartbeats(
        later(60_000, () => answer({ result: 1 })),
        (reason) => left.push(reason)
      )
    )
    void response.body?.cancel("closed")
    expect(left).toEqual(["closed"])
  })
})
