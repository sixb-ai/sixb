import { describe, expect, test } from "bun:test"
import {
  artifactRef,
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  ref,
  SixbHost,
} from "@sixb/core"
import { FRAME_PROTOCOL, parseFrameCall } from "@sixb/core/artifacts"
import { createSessionCredential } from "@sixb/core/internal/auth"
import { createTestSixb } from "@sixb/core/testing"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

const PROJECT_ID = "artifact-route-tests"

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("status", "string", { query: { searchable: true, filterable: true } }),
  ],
})
const readers = defineGroup("invoice-readers")
const invoiceReader = defineRole("invoice-reader", {
  grantedTo: [readers],
  grants: [can.view(Invoice)],
})

/** A meeting holds the document it was kicked off with. */
const Meeting = defineObjectType({
  id: "Meeting",
  name: "Meeting",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("title", "string"),
    prop("kickoffDoc", ref.artifact(), { nullable: true }),
  ],
  search: { title: "title" },
})
const meetingReaders = defineGroup("meeting-readers")
const meetingEditors = defineGroup("meeting-editors")
const meetingRoles = [
  defineRole("meeting-reader", { grantedTo: [meetingReaders], grants: [can.view(Meeting)] }),
  defineRole("meeting-editor", {
    grantedTo: [meetingEditors],
    grants: [can.view(Meeting), can.edit(Meeting)],
  }),
]

function createApp() {
  const storage = new InMemoryStorage()
  const blobStorage = new InMemoryBlobStorage()
  const host = new SixbHost({
    id: PROJECT_ID,
    ontology: [Invoice, Meeting],
    groups: [readers, meetingReaders, meetingEditors],
    roles: [invoiceReader, ...meetingRoles],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage,
    auth: { id: "test", kind: "dev" as const },
  })
  const app = createSixbApi(
    new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
  )
  const put = async (path: string, body: string, mediaType: string) => ({
    path,
    file: await blobStorage.put({
      body: new TextEncoder().encode(body),
      fileName: path,
      mediaType,
    }),
  })
  return { app, host, storage, put }
}

async function seedSession(storage: InMemoryStorage, userId: string, displayName?: string) {
  const credential = createSessionCredential(`ses_${userId}`)
  await storage.auth.users.create({
    id: userId,
    projectId: PROJECT_ID,
    email: `${userId}@acme.com`,
    ...(displayName ? { displayName } : {}),
  })
  await storage.auth.sessions.create({
    id: credential.sessionId,
    projectId: PROJECT_ID,
    userId,
    strategyId: "test",
    tokenHash: credential.tokenHash,
    createdAt: new Date("2026-10-17T10:00:00.000Z"),
    expiresAt: new Date("2099-10-17T10:00:00.000Z"),
  })
  const cookie = `sixb_session_app=${credential.cookieValue}`
  return {
    headers: { cookie },
    mutationHeaders: {
      cookie: `${cookie}; sixb_csrf_app=csrf_1`,
      "x-sixb-csrf": "csrf_1",
      "content-type": "application/json",
    },
  }
}

function url(path: string): string {
  return `http://localhost${path}`
}

describe("artifact routes", () => {
  test("the owner creates, publishes, reads, and deletes an artifact", async () => {
    const { app, storage, put } = createApp()
    const alice = await seedSession(storage, "alice")
    const markdown = "# Q3 report\n\n## Revenue\n\n![Chart](figures/chart.svg)\n"
    const files = [
      await put("document.md", markdown, "text/markdown"),
      await put("figures/chart.svg", "<svg/>", "image/svg+xml"),
    ]

    const created = await app.fetch(
      new Request(url("/api/artifacts"), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({ kind: "document", title: "Q3 report", files }),
      })
    )
    expect(created.status).toBe(201)
    const first = await created.json()
    const id = first.artifact.id as string
    expect(first).toMatchObject({
      artifact: {
        kind: "document",
        title: "Q3 report",
        owner: { type: "user", id: "alice" },
        latestVersion: 1,
      },
      version: {
        version: 1,
        entry: "document.md",
        outline: {
          kind: "document",
          headings: [
            { depth: 1, text: "Q3 report", slug: "q3-report" },
            { depth: 2, text: "Revenue", slug: "revenue" },
          ],
        },
      },
      warnings: [],
    })

    // Version 1 is open until Alice creates it; her next save then opens version 2.
    const frozen = await app.fetch(
      new Request(url(`/api/artifacts/${id}/freeze`), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({ baseRevision: 1 }),
      })
    )
    expect(frozen.status).toBe(200)
    expect(await frozen.json()).toMatchObject({
      artifact: { latestVersion: 1, revision: 2 },
      version: {
        version: 1,
        revision: 2,
        frozen: true,
        frozenAt: expect.any(String),
        frozenBy: { type: "user", id: "alice" },
      },
    })

    const published = await app.fetch(
      new Request(url(`/api/artifacts/${id}/content`), {
        method: "PUT",
        headers: alice.mutationHeaders,
        body: JSON.stringify({ kind: "document", title: "Q3 report, revised", files }),
      })
    )
    expect(published.status).toBe(200)
    const second = await published.json()
    expect(second.version).toMatchObject({ version: 2, revision: 3, frozen: false })
    expect(second.version).not.toHaveProperty("frozenAt")

    const listed = await (await app.fetch(new Request(url("/api/artifacts"), alice))).json()
    expect(listed).toMatchObject({
      total: 1,
      hasMore: false,
      artifacts: [{ id, latestVersion: 2 }],
    })
    const ofKind = async (kind: string) =>
      app.fetch(new Request(url(`/api/artifacts?kind=${kind}`), alice))
    expect((await (await ofKind("document")).json()).total).toBe(1)
    expect((await (await ofKind("slides")).json()).total).toBe(0)
    expect((await ofKind("spreadsheet")).status).toBe(422)

    const detail = await (await app.fetch(new Request(url(`/api/artifacts/${id}`), alice))).json()
    expect(detail.artifact.title).toBe("Q3 report, revised")
    expect(
      detail.versions.map((version: { version: number; frozen: boolean }) => [
        version.version,
        version.frozen,
      ])
    ).toEqual([
      [2, false],
      [1, true],
    ])

    const latest = await app.fetch(new Request(url(`/api/artifacts/${id}/versions/latest`), alice))
    expect((await latest.json()).version).toBe(2)

    const contentUrl = url(`/api/artifacts/${id}/versions/1/content?path=document.md`)
    const content = await app.fetch(new Request(contentUrl, alice))
    expect(content.status).toBe(200)
    expect(await content.text()).toBe(markdown)
    const etag = content.headers.get("etag")
    expect(etag).toBeTruthy()

    const head = await app.fetch(new Request(contentUrl, { ...alice, method: "HEAD" }))
    expect(head.status).toBe(200)
    expect(head.headers.get("etag")).toBe(etag)
    expect(head.headers.get("content-length")).toBe(content.headers.get("content-length"))
    expect(await head.text()).toBe("")

    const notModified = await app.fetch(
      new Request(contentUrl, { headers: { ...alice.headers, "if-none-match": etag ?? "" } })
    )
    expect(notModified.status).toBe(304)

    const range = await app.fetch(
      new Request(contentUrl, { headers: { ...alice.headers, range: "bytes=2-11" } })
    )
    expect(range.status).toBe(206)
    expect(await range.text()).toBe("Q3 report\n")

    const deleted = await app.fetch(
      new Request(url(`/api/artifacts/${id}`), { method: "DELETE", headers: alice.mutationHeaders })
    )
    expect(deleted.status).toBe(200)
    expect((await app.fetch(new Request(url(`/api/artifacts/${id}`), alice))).status).toBe(404)
  })

  test("refuses a version that does not fit its kind, with the validator's reason", async () => {
    const { app, storage, put } = createApp()
    const alice = await seedSession(storage, "alice")
    const post = (path: string, body: unknown) =>
      app.fetch(
        new Request(url(path), {
          method: "POST",
          headers: alice.mutationHeaders,
          body: JSON.stringify(body),
        })
      )
    const update = (artifactId: string, body: unknown) =>
      app.fetch(
        new Request(url(`/api/artifacts/${artifactId}/content`), {
          method: "PUT",
          headers: alice.mutationHeaders,
          body: JSON.stringify(body),
        })
      )

    const missingEntry = await post("/api/artifacts", {
      kind: "document",
      title: "Report",
      files: [await put("report.md", "# Report", "text/markdown")],
    })
    expect(missingEntry.status).toBe(400)
    expect(await missingEntry.json()).toMatchObject({
      code: "invalid_artifact",
      error: expect.stringContaining("document.md"),
    })

    const files = [await put("document.md", "# Report", "text/markdown")]
    const { artifact } = await (
      await post("/api/artifacts", { kind: "document", title: "Report", files })
    ).json()
    const mismatch = await update(artifact.id, {
      kind: "file",
      title: "Report",
      files,
    })
    expect(mismatch.status).toBe(409)
    expect((await mismatch.json()).code).toBe("artifact_kind_mismatch")

    // A save from revision 1 after another save is refused, naming revision 2.
    const edited = await update(artifact.id, {
      kind: "document",
      title: "Report",
      files,
      baseRevision: 1,
    })
    expect(edited.status).toBe(200)
    const moved = await update(artifact.id, {
      kind: "document",
      title: "Report",
      files,
      baseRevision: 1,
    })
    expect(moved.status).toBe(409)
    expect(await moved.json()).toMatchObject({
      code: "artifact_moved",
      latest: { version: 1, revision: 2, author: { type: "user" } },
    })
    const freezeMoved = await post(`/api/artifacts/${artifact.id}/freeze`, { baseRevision: 1 })
    expect(freezeMoved.status).toBe(409)
    expect((await freezeMoved.json()).code).toBe("artifact_moved")

    // After a freeze, a save from before it is told who created the version.
    expect((await post(`/api/artifacts/${artifact.id}/freeze`, { baseRevision: 2 })).status).toBe(
      200
    )
    const afterFreeze = await update(artifact.id, {
      kind: "document",
      title: "Report",
      files,
      baseRevision: 2,
    })
    expect(afterFreeze.status).toBe(409)
    expect(await afterFreeze.json()).toMatchObject({
      code: "artifact_moved",
      latest: { version: 1, revision: 3, frozenBy: { type: "user", id: "alice" } },
    })

    // The files of a base revision are checked as the update's own are: without the check, a merge
    // that reads one that is not stored fails as a 500.
    const missingBase = await update(artifact.id, {
      kind: "document",
      title: "Report",
      files,
      baseRevision: 2,
      baseFiles: [
        {
          path: "document.md",
          file: {
            blobId: `blob_${"0".repeat(64)}`,
            digest: `sha256:${"0".repeat(64)}`,
            sizeBytes: 4,
          },
        },
      ],
    })
    expect(missingBase.status).toBe(400)
    expect((await missingBase.json()).code).toBe("invalid_artifact")

    const badReference = await post("/api/artifacts", {
      kind: "file",
      title: "Report",
      files: [{ path: "a.txt", file: { ...files[0]?.file, blobId: "blob_not-a-digest" } }],
    })
    expect(badReference.status).toBe(400)
  })

  // Guard proof: leave VideoOutlineSchema out of ArtifactOutlineSchema, or `at` and `scene` out of
  // ArtifactCommentAnchorSchema, and the version or the comment's instant does not come back.
  test("publishes a video, reads its scenes back, and comments at an instant of it", async () => {
    const { app, storage, put } = createApp()
    const alice = await seedSession(storage, "alice")
    const scene = (id: string) =>
      `<template><div data-composition-id="${id}" data-width="1280" data-height="720"></div></template>`
    const files = [
      await put(
        "index.html",
        `<div data-composition-id="main" data-width="1280" data-height="720">
          <div data-composition-id="intro" data-composition-src="scenes/intro.html" data-start="0" data-duration="2" data-label="Opening"></div>
          <div data-composition-id="demo" data-composition-src="scenes/demo.html" data-start="intro" data-duration="3"></div>
        </div>`,
        "text/html"
      ),
      await put("scenes/intro.html", scene("intro"), "text/html"),
      await put("scenes/demo.html", scene("demo"), "text/html"),
    ]

    const created = await app.fetch(
      new Request(url("/api/artifacts"), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({ kind: "video", title: "Launch film", files }),
      })
    )
    expect(created.status).toBe(201)
    const { artifact } = await created.json()

    const version = await app.fetch(
      new Request(url(`/api/artifacts/${artifact.id}/versions/1`), { headers: alice.headers })
    )
    expect(version.status).toBe(200)
    expect((await version.json()).outline).toEqual({
      kind: "video",
      width: 1280,
      height: 720,
      fps: 30,
      durationMs: 5000,
      scenes: [
        {
          id: "intro",
          label: "Opening",
          startMs: 0,
          durationMs: 2000,
          renderKey: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
        { id: "demo", startMs: 2000, durationMs: 3000, renderKey: expect.any(String) },
      ],
    })

    const comment = await app.fetch(
      new Request(url(`/api/artifacts/${artifact.id}/comments`), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({
          body: "Hold this shot",
          anchor: { at: 2500, scene: "demo", point: { x: 0.5, y: 0.5 } },
        }),
      })
    )
    expect(comment.status).toBe(201)
    // Kept as how far into its scene, which it follows in later versions.
    expect((await comment.json()).anchor).toEqual({
      scene: "demo",
      offset: 500,
      point: { x: 0.5, y: 0.5 },
      revision: 1,
    })
  })

  test("another user finds nothing, and unknown artifacts, versions, and paths are 404", async () => {
    const { app, storage, put } = createApp()
    const alice = await seedSession(storage, "alice")
    const bob = await seedSession(storage, "bob")
    const files = [await put("document.md", "# Report", "text/markdown")]
    const created = await app.fetch(
      new Request(url("/api/artifacts"), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({ kind: "document", title: "Report", files }),
      })
    )
    const { artifact } = await created.json()
    const base = `/api/artifacts/${artifact.id}`

    for (const path of [
      base,
      `${base}/versions/1`,
      `${base}/versions/1/content?path=document.md`,
    ]) {
      // It exists but is not shared with Bob: refused, not hidden, so a page can say why.
      const refused = await app.fetch(new Request(url(path), bob))
      expect(refused.status, path).toBe(403)
      expect(await refused.json()).toMatchObject({ code: "not_shared" })
    }
    expect((await (await app.fetch(new Request(url("/api/artifacts"), bob))).json()).total).toBe(0)
    const bobPublish = await app.fetch(
      new Request(url(`${base}/content`), {
        method: "PUT",
        headers: bob.mutationHeaders,
        body: JSON.stringify({ kind: "document", title: "Mine", files }),
      })
    )
    expect(bobPublish.status).toBe(403)
    const bobDelete = await app.fetch(
      new Request(url(base), { method: "DELETE", headers: bob.mutationHeaders })
    )
    expect(bobDelete.status).toBe(403)

    for (const path of [
      "/api/artifacts/art_missing",
      `${base}/versions/2`,
      `${base}/versions/1/content?path=figures/missing.svg`,
      `${base}/versions/1/content?path=../document.md`,
    ]) {
      expect((await app.fetch(new Request(url(path), alice))).status, path).toBe(404)
    }
  })
})

describe("an artifact's restore points", () => {
  // Guard proof: answer the restore route from the point without `baseRevision`; the save Alice
  // never saw is then replaced.
  test("are listed, read, and restored by whoever may update the artifact", async () => {
    const { app, storage, put } = createApp()
    const alice = await seedSession(storage, "alice")
    const bob = await seedSession(storage, "bob")
    const files = [await put("document.md", "# Report\n", "text/markdown")]
    const call = (path: string, init: { method?: string; body?: unknown } = {}, as = alice) =>
      app.fetch(
        new Request(url(path), {
          method: init.method ?? "GET",
          headers: init.method ? as.mutationHeaders : as.headers,
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        })
      )
    const { artifact, version } = await (
      await call("/api/artifacts", {
        method: "POST",
        body: { kind: "document", title: "Report", files },
      })
    ).json()
    const base = `/api/artifacts/${artifact.id}`

    // An Agent turn rewrites it: its first write keeps what it replaced.
    const draft = [await put("document.md", "# Report, the turn's\n", "text/markdown")]
    await storage.artifacts.publish({
      projectId: PROJECT_ID,
      artifactId: artifact.id,
      kind: "document",
      version: {
        title: "Report, drafted",
        entry: "document.md",
        files: draft,
        outline: version.outline,
        references: [],
        author: { type: "user", id: "alice" },
        origin: { threadId: "thr_alice", runId: "run_alice" },
        updatedAt: new Date(),
      },
      turnRunId: "run_alice",
    })

    const listed = await (await call(`${base}/restore-points`)).json()
    expect(listed).toEqual({
      restorePoints: [
        {
          artifactId: artifact.id,
          revision: 1,
          version: 1,
          frozen: false,
          title: "Report",
          author: { type: "user", id: "alice" },
          updatedAt: expect.any(String),
          reason: "turn",
          turnRunId: "run_alice",
          createdAt: expect.any(String),
        },
      ],
    })
    expect(await (await call(`${base}/versions/r1`)).json()).toMatchObject({
      version: 1,
      revision: 1,
      frozen: false,
      restorePoint: { reason: "turn", createdAt: expect.any(String) },
      entry: "document.md",
      files,
      outline: version.outline,
    })
    const before = await call(`${base}/versions/r1/content?path=document.md`)
    expect(await before.text()).toBe("# Report\n")

    const stale = await call(`${base}/versions/r1/restore`, {
      method: "POST",
      body: { baseRevision: 1 },
    })
    expect(stale.status).toBe(409)
    expect((await stale.json()).code).toBe("artifact_moved")

    const restored = await call(`${base}/versions/r1/restore`, {
      method: "POST",
      body: { baseRevision: 2 },
    })
    expect(restored.status).toBe(200)
    expect(await restored.json()).toMatchObject({
      artifact: { revision: 3, title: "Report" },
      version: { version: 1, revision: 3, frozen: false, files },
    })
    expect(
      (await (await call(`${base}/restore-points`)).json()).restorePoints.map(
        (point: { revision: number; reason: string }) => [point.revision, point.reason]
      )
    ).toEqual([
      [2, "restore"],
      [1, "turn"],
    ])

    expect((await call(`${base}/versions/r9`)).status).toBe(404)
    expect(await (await call(`${base}/versions/r9`)).json()).toMatchObject({
      code: "restore_point_not_found",
    })
    expect((await call(`${base}/versions/r9/restore`, { method: "POST", body: {} })).status).toBe(
      404
    )
    for (const path of [`${base}/restore-points`, `${base}/versions/r1`, `${base}/versions/r9`]) {
      const refused = await call(path, {}, bob)
      expect(refused.status, path).toBe(403)
      expect(await refused.json()).toMatchObject({ code: "not_shared" })
    }
    const bobRestores = await call(`${base}/versions/r1/restore`, { method: "POST" }, bob)
    expect(bobRestores.status).toBe(403)
  })
})

describe("what a page keeps", () => {
  async function page() {
    const { app, storage, put } = createApp()
    const alice = await seedSession(storage, "alice")
    const created = await app.fetch(
      new Request(url("/api/artifacts"), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({
          kind: "page",
          title: "Rate what-if",
          files: [await put("index.html", "<main><h1>Rate what-if</h1></main>", "text/html")],
        }),
      })
    )
    const id = (await created.json()).artifact.id as string
    const call = (path: string, init: { method?: string; body?: unknown } = {}, as = alice) =>
      app.fetch(
        new Request(url(`/api/artifacts/${id}/state${path}`), {
          method: init.method ?? "GET",
          headers: init.method ? as.mutationHeaders : as.headers,
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        })
      )
    return { storage, call }
  }

  test("keeps the reader's values by key, across requests, until they reset them", async () => {
    const { call } = await page()
    const kept = await call("/inputs", {
      method: "PUT",
      body: { value: { rate: 450, occupancy: 84 } },
    })
    expect(kept.status).toBe(200)
    expect(await kept.json()).toMatchObject({ key: "inputs", value: { rate: 450, occupancy: 84 } })
    // A key may hold any character a page names it with.
    expect(
      (
        await call(`/${encodeURIComponent("view/Lisboa 2")}`, {
          method: "PUT",
          body: { value: "chart" },
        })
      ).status
    ).toBe(200)

    const read = await (await call("")).json()
    expect(
      read.entries.map((entry: { key: string; value: unknown }) => [entry.key, entry.value])
    ).toEqual([
      ["inputs", { rate: 450, occupancy: 84 }],
      ["view/Lisboa 2", "chart"],
    ])

    expect(await (await call("/inputs", { method: "DELETE" })).json()).toEqual({ deleted: true })
    expect(await (await call("", { method: "DELETE" })).json()).toEqual({ cleared: 1 })
    expect((await (await call("")).json()).entries).toEqual([])
  })

  test("keeps each reader's own, and keeps nothing for one who can't open the page", async () => {
    // Reproduce by dropping the visibility check from `state` in createArtifactsRuntime: Bob
    // writes into Alice's page.
    const { storage, call } = await page()
    const bob = await seedSession(storage, "bob")
    expect((await call("/inputs", { method: "PUT", body: { value: 1 } }, bob)).status).toBe(403)
    expect((await call("", {}, bob)).status).toBe(403)
  })

  test("refuses a value past the limits, and a key or a value that is not one", async () => {
    const { call } = await page()
    const big = await call("/big", { method: "PUT", body: { value: "x".repeat(70 * 1024) } })
    expect(big.status).toBe(413)
    expect(await big.json()).toMatchObject({ code: "state_full" })
    const control = await call(`/${encodeURIComponent("a\nb")}`, {
      method: "PUT",
      body: { value: 1 },
    })
    expect(control.status).toBe(400)
    expect(await control.json()).toMatchObject({ code: "invalid_state" })
    // The body is checked before the route runs, as every body is.
    expect((await call("/empty", { method: "PUT", body: {} })).status).toBe(422)
  })

  test("never sends a key that names another route", async () => {
    // The client puts the key in the path with encodeURIComponent, which keeps dots, and the URL
    // parser resolves them: `/state/..` is the artifact itself, `/state/.` every value the reader
    // keeps. Reproduce by accepting "." and ".." in isStateKey (protocol.ts): the page's delete
    // reaches the server, and the artifact is gone.
    const { call } = await page()
    await call("/inputs", { method: "PUT", body: { value: 1 } })

    for (const key of ["..", "."]) {
      const sent = parseFrameCall({
        protocol: FRAME_PROTOCOL,
        call: 1,
        method: "state.delete",
        params: { key },
      })
      expect(sent, key).toBeNull()

      // What the app would send for it, as the generated client writes the path.
      if (sent?.method === "state.delete") {
        await call(`/${encodeURIComponent(sent.params.key)}`, { method: "DELETE" })
      }
    }

    const kept = await call("")
    expect(kept.status).toBe(200)
    expect((await kept.json()).entries).toMatchObject([{ key: "inputs", value: 1 }])
  })
})

describe("an artifact's queries", () => {
  // Guard proof: drop `case "query_not_found"` from handleArtifactRouteError; the query the
  // version does not hold then answers 422, not 404.
  test("run as the caller, by name, at a version", async () => {
    const { app, host, storage, put } = createApp()
    const alice = await seedSession(storage, "alice")
    const bob = await seedSession(storage, "bob")
    for (const userId of ["alice", "bob"]) {
      await storage.auth.groupMemberships.upsert({
        projectId: PROJECT_ID,
        userId,
        groupId: readers.id,
        source: "manual",
      })
    }
    await createTestSixb(host).objects.upsert("Invoice", { id: "inv_1", status: "open" })

    const open = {
      kind: "filter",
      input: { kind: "start", objectTypeId: "Invoice" },
      predicate: { op: "eq", propertyId: "status", value: "open" },
    }
    const files = [
      await put("index.html", "<!doctype html><title>Open</title><p>Open</p>", "text/html"),
      await put("queries/open.json", JSON.stringify(open), "application/json"),
    ]
    const created = await app.fetch(
      new Request(url("/api/artifacts"), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({ kind: "page", title: "Open", files }),
      })
    )
    const body = await created.json()
    expect(created.status).toBe(201)
    const base = `/api/artifacts/${body.artifact.id}/versions`

    const read = await app.fetch(new Request(url(`${base}/latest/queries/open`), alice))
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual({
      kind: "objects",
      objects: [
        {
          primaryId: "inv_1",
          objectTypeId: "Invoice",
          properties: { id: "inv_1", status: "open" },
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
        },
      ],
      total: 1,
      truncated: false,
      resultObjectTypeIds: ["Invoice"],
      readObjectTypeIds: ["Invoice"],
      schema: { properties: { id: { type: "string" }, status: { type: "string" } }, links: {} },
    })

    const missing = await app.fetch(new Request(url(`${base}/1/queries/closed`), alice))
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ code: "query_not_found" })
    expect((await app.fetch(new Request(url(`${base}/2/queries/open`), alice))).status).toBe(404)

    // It exists but is not shared with Bob: refused, as every read of it is.
    const refused = await app.fetch(new Request(url(`${base}/1/queries/open`), bob))
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: "not_shared" })
  })
})

describe("an artifact an object holds", () => {
  // The access rule is core's and proven there; these prove each route answers as it decides.
  test("is read by the object's readers and changed by its editors, over every route", async () => {
    const { app, host, storage, put } = createApp()
    const [alice, bob, carol, dave] = await Promise.all(
      ["alice", "bob", "carol", "dave"].map((userId) => seedSession(storage, userId))
    )
    for (const [userId, groupId] of [
      ["bob", meetingReaders.id],
      ["carol", meetingEditors.id],
    ] as const) {
      await storage.auth.groupMemberships.upsert({
        projectId: PROJECT_ID,
        userId,
        groupId,
        source: "manual",
      })
    }

    const files = [await put("document.md", "# Kick-off", "text/markdown")]
    const created = await app.fetch(
      new Request(url("/api/artifacts"), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({ kind: "document", title: "Kick-off", files }),
      })
    )
    const { artifact } = await created.json()
    const base = `/api/artifacts/${artifact.id}`
    await createTestSixb(host)
      .objects(Meeting)
      .upsert({ properties: { id: "m1", title: "Launch", kickoffDoc: artifactRef(artifact.id) } })

    const send = (
      as: Awaited<ReturnType<typeof seedSession>>,
      path: string,
      method = "GET",
      body?: unknown
    ) =>
      app.fetch(
        new Request(url(path), {
          method,
          headers: method === "GET" ? as.headers : as.mutationHeaders,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      )

    // Bob reads it whole, and comments on it.
    expect(await (await send(bob, base)).json()).toMatchObject({ access: "read" })
    expect((await send(bob, `${base}/versions/latest`)).status).toBe(200)
    expect((await send(bob, `${base}/versions/1/content?path=document.md`)).status).toBe(200)
    expect((await send(bob, `${base}/comments`, "POST", { body: "Agenda?" })).status).toBe(201)
    expect((await (await send(bob, `${base}/comments`)).json()).comments).toHaveLength(1)
    expect(await (await send(bob, `${base}/holders`)).json()).toEqual({
      holders: [
        { objectTypeId: "Meeting", primaryId: "m1", propertyId: "kickoffDoc", title: "Launch" },
      ],
      hasMore: false,
    })

    // Only Carol changes it, and only Alice deletes it.
    const content = { kind: "document", title: "Kick-off", files }
    for (const [path, method, body] of [
      [`${base}/content`, "PUT", content],
      [`${base}/freeze`, "POST", {}],
    ] as const) {
      const refused = await send(bob, path, method, body)
      expect(refused.status, path).toBe(403)
      expect(await refused.json()).toMatchObject({ code: "read_only" })
      expect((await send(carol, path, method, body)).status, path).toBe(200)
    }
    expect(await (await send(carol, base)).json()).toMatchObject({ access: "update" })
    expect((await send(carol, base, "DELETE")).status).toBe(403)

    // Dave reads no meeting: refused everywhere, the list of holders included.
    for (const path of [base, `${base}/versions/latest`, `${base}/comments`, `${base}/holders`]) {
      const refused = await send(dave, path)
      expect(refused.status, path).toBe(403)
      expect(await refused.json()).toMatchObject({ code: "not_shared" })
    }
    expect((await send(dave, "/api/artifacts/art_missing/holders")).status).toBe(404)
  })
})

describe("sharing an artifact", () => {
  test("the owner shares it with a teammate, who reads it until it is unshared", async () => {
    const { app, storage, put } = createApp()
    const alice = await seedSession(storage, "alice", "Alice Martin")
    const bob = await seedSession(storage, "bob")
    const files = [await put("document.md", "# Report", "text/markdown")]
    const created = await app.fetch(
      new Request(url("/api/artifacts"), {
        method: "POST",
        headers: alice.mutationHeaders,
        body: JSON.stringify({ kind: "document", title: "Report", files }),
      })
    )
    const { artifact } = await created.json()
    const base = `/api/artifacts/${artifact.id}`
    const share = (as: typeof alice, entries: unknown) =>
      app.fetch(
        new Request(url(`${base}/sharing/people`), {
          method: "POST",
          headers: as.mutationHeaders,
          body: JSON.stringify({ entries }),
        })
      )

    const shared = await share(alice, [{ principal: { type: "user", id: "bob" }, role: "viewer" }])
    expect(shared.status).toBe(200)
    expect(await shared.json()).toMatchObject({
      people: [
        {
          principal: { type: "user", id: "bob" },
          role: "viewer",
          addedBy: { type: "user", id: "alice" },
        },
      ],
    })

    const read = await app.fetch(new Request(url(base), bob))
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ access: "read" })
    const sharedWithBob = await app.fetch(new Request(url("/api/artifacts?sharedWithMe=true"), bob))
    expect(await sharedWithBob.json()).toMatchObject({ total: 1, artifacts: [{ id: artifact.id }] })
    // Bob reads whom it is shared with too, and whose it is, by name.
    const sharing = await app.fetch(new Request(url(`${base}/sharing`), bob))
    expect(await sharing.json()).toMatchObject({
      owner: { principal: { type: "user", id: "alice" }, name: "Alice Martin" },
      people: [{ principal: { type: "user", id: "bob" } }],
      conversations: [],
      holders: { holders: [], hasMore: false },
    })

    // Only the owner shares it, and only with someone who can have it.
    const byBob = await share(bob, [{ principal: { type: "project" }, role: "viewer" }])
    expect(byBob.status).toBe(403)
    expect(await byBob.json()).toMatchObject({ code: "not_allowed" })
    const unknown = await share(alice, [{ principal: { type: "user", id: "eve" }, role: "viewer" }])
    expect(unknown.status).toBe(400)
    expect(await unknown.json()).toMatchObject({ code: "invalid_share" })

    const unshared = await app.fetch(
      new Request(url(`${base}/sharing/people?type=user&id=bob`), {
        method: "DELETE",
        headers: alice.mutationHeaders,
      })
    )
    expect(await unshared.json()).toEqual({ removed: true })
    const refused = await app.fetch(new Request(url(base), bob))
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: "not_shared" })
  })
})
