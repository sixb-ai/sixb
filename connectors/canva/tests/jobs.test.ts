import { afterEach, describe, expect, jest, test } from "bun:test"
import { CanvaJobError } from "../src"
import { connect, json, recordFetch, rejection } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  // A fake-timer test that times out never reaches its own cleanup.
  jest.useRealTimers()
})

const running = { id: "J1", status: "in_progress" } as const
const exported = { id: "J1", status: "success", urls: ["https://export.test/1.png"] }

/** Fires the polling timers one after the other until the wait is over. */
async function runTimers<T>(wait: Promise<T>): Promise<T> {
  let pending = true
  const settled = wait.finally(() => {
    pending = false
  })
  settled.catch(() => {})

  while (pending) {
    await new Promise((resolve) => setImmediate(resolve))
    jest.advanceTimersToNextTimer()
  }

  return settled
}

describe("Canva jobs", () => {
  test("polls until Canva finishes the job, then returns its result", async () => {
    const calls = recordFetch((_call, index) => json({ job: index < 2 ? running : exported }))
    const canva = await connect()
    jest.useFakeTimers()

    const job = await runTimers(canva.exports.wait(running))

    expect(job.urls).toEqual(["https://export.test/1.png"])
    expect(calls.map((call) => call.url.pathname)).toEqual([
      "/rest/v1/exports/J1",
      "/rest/v1/exports/J1",
      "/rest/v1/exports/J1",
    ])
  })

  test("returns a job that is already finished without asking Canva", async () => {
    const calls = recordFetch(() => json({ job: running }))
    const canva = await connect()

    expect(await canva.exports.wait(exported as never)).toEqual(exported as never)
    expect(calls).toHaveLength(0)
  })

  test("fails with Canva's reason when the job fails", async () => {
    recordFetch(() =>
      json({
        job: {
          id: "J1",
          status: "failed",
          error: { code: "license_required", message: "Premium elements need a license." },
        },
      })
    )
    const canva = await connect()
    jest.useFakeTimers()

    const error = await rejection(runTimers(canva.exports.wait(running)))

    expect(error).toBeInstanceOf(CanvaJobError)
    expect(error).toMatchObject({
      job: "export",
      jobId: "J1",
      code: "license_required",
      message:
        "[SixbCanva] The export job J1 failed (license_required): Premium elements need a license.",
    })
  })

  // The second poll would come 800 ms after the first; it lands on the deadline instead.
  test("gives up at the deadline, after a last poll, and names the job to read again", async () => {
    const polledAt: number[] = []
    jest.useFakeTimers()
    const started = Date.now()
    recordFetch(() => {
      polledAt.push(Date.now() - started)

      return json({ job: running })
    })
    const canva = await connect()

    const error = await rejection(runTimers(canva.exports.wait(running, { timeoutMs: 1_000 })))

    expect(error).toMatchObject({ jobId: "J1", code: "timed_out" })
    expect(polledAt).toEqual([500, 1_000])
  })

  // Under fake timers the poll never comes: only the caller's signal can end the wait.
  test("stops waiting as soon as the caller cancels", async () => {
    const calls = recordFetch(() => json({ job: running }))
    const canva = await connect()
    const caller = new AbortController()
    jest.useFakeTimers()

    let outcome: unknown = "still waiting"
    canva.exports.wait(running, { signal: caller.signal }).catch((error: unknown) => {
      outcome = error
    })

    caller.abort(new Error("cancelled by the caller"))
    await new Promise((resolve) => setImmediate(resolve))

    expect(outcome).toMatchObject({ message: "cancelled by the caller" })
    expect(calls).toHaveLength(0)
  })

  test("fails on a successful job that carries no result", async () => {
    recordFetch(() => json({ job: { id: "J1", status: "success" } }))
    const canva = await connect()

    const error = await rejection(canva.exports.wait({ id: "J1", status: "success" }))

    expect((error as Error).message).toBe(
      `[SixbCanva] Invalid Canva API response: the successful export job has no "urls".`
    )
  })

  test("fails on a job status Canva does not document, instead of polling forever", async () => {
    recordFetch(() => json({ job: { id: "J1", status: "queued" } }))
    const canva = await connect()

    const error = await rejection(canva.exports.get("J1"))

    expect((error as Error).message).toContain("the export job has an unknown status")
  })
})

describe("Canva file uploads", () => {
  test("uploads an asset as bytes, with its name encoded in the metadata header", async () => {
    const calls = recordFetch(() => json({ job: running }))
    const canva = await connect()
    const file = new Uint8Array([1, 2, 3])

    const job = await canva.assetUploads.create({ name: "My Awesome Upload 🚀", file })

    const [call] = calls
    expect(job).toEqual(running)
    expect(call?.method).toBe("POST")
    expect(call?.url.pathname).toBe("/rest/v1/asset-uploads")
    expect(call?.headers.get("content-type")).toBe("application/octet-stream")
    expect(call?.headers.get("authorization")).toBe("Bearer access")
    // The value Canva's reference gives for this very name.
    expect(JSON.parse(call?.headers.get("asset-upload-metadata") ?? "")).toEqual({
      name_base64: "TXkgQXdlc29tZSBVcGxvYWQg8J+agA==",
    })
    expect(call?.body).toBe(file)
  })

  test("imports a file as a design, with its title and type in the metadata header", async () => {
    const calls = recordFetch(() => json({ job: running }))
    const canva = await connect()
    const file = new Blob(["%PDF-1.7"])

    await canva.imports.create({
      title: "My Awesome Design 😍",
      mime_type: "application/pdf",
      file,
    })

    const [call] = calls
    expect(call?.url.pathname).toBe("/rest/v1/imports")
    expect(call?.headers.get("content-type")).toBe("application/octet-stream")
    expect(JSON.parse(call?.headers.get("import-metadata") ?? "")).toEqual({
      title_base64: "TXkgQXdlc29tZSBEZXNpZ24g8J+YjQ==",
      mime_type: "application/pdf",
    })
    expect(call?.body).toBe(file)
  })

  test("refuses a body whose length is unknown", async () => {
    const calls = recordFetch(() => json({ job: running }))
    const canva = await connect()
    const stream = new ReadableStream() as unknown as Blob

    const error = await rejection(canva.assetUploads.create({ name: "Logo", file: stream }))

    expect((error as Error).message).toBe(
      "[SixbCanva] The asset file must be a Blob, an ArrayBuffer or a Uint8Array."
    )
    expect(calls).toHaveLength(0)
  })
})
