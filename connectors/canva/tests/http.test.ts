import { afterEach, describe, expect, test } from "bun:test"
import { CanvaApiError } from "../src"
import { connect, json, recordFetch, rejection, tokens } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const design = { design: { id: "DAF1" } }

/** A failed attempt that asks to be retried at once, so no test waits on a backoff. */
const retryNow = { "retry-after": "0" }

describe("Canva requests", () => {
  test("reports Canva's error code, message and upgrade link", async () => {
    recordFetch(() =>
      json(
        {
          code: "quota_exceeded",
          message: "Free quota has been exceeded.",
          upsell_url: "https://www.canva.com/pro",
        },
        429,
        { "retry-after": "30" }
      )
    )
    const canva = await connect({ maxRetries: 0 })

    const error = await rejection(canva.designs.get("DAF1"))

    expect(error).toBeInstanceOf(CanvaApiError)
    expect(error).toMatchObject({
      status: 429,
      code: "quota_exceeded",
      operation: "GET designs/DAF1",
      upsellUrl: "https://www.canva.com/pro",
      retryAfterMs: 30_000,
      message:
        "[SixbCanva] GET designs/DAF1 failed (HTTP 429, quota_exceeded): Free quota has been exceeded.",
    })
  })

  test("retries a read after a transient failure", async () => {
    const calls = recordFetch((_call, index) =>
      index === 0 ? json({ code: "internal_error" }, 503, retryNow) : json(design)
    )
    const canva = await connect({ maxRetries: 1 })

    expect((await canva.designs.get("DAF1")).id).toBe("DAF1")
    expect(calls).toHaveLength(2)
  })

  // A replayed write could create a second design, comment or job. A rejected token is still
  // reported, so that the next request gets a new one.
  test.each([
    [503, 0],
    [401, 1],
  ])("sends a write once when Canva answers HTTP %i", async (status, reportedTokens) => {
    const calls = recordFetch(() => json({ code: "rejected" }, status, retryNow))
    let invalidations = 0
    const canva = await connect(
      { maxRetries: 2 },
      tokens(
        () => "access",
        () => invalidations++
      )
    )

    const error = await rejection(
      canva.comments.createThread("DAF1", { message_plaintext: "Looks good" })
    )

    expect(error).toBeInstanceOf(CanvaApiError)
    expect(calls).toHaveLength(1)
    expect(invalidations).toBe(reportedTokens)
  })

  test("replaces a token Canva rejects on a read, and replays the read once", async () => {
    const calls = recordFetch((call) =>
      call.headers.get("authorization") === "Bearer token-1"
        ? json({ code: "invalid_access_token" }, 401)
        : json(design)
    )
    let issued = 0
    let invalidations = 0
    const canva = await connect(
      { maxRetries: 0 },
      tokens(
        () => `token-${++issued}`,
        () => invalidations++
      )
    )

    expect((await canva.designs.get("DAF1")).id).toBe("DAF1")
    expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
      "Bearer token-1",
      "Bearer token-2",
    ])
    expect(invalidations).toBe(1)
  })

  test("stops after one replay when Canva keeps rejecting the token", async () => {
    const calls = recordFetch(() => json({ code: "revoked_access_token" }, 401))
    const canva = await connect({ maxRetries: 0 })

    const error = await rejection(canva.designs.get("DAF1"))

    expect(error).toMatchObject({ status: 401, code: "revoked_access_token" })
    expect(calls).toHaveLength(2)
  })

  test("refuses an id that would reshape the request path", async () => {
    const calls = recordFetch(() => json(design))
    const canva = await connect()

    const error = await rejection(canva.designs.get("../users/me"))

    expect((error as Error).message).toContain("Invalid design id")
    expect(calls).toHaveLength(0)
  })

  test("fails on a response without the documented result", async () => {
    recordFetch(() => json({ unexpected: true }))
    const canva = await connect()

    const error = await rejection(canva.designs.get("DAF1"))

    expect((error as Error).message).toBe(
      `[SixbCanva] Invalid Canva API response: "design" is missing.`
    )
  })
})

describe("Canva file downloads", () => {
  test("fetches a signed link without the API token", async () => {
    const calls = recordFetch(() => new Response("png-bytes"))
    const canva = await connect()

    const response = await canva.download("https://export-download.canva.com/1.png?signature=abc")

    expect(await response.text()).toBe("png-bytes")
    expect(calls[0]?.url.href).toBe("https://export-download.canva.com/1.png?signature=abc")
    expect(calls[0]?.headers.has("authorization")).toBe(false)
  })

  test("refuses a link that is not HTTPS", async () => {
    const calls = recordFetch(() => new Response("png-bytes"))
    const canva = await connect()

    const error = await rejection(canva.download("http://export-download.canva.com/1.png"))

    expect((error as Error).message).toContain("Invalid file URL")
    expect(calls).toHaveLength(0)
  })

  test("fails when the link has expired", async () => {
    recordFetch(() => new Response("<Error>AccessDenied</Error>", { status: 403 }))
    const canva = await connect({ maxRetries: 0 })

    const error = await rejection(canva.download("https://export-download.canva.com/1.png"))

    expect(error).toMatchObject({ status: 403, operation: "File download" })
  })
})
