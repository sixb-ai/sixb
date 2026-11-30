import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRANCH_FILES_BUCKET, BranchFilesEndpoint } from "../src/internal/branch-files-endpoint"
import { ProductionRoute, SliceToken } from "../src/internal/production-route"

// The S3 requests a branch's DuckDB makes, as the loopback endpoint turns them into requests to
// production's branch file route. Production is a stand-in that records what reaches it.

interface Upstream {
  readonly received: string[]
  readonly bodies: Map<string, string>
  /** Answers the next request with this status instead. */
  failNext(status: number): void
  /** Answers a listing with these pages, one per request. */
  listPages(pages: readonly unknown[]): void
}

let directory: string
let upstream: ReturnType<typeof Bun.serve>
let state: Upstream
let issued: string[]
let endpoint: BranchFilesEndpoint
let send: (path: string, init?: RequestInit) => Promise<Response>

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "sixb-branch-files-endpoint-"))
  const received: string[] = []
  const bodies = new Map<string, string>()
  const failures: number[] = []
  let pages: unknown[] = []
  state = {
    received,
    bodies,
    failNext: (status) => failures.push(status),
    listPages: (listed) => {
      pages = [...listed]
    },
  }

  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.text()
      received.push(
        `${request.method} ${url.pathname}${url.search} ${request.headers.get("authorization")}`
      )

      const failure = failures.shift()
      if (failure !== undefined) return new Response("[SixbServer] Not now.", { status: failure })
      if (request.headers.get("authorization") === "Bearer expired") {
        return new Response(null, { status: 401 })
      }

      // A file production cannot delete.
      if (request.method === "DELETE" && url.pathname === "/branch/main/locked.parquet") {
        return new Response("[SixbServer] Not now.", { status: 500 })
      }
      if (request.method === "GET" && url.pathname === "/branch/") {
        return Response.json(pages.shift() ?? { files: [], next: null })
      }
      if (request.method === "PUT") bodies.set(url.pathname, body)
      return new Response(null, { status: 204 })
    },
  })

  issued = []
  const tokens = ["token"]
  endpoint = new BranchFilesEndpoint(
    new ProductionRoute(
      `${upstream.url}branch/`,
      new SliceToken(() => {
        const token = tokens.shift() ?? "renewed"
        issued.push(token)
        return token
      }),
      "branchFilesUrl"
    ),
    join(directory, "cache")
  )

  const secret = endpoint.secretSql()
  const port = /ENDPOINT '127\.0\.0\.1:(\d+)'/.exec(secret)?.[1]
  const keyId = /KEY_ID '([^']+)'/.exec(secret)?.[1]
  send = (path, init = {}) =>
    fetch(`http://127.0.0.1:${port}/${BRANCH_FILES_BUCKET}/${path}`, {
      ...init,
      headers: {
        authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/20261130/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=0`,
        ...init.headers,
      },
    })
})

afterEach(async () => {
  await endpoint.close()
  upstream.stop(true)
  await rm(directory, { recursive: true, force: true })
})

describe("a branch's file endpoint", () => {
  // Red check: in BranchFilesEndpoint.completeUpload, drop the parts when sending fails: DuckDB's
  // retry of the completion then finds no upload.
  test("sends a multipart upload once, whole, and keeps its parts while production fails", async () => {
    const key = "main/orders/ducklake-1.parquet"
    const created = await (await send(`${key}?uploads`, { method: "POST" })).text()
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(created)?.[1]

    for (const [part, body] of [
      [2, "-second"],
      [1, "first"],
    ] as const) {
      const uploaded = await send(`${key}?partNumber=${part}&uploadId=${uploadId}`, {
        method: "PUT",
        body,
      })
      expect(uploaded.status).toBe(200)
    }
    const completion = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part><Part><PartNumber>2</PartNumber></Part></CompleteMultipartUpload>`

    state.failNext(502)
    const logged = spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const failed = await send(`${key}?uploadId=${uploadId}`, { method: "POST", body: completion })
      expect(failed.status).toBe(500)
    } finally {
      logged.mockRestore()
    }

    const completed = await send(`${key}?uploadId=${uploadId}`, {
      method: "POST",
      body: completion,
    })
    expect(completed.status).toBe(200)
    expect(state.bodies.get(`/branch/${key}`)).toBe("first-second")
    expect(state.received.filter((line) => line.startsWith("PUT"))).toHaveLength(2)

    // Once complete, the upload is gone.
    const again = await send(`${key}?uploadId=${uploadId}`, { method: "POST", body: completion })
    expect(again.status).toBe(404)
  })

  test("lists the branch's files a page at a time, keys encoded as DuckDB asks", async () => {
    state.listPages([
      {
        files: [
          { path: "main/t/a b.parquet", sizeBytes: 3, lastModified: "2026-11-30T10:00:00.000Z" },
        ],
        next: "main/t/a b.parquet",
      },
      {
        files: [
          { path: "main/t/c.parquet", sizeBytes: 4, lastModified: "2026-11-30T10:00:01.000Z" },
        ],
        next: null,
      },
    ])

    const first = await (await send("?encoding-type=url&list-type=2&prefix=main%2F")).text()
    const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(first)?.[1]
    const second = await (
      await send(`?list-type=2&prefix=main%2F&continuation-token=${encodeURIComponent(`${token}`)}`)
    ).text()

    expect(first).toContain("<Key>main/t/a%20b.parquet</Key>")
    expect(first).toContain("<IsTruncated>true</IsTruncated>")
    expect(second).toContain("<Key>main/t/c.parquet</Key>")
    expect(second).toContain("<IsTruncated>false</IsTruncated>")
    expect(state.received).toEqual([
      "GET /branch/?prefix=main%2F&limit=1000 Bearer token",
      "GET /branch/?prefix=main%2F&limit=1000&after=main%2Ft%2Fa+b.parquet Bearer token",
    ])
  })

  test("reports each file of a batch delete production could not delete", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const deleted = await (
        await send("?delete", {
          method: "POST",
          body: "<Delete><Object><Key>main/locked.parquet</Key></Object><Object><Key>main/b&amp;c.parquet</Key></Object></Delete>",
        })
      ).text()

      expect(deleted).toContain("<Error><Key>main/locked.parquet</Key><Code>InternalError</Code>")
      expect(deleted).toContain("<Deleted><Key>main/b&amp;c.parquet</Key></Deleted>")
    } finally {
      logged.mockRestore()
    }
  })

  // Red check: in BranchFilesEndpoint.serve, forward a key with a `..` segment: the request
  // reaches production's other routes.
  test("forwards no key with an empty, '.' or '..' segment", async () => {
    for (const path of ["main/..%2F..%2Fslice-files/x", "main/.%2Fx", "main//x"]) {
      expect((await send(path)).status).toBe(400)
    }
    expect(state.received).toEqual([])
  })

  // Red check: in SliceToken.renew, issue a token whatever the current one is: each request
  // that failed asks for its own.
  test("asks for one new token however many requests production refused", async () => {
    const expiring = new BranchFilesEndpoint(
      new ProductionRoute(
        `${upstream.url}branch/`,
        new SliceToken(() => {
          const token = issued.length === 0 ? "expired" : "renewed"
          issued.push(token)
          return token
        }),
        "branchFilesUrl"
      ),
      join(directory, "expiring")
    )
    try {
      const secret = expiring.secretSql()
      const port = /ENDPOINT '127\.0\.0\.1:(\d+)'/.exec(secret)?.[1]
      const keyId = /KEY_ID '([^']+)'/.exec(secret)?.[1]
      const reads = await Promise.all(
        ["a", "b", "c", "d"].map((name) =>
          fetch(`http://127.0.0.1:${port}/${BRANCH_FILES_BUCKET}/main/${name}.parquet`, {
            method: "HEAD",
            headers: { authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/x` },
          })
        )
      )

      expect(reads.every((read) => read.ok)).toBe(true)
      expect(issued).toEqual(["expired", "renewed"])
    } finally {
      await expiring.close()
    }
  })
})
