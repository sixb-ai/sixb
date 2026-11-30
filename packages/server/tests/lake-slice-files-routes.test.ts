import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  change,
  col,
  defineDataset,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { issueLakeSliceToken, writeLakeSlice } from "@sixb/core/internal/lake-slices"
import type { DatasetVersionRef, LakeForks } from "@sixb/core/lake-storage"
import { createTestSixb } from "@sixb/core/testing"
import { MemoryBranchFiles } from "../../core/tests/helpers/memory-branch-files"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

const projectId = "lake-slice-files"
const invoices = defineDataset("erp.invoices", {
  schema: [col("id", "string"), col("total", "float64")],
  primaryKey: "id",
})
const payroll = defineDataset("hr.payroll", {
  schema: [col("id", "string"), col("salary", "float64")],
  primaryKey: "id",
})

// Ten known bytes per file, so ranges are easy to check.
const content = (path: string) => new TextEncoder().encode(`${path.length}`.padStart(10, "0"))
// Partition values of any text end up in a file's path.
const filePath = ({ datasetId, versionId }: DatasetVersionRef) =>
  `main/${datasetId}/city=São Paulo 50%/${versionId}.parquet`
const encoded = (path: string) => path.split("/").map(encodeURIComponent).join("/")

class ForkableLake extends InMemoryLakeStorage {
  readonly branches = new MemoryBranchFiles()
  readonly forks: LakeForks = {
    currentPoint: async () => "point-1",
    versionsAt: async ({ datasetIds }) =>
      new Map(
        await Promise.all(
          datasetIds.map(async (id) => [id, await this.getLatestVersion(id)] as const)
        )
      ),
    writeSlice: async (input) => {
      const files = new Set(input.versions.map(filePath))
      await input.record(files)
      return files
    },
    releaseFiles: async () => 0,
    branchFiles: this.branches,
    openFile: async (path) => ({
      sizeBytes: 10,
      read: (range) =>
        new Response(
          range ? content(path).subarray(range.start, range.endInclusive + 1) : content(path)
        ).body as ReadableStream<Uint8Array>,
    }),
  }
}

async function createApp() {
  const lakeStorage = new ForkableLake()
  const host = new SixbHost({
    id: projectId,
    ontology: [],
    datasets: [invoices, payroll],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage,
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
    auth: { id: "test", kind: "dev" },
  })
  const trusted = createTestSixb(host)
  await trusted.datasets.ingest(invoices, { changes: [change.upsert({ id: "inv-1", total: 1 })] })
  await trusted.datasets.ingest(payroll, { changes: [change.upsert({ id: "emp-1", salary: 2 })] })

  const slice = await writeLakeSlice(host, {
    userId: "usr_staff",
    point: "point-1",
    path: "/tmp/unused",
    branch: "invoice-reminders",
  })
  const { token, expiresAt } = await issueLakeSliceToken(host, { sliceId: slice.id })
  const other = await writeLakeSlice(host, {
    userId: "usr_staff",
    point: "point-1",
    path: "/tmp/unused",
    branch: "churn",
  })
  const otherToken = (await issueLakeSliceToken(host, { sliceId: other.id })).token

  const app = createSixbApi(
    new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
  )
  const url = (path: string) => `http://localhost/api/lake/slice-files/${path}`
  return {
    fetch: (path: string, init: RequestInit = {}) =>
      app.fetch(new Request(url(encoded(path)), init)),
    branchFetch: (path: string, init: RequestInit = {}) =>
      app.fetch(new Request(`http://localhost/api/lake/branch-files/${path}`, init)),
    branches: lakeStorage.branches,
    sliceId: slice.id,
    otherToken,
    token,
    expiresAt,
    inside: filePath(slice.versions[0] as DatasetVersionRef),
    // A version the slice does not hold.
    outside: filePath({ datasetId: payroll.id, versionId: "memory:999" }),
  }
}

afterEach(() => {
  setSystemTime()
})

describe("lake slice file route", () => {
  test("serves a slice's files to its token, whole or by range, without a session", async () => {
    const { fetch, token, inside } = await createApp()
    const authorization = `Bearer ${token}`

    const whole = await fetch(inside, { headers: { authorization } })
    const part = await fetch(inside, { headers: { authorization, range: "bytes=2-5" } })
    const head = await fetch(inside, { method: "HEAD", headers: { authorization } })
    const unsatisfiable = await fetch(inside, { headers: { authorization, range: "bytes=20-30" } })

    expect(whole.status).toBe(200)
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(content(inside))
    expect(part.status).toBe(206)
    expect(part.headers.get("content-range")).toBe("bytes 2-5/10")
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(content(inside).subarray(2, 6))
    expect(head.status).toBe(200)
    expect(head.headers.get("content-length")).toBe("10")
    expect(unsatisfiable.status).toBe(416)
  })

  test("refuses a file outside the slice, a missing or expired token, and any write", async () => {
    setSystemTime(new Date("2026-11-24T10:00:00.000Z"))
    const { fetch, token, expiresAt, inside, outside } = await createApp()
    const authorization = `Bearer ${token}`

    const missing = await fetch(outside, { headers: { authorization } })
    expect(missing.status).toBe(404)
    expect((await missing.json()).error).toStartWith(
      "[SixbServer] This lake slice holds no such file."
    )
    expect((await fetch(inside)).status).toBe(401)
    expect((await fetch(inside, { headers: { authorization: "Bearer nope" } })).status).toBe(401)
    for (const method of ["PUT", "POST", "DELETE"]) {
      expect((await fetch(inside, { method, headers: { authorization } })).ok).toBe(false)
    }

    setSystemTime(expiresAt)
    const expired = await fetch(inside, { headers: { authorization } })
    expect(expired.status).toBe(401)
    expect(await expired.json()).toEqual({
      error: "[SixbServer] This lake slice token is unknown or expired. Ask for a new one.",
    })
  })

  test("keeps a branch's own files under its slice: written, read by range, listed, deleted", async () => {
    setSystemTime(new Date("2026-11-30T10:00:00.000Z"))
    const { branchFetch, branches, sliceId, token } = await createApp()
    const authorization = `Bearer ${token}`
    const bytes = new TextEncoder().encode("0123456789")
    const path = "main/orders/ducklake-01.parquet"

    const written = await branchFetch(path, {
      method: "PUT",
      headers: { authorization, "content-length": "10" },
      body: bytes,
    })
    expect(written.status).toBe(204)
    expect(branches.files.get(sliceId)?.get(path)).toEqual(bytes)

    const part = await branchFetch(path, { headers: { authorization, range: "bytes=2-5" } })
    const head = await branchFetch(path, { method: "HEAD", headers: { authorization } })
    expect(part.status).toBe(206)
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.subarray(2, 6))
    expect(head.headers.get("content-length")).toBe("10")
    expect(head.headers.get("last-modified")).toBe("Mon, 30 Nov 2026 10:00:00 GMT")

    const listed = await branchFetch("?prefix=main%2F&limit=10", { headers: { authorization } })
    expect(await listed.json()).toEqual({
      files: [{ path, sizeBytes: 10, lastModified: "2026-11-30T10:00:00.000Z" }],
      next: null,
    })

    expect((await branchFetch(path, { method: "DELETE", headers: { authorization } })).status).toBe(
      204
    )
    expect((await branchFetch(path, { headers: { authorization } })).status).toBe(404)
  })

  // Red checks: in openLakeBranchFiles, scope the files by anything but the token's slice, or
  // write or delete a path unchecked; in the route, write a body whatever length it declared.
  test("refuses another slice's token, a path outside the slice, and a body cut short", async () => {
    const { branchFetch, branches, sliceId, token, otherToken } = await createApp()
    const path = "main/orders/ducklake-01.parquet"
    await branchFetch(path, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-length": "7" },
      body: "parquet",
    })

    const other = { authorization: `Bearer ${otherToken}` }
    expect((await branchFetch(path, { headers: other })).status).toBe(404)
    expect((await branchFetch(path, { method: "DELETE", headers: other })).status).toBe(204)
    expect(await (await branchFetch("?prefix=", { headers: other })).json()).toEqual({
      files: [],
      next: null,
    })
    expect(branches.files.get(sliceId)?.has(path)).toBe(true)

    const authorization = `Bearer ${token}`
    const outsideRequests: RequestInit[] = [
      { headers: { authorization } },
      { method: "PUT", headers: { authorization, "content-length": "7" }, body: "parquet" },
      { method: "DELETE", headers: { authorization } },
    ]
    for (const outside of ["main/..%2F..%2Fx", "%2E%2E%2Fother%2Fx", "main//x"]) {
      for (const init of outsideRequests) {
        const refused = await branchFetch(outside, init)
        expect(refused.status).toBe(400)
        expect((await refused.json()).error).toContain("is not a path under the branch's own files")
      }
    }
    expect((await branchFetch(path)).status).toBe(401)

    const unsized = await branchFetch("main/b.parquet", {
      method: "PUT",
      headers: { authorization },
      body: new Response("parquet").body,
    })
    expect(unsized.status).toBe(411)

    const short = await branchFetch("main/c.parquet", {
      method: "PUT",
      headers: { authorization, "content-length": "100" },
      body: new Response("parquet").body,
    })
    expect(short.ok).toBe(false)
    expect(branches.files.get(sliceId)?.has("main/c.parquet")).toBe(false)
  })

  test("answers a production that cannot serve branches with what it lacks", async () => {
    const host = new SixbHost({
      id: projectId,
      ontology: [],
      datasets: [invoices],
      broker: new InMemoryBroker(),
      storage: new InMemoryStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      queues: new InMemoryQueues(),
      auth: { id: "test", kind: "dev" },
    })
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )

    const response = await app.fetch(
      new Request("http://localhost/api/lake/slice-files/main/file.parquet", {
        headers: { authorization: `Bearer ${"x".repeat(43)}` },
      })
    )

    expect(response.status).toBe(501)
    expect((await response.json()).error).toContain("cannot be read from a branch")
  })
})
