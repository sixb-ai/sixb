import { afterEach, describe, expect, jest, test } from "bun:test"
import {
  type ArtifactFile,
  artifactRef,
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  defineShare,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  objectRef,
  prop,
  ref,
  resolveAuthorizationContext,
  SixbHost,
} from "@sixb/core"
import { CANVAS_FILE } from "@sixb/core/artifacts"
import { decodeLiveData, encodeLiveData } from "@sixb/core/artifacts/live"
import {
  documentPdfKey,
  videoExportPlan,
  videoSceneStills,
} from "@sixb/core/internal/artifacts/publish"
import { createSessionCredential } from "@sixb/core/internal/auth"
import { createTestSixb } from "@sixb/core/testing"
import * as decoding from "lib0/decoding"
import * as awarenessProtocol from "y-protocols/awareness"
import * as Y from "yjs"
import { SHARED_ACCESS_GRANT_HEADER_NAME } from "../src/auth/shared-access"
import {
  SHARED_ACCESS_ENDED_CLOSE_CODE,
  SHARED_SOCKET_RECHECK_MS,
} from "../src/routes/ws/shared-sockets"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

// A shared link's visitor, a guest, reaches the artifacts the link's objects hold: it reads them
// through the API, watches them live, follows their events, and comments under a name it gives.
// Core's tests own the access rule; these prove the routes and sockets that ask it.

const projectId = "shared-access-artifacts"

const Meeting = defineObjectType({
  id: "Meeting",
  name: "Meeting",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("board", ref.artifact(), { nullable: true }),
  ],
})

const meetingShare = defineShare("meeting", {
  target: Meeting,
  grants: ({ target }) => [can.view(target)],
})

const hosts = defineGroup("meeting-hosts")
const host_ = defineRole("meeting.host", {
  grantedTo: [hosts],
  grants: [can.view(Meeting), can.edit(Meeting), can.share(meetingShare)],
})

afterEach(() => {
  jest.useRealTimers()
})

async function setup() {
  const storage = new InMemoryStorage()
  const blobStorage = new InMemoryBlobStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [Meeting],
    shares: [meetingShare],
    groups: [hosts],
    roles: [host_],
    storage,
    blobStorage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    auth: { id: "test", kind: "dev" as const },
  })
  const server = new SixbServer({
    host,
    hostname: "127.0.0.1",
    port: 0,
    quiet: true,
    browser: createTestBrowserPolicy(),
  })
  const app = createSixbApi(server)

  // Marie hosts the meeting: a member, signed in, without a profile name.
  await storage.auth.users.create({ id: "usr_marie", projectId, email: "marie@example.com" })
  await storage.auth.groupMemberships.upsert({
    projectId,
    userId: "usr_marie",
    groupId: hosts.id,
    source: "manual",
  })
  const credential = createSessionCredential("ses_marie")
  await storage.auth.sessions.create({
    id: credential.sessionId,
    projectId,
    userId: "usr_marie",
    strategyId: "test",
    tokenHash: credential.tokenHash,
    createdAt: new Date("2026-08-01T00:00:00.000Z"),
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
  })
  const marieCookie = `sixb_session_app=${credential.cookieValue}`

  const marie = createTestSixb(host, {
    authorization: resolveAuthorizationContext({
      principal: { type: "user", id: "usr_marie" },
      groupIds: [hosts.id],
      roles: host.definitions.security.listResolvedRoles(),
    }),
  })

  const put = async (contents: Record<string, string>): Promise<ArtifactFile[]> =>
    Promise.all(
      Object.entries(contents).map(async ([path, body]) => ({
        path,
        file: await blobStorage.put({ body: new TextEncoder().encode(body), fileName: path }),
      }))
    )

  const canvas = await marie.artifacts.create({
    kind: "canvas",
    title: "Kick-off",
    files: await put({
      [CANVAS_FILE]: JSON.stringify({
        items: [
          { id: "welcome", type: "board", file: "boards/welcome.html", x: 0, y: 0, w: 390, h: 844 },
        ],
      }),
      "boards/welcome.html": "<main><h1>Welcome</h1></main>\n",
    }),
  })
  const other = await marie.artifacts.create({
    kind: "document",
    title: "Budget",
    files: await put({ "document.md": "# Budget\n" }),
  })
  const meetings = createTestSixb(host).objects(Meeting)
  await meetings.upsert({ properties: { id: "m1", board: artifactRef(canvas.artifact.id) } })
  await meetings.upsert({ properties: { id: "m2", board: artifactRef(other.artifact.id) } })

  /** A link to `m1`, as Marie issues it. */
  const link = () =>
    marie.shares.issue(meetingShare, {
      target: objectRef(Meeting, "m1"),
      destinationPath: "/meetings/m1",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    })

  /**
   * A visitor of a link to `m1`, a new one unless they open `invitation` again: the session its
   * secret opened, as a browser holds it.
   */
  const visit = async (invitation?: Awaited<ReturnType<typeof link>>) => {
    invitation ??= await link()
    const grantId = invitation.grant.id
    const exchanged = await app.fetch(
      new Request("http://api.localhost/api/shared-access/exchange", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: invitation.secret }),
      })
    )
    const session = (await exchanged.json()) as { csrfToken: string; guestId: string }
    const cookie = (exchanged.headers as Headers & { getSetCookie(): string[] })
      .getSetCookie()
      .map((value) => value.slice(0, value.indexOf(";")))
      .join("; ")

    const request = (method: string, path: string, body?: unknown) =>
      app.fetch(
        new Request(`http://api.localhost${path}`, {
          method,
          headers: {
            cookie,
            [SHARED_ACCESS_GRANT_HEADER_NAME]: grantId,
            "x-sixb-csrf": session.csrfToken,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      )
    const name = (value: string, csrf = session.csrfToken) =>
      app.fetch(
        new Request(`http://api.localhost/api/shared-access/${grantId}/name`, {
          method: "PUT",
          headers: { cookie, "content-type": "application/json", "x-sixb-csrf": csrf },
          body: JSON.stringify({ name: value }),
        })
      )
    /** Gives the name through the started server, which holds the guest's socket. */
    const nameLive = (value: string) =>
      fetch(`http://127.0.0.1:${server.getPort()}/api/shared-access/${grantId}/name`, {
        method: "PUT",
        headers: { cookie, "content-type": "application/json", "x-sixb-csrf": session.csrfToken },
        body: JSON.stringify({ name: value }),
      })
    return { grantId, invitation, cookie, guestId: session.guestId, request, name, nameLive }
  }

  // Her browser sends its CSRF token with every request, as it must with a change.
  const asMarie = (method: string, path: string, body?: unknown) =>
    app.fetch(
      new Request(`http://api.localhost${path}`, {
        method,
        headers: {
          cookie: `${marieCookie}; sixb_csrf_app=csrf_1`,
          "x-sixb-csrf": "csrf_1",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    )

  return {
    host,
    storage,
    blobStorage,
    server,
    app,
    marie,
    marieCookie,
    asMarie,
    visit,
    put,
    meetings,
    canvasId: canvas.artifact.id,
    otherId: other.artifact.id,
  }
}

/** The worker's pictures of a version's boards, in both modes and sizes: each board is ready. */
async function pictureBoards(
  storage: InMemoryStorage,
  blobStorage: InMemoryBlobStorage,
  artifactId: string
): Promise<readonly { readonly id: string; readonly renderKey: string }[]> {
  const version = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
  const boards =
    version?.outline.kind === "canvas"
      ? version.outline.items.flatMap((item) =>
          item.type === "board" && item.renderKey
            ? [{ id: item.id, renderKey: item.renderKey }]
            : []
        )
      : []

  const picture = await blobStorage.put({
    body: new TextEncoder().encode("a picture"),
    fileName: "board.png",
    mediaType: "image/png",
  })
  await storage.artifacts.putBoardPreviews({
    projectId,
    previews: boards.flatMap((board) =>
      (["light", "dark"] as const).flatMap((theme) =>
        (["full", "small"] as const).map((size) => ({
          renderKey: board.renderKey,
          theme,
          size,
          file: picture,
          createdAt: new Date(),
        }))
      )
    ),
  })
  return boards
}

describe("a shared link's guest", () => {
  // Guard proof: drop `sharedSession` from getArtifact in core's api-routes.ts; the boundary then
  // refuses the guest the canvas its meeting holds.
  test("reads the artifacts its link's objects hold, and nothing else", async () => {
    const { visit, canvasId, otherId } = await setup()
    const guest = await visit()

    const read = await guest.request("GET", `/api/artifacts/${canvasId}`)
    expect(read.status).toBe(200)
    const detail = await read.json()
    expect(detail).toMatchObject({ artifact: { id: canvasId }, access: "read" })
    // Its link opens an object, whose artifacts it reads at every version.
    expect(detail).not.toHaveProperty("latestOnly")
    expect(read.headers.get("cache-control")).toBe("no-store")

    const version = await guest.request("GET", `/api/artifacts/${canvasId}/versions/latest`)
    expect(version.status).toBe(200)
    expect((await guest.request("GET", `/api/artifacts/${canvasId}/holders`)).status).toBe(200)
    expect((await guest.request("GET", `/api/artifacts/${canvasId}/comments`)).status).toBe(200)

    // A board loads as an `<img>` or a frame would: the grant in the query, the cookie as the
    // credential.
    const board = await guest.request(
      "GET",
      `/api/artifacts/${canvasId}/versions/latest/content?path=boards/welcome.html&shareGrant=${guest.grantId}`
    )
    expect(board.status).toBe(200)
    expect(await board.text()).toContain("Welcome")

    // Another meeting's artifact is not shared with the guest.
    const elsewhere = await guest.request("GET", `/api/artifacts/${otherId}`)
    expect(elsewhere.status).toBe(403)
    expect(await elsewhere.json()).toMatchObject({ code: "not_shared" })
  })

  // An `<img>`, a `<video>` or a download link sends cookies and no header: the grant is named in
  // the query. Guard proof: drop the `/content` and `/preview` routes from
  // SHARED_QUERY_SELECTOR_ROUTES (auth/shared-access.ts); the guest's pictures are then refused.
  test("loads a board's picture and a file the way a browser's tags do", async () => {
    const { app, storage, blobStorage, visit, canvasId } = await setup()
    const guest = await visit()

    // The worker pictured the welcome board in light mode.
    const version = await storage.artifacts.getVersion({
      projectId,
      artifactId: canvasId,
      version: 1,
    })
    const board = version?.outline.kind === "canvas" ? version.outline.items[0] : undefined
    if (board?.type !== "board" || !board.renderKey) throw new Error("Expected a board.")
    const picture = await blobStorage.put({
      body: new TextEncoder().encode("a picture"),
      fileName: "welcome.png",
      mediaType: "image/png",
    })
    await storage.artifacts.putBoardPreviews({
      projectId,
      previews: (["light", "dark"] as const).map((theme) => ({
        renderKey: board.renderKey as string,
        theme,
        size: "full" as const,
        file: picture,
        createdAt: new Date(),
      })),
    })

    const base = `http://api.localhost/api/artifacts/${canvasId}/versions/1`
    const urls = [
      `${base}/boards/welcome/preview?theme=light&key=${board.renderKey}`,
      `${base}/content?path=boards/welcome.html&disposition=inline`,
    ]
    const load = (url: string, headers: Record<string, string>) =>
      app.fetch(new Request(url, { headers }))

    for (const url of urls) {
      const loaded = await load(`${url}&shareGrant=${guest.grantId}`, { cookie: guest.cookie })
      expect(loaded.status, url).toBe(200)
      expect(loaded.headers.get("cache-control"), url).toBe("no-store")

      // The query only names the grant: without its cookie, nothing loads.
      expect((await load(`${url}&shareGrant=${guest.grantId}`, {})).status, url).toBe(401)
      // Without the query, the request is nobody's.
      expect((await load(url, { cookie: guest.cookie })).status, url).toBe(401)
    }
  })

  // A board of a version that holds queries is pictured with its author's answers, which the
  // link does not grant. Guard proof: return true from seesBoardPreviews (routes/artifacts.ts);
  // the guest then loads Marie's picture of every meeting.
  test("shows no picture of a board that reads data the link does not grant", async () => {
    const { app, storage, blobStorage, marie, asMarie, visit, put, meetings, canvasId } =
      await setup()
    const guest = await visit()

    // A canvas whose boards read nothing keeps its pictures for the guest.
    await pictureBoards(storage, blobStorage, canvasId)
    const plain = await guest.request("GET", `/api/artifacts/${canvasId}/versions/1`)
    expect(await plain.json()).toMatchObject({ boardPreviews: { welcome: "ready" } })

    const board = {
      id: "agenda",
      type: "board",
      file: "boards/agenda.html",
      x: 0,
      y: 0,
      w: 390,
      h: 844,
    }
    const live = await marie.artifacts.create({
      kind: "canvas",
      title: "Every meeting",
      files: await put({
        [CANVAS_FILE]: JSON.stringify({ items: [board] }),
        "boards/agenda.html": "<main><h1>Meetings</h1></main>\n",
        "queries/meetings.json": JSON.stringify({
          kind: "start",
          objectTypeId: "Meeting",
        }),
      }),
    })
    await meetings.upsert({ properties: { id: "m1", board: artifactRef(live.artifact.id) } })
    const [pictured] = await pictureBoards(storage, blobStorage, live.artifact.id)

    const base = `/api/artifacts/${live.artifact.id}/versions/1`
    const preview = `${base}/boards/agenda/preview?theme=light&key=${pictured?.renderKey}`
    const statuses = async (response: Response) =>
      ((await response.json()) as { boardPreviews?: Record<string, string> }).boardPreviews

    // Marie sees her pictures.
    expect(await statuses(await asMarie("GET", base))).toEqual({ agenda: "ready" })
    expect((await asMarie("GET", preview)).status).toBe(200)

    // The guest sees the board's outline, and runs its query with their own rights once it opens.
    expect(await statuses(await guest.request("GET", base))).toEqual({ agenda: "none" })
    const refused = await app.fetch(
      new Request(`http://api.localhost${preview}&shareGrant=${guest.grantId}`, {
        headers: { cookie: guest.cookie },
      })
    )
    expect(refused.status).toBe(404)
    expect(await refused.json()).toMatchObject({ code: "preview_not_found" })
  })

  // A designed document's PDF downloads by a link. Guard proof: drop `/pdf` from LOADED_BY_TAGS
  // (auth/shared-access.ts); the guest's download is then refused.
  test("downloads a document's PDF the way a link does", async () => {
    const { app, storage, blobStorage, marie, put, meetings, visit } = await setup()
    const proposal = await marie.artifacts.create({
      kind: "document",
      title: "Proposal",
      files: await put({
        "document.html": "<!doctype html><html><body><h1>Proposal</h1></body></html>",
      }),
    })
    await meetings.upsert({ properties: { id: "m1", board: artifactRef(proposal.artifact.id) } })
    const guest = await visit()

    // The worker printed it.
    await storage.artifacts.putPdf({
      projectId,
      renderKey: documentPdfKey(proposal.version) ?? "",
      file: await blobStorage.put({
        body: new TextEncoder().encode("%PDF-1.7 proposal"),
        fileName: "Proposal.pdf",
        mediaType: "application/pdf",
      }),
      pages: 1,
      createdAt: new Date(),
    })

    const downloaded = await app.fetch(
      new Request(
        `http://api.localhost/api/artifacts/${proposal.artifact.id}/versions/1/pdf?shareGrant=${guest.grantId}`,
        { headers: { cookie: guest.cookie } }
      )
    )
    expect(downloaded.status).toBe(200)
    expect(await downloaded.text()).toBe("%PDF-1.7 proposal")
  })

  // A video's poster, its chapters' stills and its MP4 load as an `<img>` and a download link do,
  // and a still shows what its scenes play from other artifacts as Marie reads them. Guard proof:
  // drop `/still`, `/poster` and `/video` from LOADED_BY_TAGS (auth/shared-access.ts), and each
  // load is refused; return true from seesVideoStill (routes/artifacts.ts), and the guest loads the
  // stills that show Marie's logo; check the still's scene alone there, and the guest loads the
  // credits', which fade in over it.
  test("loads a video's poster, its stills and its MP4 the way a browser's tags do", async () => {
    const { app, storage, blobStorage, marie, put, meetings, visit } = await setup()

    const logo = await marie.artifacts.create({
      kind: "file",
      title: "Logo",
      files: await put({ "logo.png": "logo" }),
    })
    const scene = (id: string, body = "") =>
      `<template><div data-composition-id="${id}" data-width="1280" data-height="720"><h1>${id}</h1>${body}</div></template>`
    const host = (id: string, start: string) =>
      `<div data-composition-id="${id}" data-composition-src="scenes/${id}.html" data-start="${start}" data-duration="2"></div>`
    const video = await marie.artifacts.create({
      kind: "video",
      title: "Recap",
      files: await put({
        "index.html": `<html><body><div data-composition-id="main" data-width="1280" data-height="720">${host("intro", "0")}${host("outro", "intro")}${host("credits", "outro - 0.5")}</div></body></html>`,
        "scenes/intro.html": scene("intro"),
        "scenes/outro.html": scene("outro", `<img src="artifact:${logo.artifact.id}/logo.png">`),
        "scenes/credits.html": scene("credits"),
      }),
    })
    await meetings.upsert({ properties: { id: "m1", board: artifactRef(video.artifact.id) } })
    const guest = await visit()

    // The worker snapshotted every scene and joined the MP4 the guest's export names: the logo,
    // which the link does not grant, resolves to nothing for them.
    const { version } = video
    if (version.outline.kind !== "video") throw new Error("Expected a video.")
    const keep = async (key: string, body: string) =>
      storage.artifacts.putVideoRender({
        projectId,
        key,
        file: await blobStorage.put({ body: new TextEncoder().encode(body), fileName: "still" }),
        createdAt: new Date(),
      })
    for (const each of videoSceneStills(version.outline)) await keep(each.key, each.scene)
    const plan = videoExportPlan({
      outline: version.outline,
      files: version.files,
      references: version.references,
      media: [{ address: `artifact:${logo.artifact.id}/logo.png` }],
    })
    await keep(plan.key, "mp4")

    const base = `http://api.localhost/api/artifacts/${video.artifact.id}/versions/1`
    const load = (path: string) =>
      app.fetch(
        new Request(`${base}${path}?shareGrant=${guest.grantId}`, {
          headers: { cookie: guest.cookie },
        })
      )

    expect(await (await load("/poster")).text()).toBe("intro")
    expect(await (await load("/scenes/intro/still")).text()).toBe("intro")
    expect(await (await load("/video")).text()).toBe("mp4")

    // The outro shows the logo, and so may the credits, which fade in over it.
    for (const id of ["outro", "credits"]) {
      const refused = await load(`/scenes/${id}/still`)
      expect(refused.status, id).toBe(404)
      expect(await refused.json()).toMatchObject({ code: "still_not_found" })
    }
  })

  // Guard proof: opt any of these routes into `sharedSession` in core's api-routes.ts; the
  // boundary then lets the guest's request through.
  test("writes nothing, keeps nothing, and lists no gallery", async () => {
    const { visit, canvasId } = await setup()
    const guest = await visit()
    const files = { kind: "canvas", title: "Mine", files: [] }

    for (const [method, path, body] of [
      ["GET", "/api/artifacts", undefined],
      ["POST", "/api/artifacts", files],
      ["PUT", `/api/artifacts/${canvasId}/content`, files],
      ["POST", `/api/artifacts/${canvasId}/freeze`, {}],
      ["DELETE", `/api/artifacts/${canvasId}`, undefined],
      ["GET", `/api/artifacts/${canvasId}/state`, undefined],
      ["PUT", `/api/artifacts/${canvasId}/state/seen`, { value: true }],
      ["GET", `/api/artifacts/${canvasId}/restore-points`, undefined],
      ["POST", `/api/artifacts/${canvasId}/restore-points/1/restore`, {}],
      ["POST", `/api/artifacts/${canvasId}/comments/cmt_x/resolve`, {}],
      ["PATCH", `/api/artifacts/${canvasId}/comments/cmt_x`, { body: "Hm" }],
      ["DELETE", `/api/artifacts/${canvasId}/comments/cmt_x`, undefined],
    ] as const) {
      const refused = await guest.request(method, path, body)
      expect(refused.status, `${method} ${path}`).toBe(403)
      expect(await refused.json()).toEqual({
        error: "Shared access is not allowed for this request",
      })
    }
  })

  // Guard proof: drop the `email` option from commentAuthors in routes/artifacts.ts; the guest
  // then reads Marie's email beside her comment.
  test("comments under the name it gives once, and never learns a member's email", async () => {
    const { visit, marie, asMarie, canvasId } = await setup()
    const guest = await visit()
    const path = `/api/artifacts/${canvasId}/comments`

    const nameless = await guest.request("POST", path, { body: "Can we start at 9?" })
    expect(nameless.status).toBe(400)
    expect(await nameless.json()).toMatchObject({ code: "name_required" })

    // A name is checked after the session and its CSRF token.
    expect((await guest.name("Ava", "x".repeat(43))).status).toBe(403)
    const blank = await guest.name("  \n ")
    expect(blank.status).toBe(400)
    expect(await blank.json()).toMatchObject({ code: "invalid_name" })

    const named = await guest.name("  Ava   Martin ")
    expect(named.status).toBe(200)
    expect(await named.json()).toMatchObject({ guestId: guest.guestId, guestName: "Ava Martin" })

    const added = await guest.request("POST", path, { body: "Can we start at 9?" })
    expect(added.status).toBe(201)
    const comment = (await added.json()) as { id: string }
    expect(comment).toMatchObject({
      author: { type: "guest", id: guest.guestId },
      authorName: "Ava Martin",
    })
    await marie.artifacts.comments.create(canvasId, { body: "Sure", parentId: comment.id })

    const authors = async (response: Response) =>
      ((await response.json()) as { comments: { authorName: string | null }[] }).comments.map(
        (comment) => comment.authorName
      )
    expect(await authors(await guest.request("GET", path))).toEqual(["Ava Martin", null])
    expect(await authors(await asMarie("GET", path))).toEqual(["Ava Martin", "marie@example.com"])
  })

  // Guard proofs: return every comment to a guest in core's `comments.list`, and Ava reads the
  // team's thread; drop the `reads(parent)` check in its `create`, and Owen replies in hers.
  test("reads the threads its link's guests started with the team's replies, not the team's own", async () => {
    const { visit, marie, asMarie, canvasId } = await setup()
    const path = `/api/artifacts/${canvasId}/comments`
    const post = async (response: Response | Promise<Response>) => {
      const posted = await response
      expect(posted.status).toBe(201)
      return ((await posted.json()) as { id: string }).id
    }
    const listed = async (response: Response | Promise<Response>) =>
      ((await (await response).json()) as { comments: { id: string }[] }).comments.map(
        (comment) => comment.id
      )

    const ava = await visit()
    await ava.name("Ava Martin")
    const question = await post(ava.request("POST", path, { body: "Can we start at 9?" }))
    const say = async (body: string, parentId?: string) =>
      (await marie.artifacts.comments.create(canvasId, { body, ...(parentId ? { parentId } : {}) }))
        .id
    const answer = await say("Yes.", question)
    const internal = await say("Their budget is tight.")
    const internalReply = await say("Hm.", internal)

    expect(await listed(ava.request("GET", path))).toEqual([question, answer])
    expect(await listed(asMarie("GET", path))).toEqual([question, answer, internal, internalReply])

    // The team's thread is missing to her, not forbidden.
    const hidden = await ava.request("POST", path, { body: "Hm", parentId: internal })
    expect(hidden.status).toBe(404)
    expect(await hidden.json()).toMatchObject({ code: "comment_not_found" })

    // Back later, in a new session of the same link, the thread and the answer are still hers.
    const later = await visit(ava.invitation)
    expect(later.guestId).not.toBe(ava.guestId)
    expect(await listed(later.request("GET", path))).toEqual([question, answer])
    await later.name("Ava Martin")
    const thanks = await post(later.request("POST", path, { body: "Thanks!", parentId: question }))
    expect(await listed(ava.request("GET", path))).toEqual([question, answer, thanks])

    // Another link to the same meeting reads none of it, and replies in none of it.
    const owen = await visit()
    await owen.name("Owen Reed")
    expect(await listed(owen.request("GET", path))).toEqual([])
    const elsewhere = await owen.request("POST", path, { body: "Me too", parentId: question })
    expect(elsewhere.status).toBe(404)
    expect(await elsewhere.json()).toMatchObject({ code: "comment_not_found" })
  })

  // Guard proof: drop the read from the timer in SharedSockets (routes/ws/shared-sockets.ts); the
  // revoked guest's socket then stays open, watching.
  test("watches its canvas live under its name, until the link is revoked", async () => {
    jest.useFakeTimers()
    const { server, storage, visit, canvasId } = await setup()
    const guest = await visit()
    await guest.name("Ava Martin")
    await server.start()

    const socket = openSocket(server, `/ws/artifacts?shareGrant=${guest.grantId}`, guest.cookie)
    try {
      expect(await socket.next()).toEqual({ type: "connected", channel: "artifacts" })
      socket.send({ type: "join", artifactId: canvasId })
      expect(await socket.next()).toMatchObject({
        type: "joined",
        artifactId: canvasId,
        access: "watch",
        user: { id: `guest:${guest.guestId}`, name: "Ava Martin", guest: true },
      })

      await storage.shareSessions.revoke({
        projectId,
        id: guest.guestId,
        revokedAt: new Date(),
      })
      jest.advanceTimersByTime(SHARED_SOCKET_RECHECK_MS)
      expect(await socket.closed).toBe(SHARED_ACCESS_ENDED_CLOSE_CODE)

      // And the next request is refused.
      expect((await guest.request("GET", `/api/artifacts/${canvasId}`)).status).toBe(401)
    } finally {
      socket.close()
      await server.stop()
    }
  })

  // Guard proof: drop `onRenamed` from the live socket's SharedSockets.open (routes/ws/artifacts.ts);
  // Marie then still sees the guest unnamed after they gave their name.
  test("shows a guest under the name they give once they are watching", async () => {
    const { server, visit, canvasId, marieCookie } = await setup()
    const guest = await visit()
    await server.start()

    const watching = openSocket(server, `/ws/artifacts?shareGrant=${guest.grantId}`, guest.cookie)
    const marie = openSocket(server, "/ws/artifacts", marieCookie)
    try {
      expect(await watching.next()).toMatchObject({ type: "connected" })
      watching.send({ type: "join", artifactId: canvasId })
      expect(await watching.until((message) => message.type === "joined")).toMatchObject({
        user: { name: "", guest: true },
      })

      // The guest points somewhere, as a client's awareness does.
      const doc = new Y.Doc()
      const awareness = new awarenessProtocol.Awareness(doc)
      awareness.setLocalState({ cursor: { x: 1, y: 1 } })
      const update = awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID])
      watching.send({ type: "awareness", artifactId: canvasId, data: encodeLiveData(update) })

      expect(await marie.next()).toMatchObject({ type: "connected" })
      marie.send({ type: "join", artifactId: canvasId })
      const guestUser = async () => {
        const message = await marie.until(
          (each) => each.type === "awareness" && guestStateOf(each, doc.clientID) !== undefined
        )
        return guestStateOf(message, doc.clientID)?.user
      }
      expect(await guestUser()).toMatchObject({ name: "", guest: true })

      // The name comes from the session, never from what the client says of itself.
      expect((await guest.nameLive("Ava Martin")).status).toBe(200)
      expect(await guestUser()).toMatchObject({ name: "Ava Martin", guest: true })
    } finally {
      watching.close()
      marie.close()
      await server.stop()
    }
  })

  // Guard proof: drop `shared.open(ws)` from routes/ws/events.ts; the revoked guest's event stream
  // then stays open, still delivering the team's comments.
  test("closes the event stream once the link is revoked", async () => {
    jest.useFakeTimers()
    const { server, storage, visit } = await setup()
    const guest = await visit()
    await server.start()

    const socket = openSocket(server, `/ws/events?shareGrant=${guest.grantId}`, guest.cookie)
    try {
      expect(await socket.next()).toEqual({ type: "connected", channel: "events" })

      await storage.shareSessions.revoke({ projectId, id: guest.guestId, revokedAt: new Date() })
      jest.advanceTimersByTime(SHARED_SOCKET_RECHECK_MS)
      expect(await socket.closed).toBe(SHARED_ACCESS_ENDED_CLOSE_CODE)
    } finally {
      socket.close()
      await server.stop()
    }
  })

  // Guard proof: answer `[]` for delegated authority in core's `events.visible`; the guest's
  // subscription then delivers nothing.
  test("follows the events of its artifacts, and no others", async () => {
    const { server, marie, visit, canvasId, otherId } = await setup()
    const guest = await visit()
    await guest.name("Ava Martin")
    await server.start()

    const socket = openSocket(server, `/ws/events?shareGrant=${guest.grantId}`, guest.cookie)
    try {
      expect(await socket.next()).toEqual({ type: "connected", channel: "events" })
      socket.send({ type: "subscribe", topic: "artifacts" })
      expect(await socket.next()).toMatchObject({ type: "subscribed" })

      // The other meeting's comment and the team's own thread come first: the first event
      // delivered proves both filters.
      await marie.artifacts.comments.create(otherId, { body: "Not for guests" })
      await marie.artifacts.comments.create(canvasId, { body: "Internal: keep it short" })
      const added = await guest.request("POST", `/api/artifacts/${canvasId}/comments`, {
        body: "Can we start at 9?",
      })
      const question = (await added.json()) as { id: string }
      expect(await socket.next()).toMatchObject({
        type: "event",
        event: {
          type: "artifact.commented",
          payload: { artifactId: canvasId, commentId: question.id, action: "created" },
        },
      })

      // The team's reply in the guest's thread reaches them.
      const reply = await marie.artifacts.comments.create(canvasId, {
        body: "Welcome aboard",
        parentId: question.id,
      })
      expect(await socket.next()).toMatchObject({
        type: "event",
        event: {
          type: "artifact.commented",
          payload: { commentId: reply.id, parentId: question.id, shareGrantId: guest.grantId },
        },
      })
    } finally {
      socket.close()
      await server.stop()
    }
  })

  // Guard proof: drop the origin check in createSixbApi's onRequest; another site's page then
  // opens the guest's socket with their cookie.
  test("opens no socket from another site's page", async () => {
    const { app, visit } = await setup()
    const guest = await visit()

    const hijacked = await app.fetch(
      new Request(`http://api.localhost/ws/artifacts?shareGrant=${guest.grantId}`, {
        headers: {
          cookie: guest.cookie,
          origin: "https://attacker.example",
          connection: "upgrade",
          upgrade: "websocket",
        },
      })
    )
    expect(hijacked.status).toBe(403)
  })
})

/**
 * A socket to the server, presenting a guest's cookies as a browser would: messages are buffered
 * so none is lost between two awaits, and `closed` settles with the close code.
 */
function openSocket(server: SixbServer, path: string, cookie: string) {
  // Bun's WebSocket accepts an options object with `headers`; the DOM lib types only model the
  // subprotocols argument, so widen at the call site.
  const ws = new WebSocket(`ws://127.0.0.1:${server.getPort()}${path}`, {
    headers: { cookie },
  } as unknown as string[])
  const received: unknown[] = []
  let wake: (() => void) | undefined
  ws.addEventListener("message", (event) => {
    received.push(JSON.parse(String((event as MessageEvent).data)))
    wake?.()
  })
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener("close", (event) => resolve((event as CloseEvent).code))
  })
  const opened = new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()))

  const next = async (): Promise<unknown> => {
    while (received.length === 0) await new Promise<void>((resolve) => (wake = resolve))
    return received.shift()
  }

  return {
    closed,
    next,
    /** The next message that matches, skipping the others. */
    async until(matches: (message: Record<string, unknown>) => boolean) {
      for (;;) {
        const message = (await next()) as Record<string, unknown>
        if (matches(message)) return message
      }
    },
    send(message: unknown) {
      void opened.then(() => ws.send(JSON.stringify(message)))
    },
    close() {
      ws.close()
    },
  }
}

/** The awareness state a live `awareness` message carries for one client, if it carries one. */
function guestStateOf(
  message: Record<string, unknown>,
  clientId: number
): { readonly user?: unknown } | undefined {
  const bytes = decodeLiveData(String(message.data))
  if (!bytes) return undefined

  const decoder = decoding.createDecoder(bytes)
  const count = decoding.readVarUint(decoder)
  for (let index = 0; index < count; index += 1) {
    const client = decoding.readVarUint(decoder)
    decoding.readVarUint(decoder)
    const state = JSON.parse(decoding.readVarString(decoder)) as { readonly user?: unknown } | null
    if (client === clientId && state) return state
  }
  return undefined
}

describe("a link to an artifact", () => {
  // Guard proof: drop `readsLatestOnly` from the getArtifact route (routes/artifacts.ts); the
  // guest is then listed both versions. Read `linked` there for any reader; the guest is told of it.
  test("lets its guest read the artifact's latest version until its owner revokes it", async () => {
    const { marie, asMarie, visit, put, canvasId, otherId } = await setup()
    await marie.artifacts.freeze(otherId)
    await marie.artifacts.update(otherId, {
      kind: "document",
      title: "Budget, final",
      files: await put({ "document.md": "# Budget, final\n" }),
    })

    const linked = async () =>
      ((await (await asMarie("GET", `/api/artifacts/${otherId}`)).json()) as { linked?: boolean })
        .linked
    expect(await linked()).toBeUndefined()

    const created = await asMarie("POST", `/api/artifacts/${otherId}/links`)
    expect(created.status).toBe(201)
    // Whoever may change it is told that what they write reaches the link's guests.
    expect(await linked()).toBe(true)
    expect(created.headers.get("cache-control")).toBe("no-store")
    const { link } = (await created.json()) as {
      link: { id: string; artifactId: string; url: string }
    }
    expect(link.artifactId).toBe(otherId)
    const secret = link.url.slice(link.url.lastIndexOf("/") + 1)
    expect(link.url).toEndWith(`/s/${secret}`)

    // Whoever may change the artifact can copy the link again.
    const sharing = await asMarie("GET", `/api/artifacts/${otherId}/sharing`)
    expect(await sharing.json()).toMatchObject({
      links: [{ id: link.id, artifactId: otherId, url: link.url }],
    })

    const guest = await visit({ grant: { id: link.id }, secret } as Parameters<typeof visit>[0])
    const read = await guest.request("GET", `/api/artifacts/${otherId}`)
    expect(read.status).toBe(200)
    const body = (await read.json()) as {
      access: string
      versions: { version: number }[]
      latestOnly?: boolean
    }
    expect(body.access).toBe("read")
    expect(body.versions.map((version) => version.version)).toEqual([2])
    expect(body.latestOnly).toBe(true)
    expect(body).not.toHaveProperty("linked")
    expect((await guest.request("GET", `/api/artifacts/${otherId}/versions/1`)).status).toBe(404)
    expect((await guest.request("GET", `/api/artifacts/${otherId}/versions/2`)).status).toBe(200)
    // The canvas the meeting holds is not what this link opens.
    expect((await guest.request("GET", `/api/artifacts/${canvasId}`)).status).toBe(403)
    // A guest makes no link of their own.
    expect((await guest.request("POST", `/api/artifacts/${otherId}/links`)).status).toBe(403)

    const revoked = await asMarie("POST", `/api/artifacts/links/${link.id}/revoke`)
    expect(revoked.status).toBe(200)
    const gone = (await revoked.json()) as { link: { id: string; revokedAt?: string } }
    expect(gone.link).toMatchObject({ id: link.id, revokedAt: expect.any(String) })
    expect(gone.link).not.toHaveProperty("url")
    expect(await linked()).toBeUndefined()
    expect((await guest.request("GET", `/api/artifacts/${otherId}`)).status).toBe(401)
    expect((await asMarie("POST", "/api/artifacts/links/shr_missing/revoke")).status).toBe(404)
  })

  test("lets its guest read none of the data the artifact queries", async () => {
    const { marie, asMarie, visit, put } = await setup()
    const live = await marie.artifacts.create({
      kind: "canvas",
      title: "Every meeting",
      files: await put({
        [CANVAS_FILE]: JSON.stringify({
          items: [
            { id: "agenda", type: "board", file: "boards/agenda.html", x: 0, y: 0, w: 390, h: 844 },
          ],
        }),
        "boards/agenda.html": "<main><h1>Meetings</h1></main>\n",
        "queries/meetings.json": JSON.stringify({ kind: "start", objectTypeId: "Meeting" }),
      }),
    })
    const { link } = (await (
      await asMarie("POST", `/api/artifacts/${live.artifact.id}/links`)
    ).json()) as { link: { id: string; url: string } }
    const guest = await visit({
      grant: { id: link.id },
      secret: link.url.slice(link.url.lastIndexOf("/") + 1),
    } as Parameters<typeof visit>[0])

    const query = `/api/artifacts/${live.artifact.id}/versions/1/queries/meetings`
    const mine = (await (await asMarie("GET", query)).json()) as { objects: unknown[] }
    expect(mine.objects).toHaveLength(2)
    // The link opens the artifact alone: the meetings it reads stay the team's.
    expect((await guest.request("GET", query)).status).toBe(403)
  })

  test("lets its guest comment under a name, in threads the team's own stay out of", async () => {
    const { marie, asMarie, visit, otherId } = await setup()
    const { link } = (await (await asMarie("POST", `/api/artifacts/${otherId}/links`)).json()) as {
      link: { id: string; url: string }
    }
    const guest = await visit({
      grant: { id: link.id },
      secret: link.url.slice(link.url.lastIndexOf("/") + 1),
    } as Parameters<typeof visit>[0])
    const path = `/api/artifacts/${otherId}/comments`
    await marie.artifacts.comments.create(otherId, { body: "Team only" })

    expect((await guest.name("Ava Martin")).status).toBe(200)
    const added = await guest.request("POST", path, { body: "Is this final?" })
    expect(added.status).toBe(201)
    const comment = (await added.json()) as { id: string }
    await marie.artifacts.comments.create(otherId, { body: "Yes", parentId: comment.id })

    const bodies = async (response: Response) =>
      ((await response.json()) as { comments: { body: string }[] }).comments.map(
        (each) => each.body
      )
    expect(await bodies(await guest.request("GET", path))).toEqual(["Is this final?", "Yes"])
    expect(await bodies(await asMarie("GET", path))).toEqual(["Team only", "Is this final?", "Yes"])
  })
})
