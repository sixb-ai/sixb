import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { cp, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ARTIFACT_KINDS as API_KINDS,
  formatArtifactAddress,
  parseArtifactAddress,
} from "@sixb/core/artifacts"
import { keepsDocument } from "@sixb/core/internal/artifacts/live"
import { ARTIFACT_LIMITS } from "@sixb/core/internal/artifacts/publish"
import { ARTIFACT_FOLDER_FILE, MAX_ARTIFACT_FILES } from "../src/artifact-folder"
import { escapePart } from "../src/commands/artifact-parts"
import { ARTIFACT_KINDS, MERGED_KINDS } from "../src/commands/artifact-publish"
import { CliError } from "../src/output"
import {
  type ArtifactInstance,
  folderOf as writeFolder,
  startArtifactInstance,
} from "./artifact-instance"

// The commands against the real API, over HTTP: what they send is what it takes, and a folder
// follows the artifact it holds.

let root: string
let instance: ArtifactInstance

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sixb-cli-artifacts-"))
  instance = await startArtifactInstance()
})

afterEach(async () => {
  await instance.stop()
  await rm(root, { recursive: true, force: true })
})

/** Publishes without looking at it in a browser, which `check.e2e.ts` does. */
const run = (...args: string[]) =>
  instance.run(...args, ...(args[0] === "publish" ? ["--no-check"] : []))

async function refusal(...args: string[]): Promise<CliError> {
  const error = await run(...args).catch((caught: unknown) => caught)
  if (!(error instanceof CliError)) throw new Error(`Not refused: ${JSON.stringify(error)}`)
  return error
}

const folderOf = (name: string, files: Readonly<Record<string, string>>) =>
  writeFolder(root, name, files)

const text = (folder: string, path: string) => readFile(join(folder, path), "utf8")

/** The requests sent while `work` runs, as `METHOD /path`. */
async function requestsOf(work: () => Promise<unknown>): Promise<string[]> {
  const fetched = spyOn(globalThis, "fetch")
  try {
    await work()
    return fetched.mock.calls.map(
      ([url, init]) => `${init?.method} ${new URL(String(url)).pathname}`
    )
  } finally {
    fetched.mockRestore()
  }
}

const DOCUMENT = "# Review\n\nIntro stays.\n\n## North\n\nQuiet.\n\n## South\n\nBusy.\n"

test("restates the API's kinds, those that merge, and its file limit", () => {
  expect<readonly string[]>(ARTIFACT_KINDS).toEqual(API_KINDS)
  expect([...MERGED_KINDS].sort()).toEqual(API_KINDS.filter(keepsDocument).sort())
  expect(MAX_ARTIFACT_FILES).toBe(ARTIFACT_LIMITS.maxFiles)
})

describe("sixb artifacts publish", () => {
  test("publishes a folder, then updates the same artifact from it", async () => {
    const folder = await folderOf("review", {
      "document.md": `${DOCUMENT}\n![Chart](figures/chart.svg)\n`,
      "figures/chart.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
      ".notes": "mine",
    })

    const created = await run("publish", folder, "--kind", "document", "--title", "Q3 review")
    expect(created).toMatchObject({
      kind: "document",
      title: "Q3 review",
      version: 1,
      created: true,
    })

    await writeFile(join(folder, "document.md"), "# Review\n\n![Chart](figures/chart.svg)\n")
    let updated: Record<string, unknown> = {}
    const requests = await requestsOf(async () => {
      updated = await run("publish", folder)
    })
    expect(updated).toMatchObject({ id: created.id, title: "Q3 review", created: false })
    expect(updated.revision).toBe(created.revision + 1)
    // Red check: drop `holdsFile` from storeFiles; the chart, unchanged, is sent again.
    expect(requests.filter((request) => request === "POST /api/files")).toHaveLength(1)

    const { artifacts: listed } = await run("list")
    expect(listed).toHaveLength(1)
    const { files } = await run("version", created.id, "latest")
    expect(files.map(({ path }: { path: string }) => path)).toEqual([
      "document.md",
      "figures/chart.svg",
    ])
  })

  // An agent runs the same command twice: a second artifact would be a duplicate.
  test("run again with --kind, updates the artifact the folder holds", async () => {
    const folder = await folderOf("review", { "document.md": DOCUMENT })
    const args = ["publish", folder, "--kind", "document", "--title", "Q3 review"]
    const first = await run(...args)
    const second = await run(...args)

    expect(second).toMatchObject({ id: first.id, created: false })
    expect((await refusal("publish", folder, "--kind", "sheet")).body.message).toContain(
      "an update keeps its kind"
    )
  })

  // Regression proof: drop the title's check from publishTarget; the copy then replaces the deck
  // it was made from, and only one artifact is left.
  test("refuses a copied folder as a new artifact, until it forgets the first", async () => {
    const deck = (title: string) => `<section class="slide"><h1>${title}</h1></section>`
    const folder = await folderOf("deck", { "index.html": deck("North") })
    const first = await run("publish", folder, "--kind", "slides", "--title", "North")

    const copy = join(root, "copy")
    await cp(folder, copy, { recursive: true })
    await writeFile(join(copy, "index.html"), deck("South"))
    const args = ["publish", copy, "--kind", "slides", "--title", "South"]
    const { body } = await refusal(...args)
    expect(body.message).toContain(`'${first.id}', titled 'North'`)
    expect(body.hint).toContain(ARTIFACT_FOLDER_FILE)

    await rm(join(copy, ARTIFACT_FOLDER_FILE))
    const second = await run(...args)
    expect(second).toMatchObject({ title: "South", created: true })
    expect(second.id).not.toBe(first.id)

    // Without --kind, the title renames.
    const renamed = await run("publish", folder, "--title", "North, Q3")
    expect(renamed).toMatchObject({ id: first.id, title: "North, Q3", created: false })
  })

  test("publishes one file, and updates it by id and revision", async () => {
    const folder = await folderOf("out", { "notes.md": "# Notes\n" })
    const file = join(folder, "notes.md")
    const created = await run("publish", file, "--kind", "document", "--title", "Notes")
    expect(await readdir(folder)).toEqual(["notes.md"])

    expect((await refusal("publish", file, "--id", created.id)).body.message).toContain(
      "--revision"
    )

    const revision = String(created.revision)
    await writeFile(file, "# Notes\n\nMore.\n")
    const updated = await run("publish", file, "--id", created.id, "--revision", revision)
    expect(updated).toMatchObject({ id: created.id, title: "Notes", created: false })
  })

  test("merges a document with what someone else wrote, and the folder gets both", async () => {
    const mine = await folderOf("mine", { "document.md": DOCUMENT })
    const { id } = await run("publish", mine, "--kind", "document", "--title", "Q3 review")
    const theirs = join(root, "theirs")
    await run("pull", id, theirs)

    await writeFile(join(theirs, "document.md"), DOCUMENT.replace("Quiet.", "Storms all week."))
    await run("publish", theirs)

    // Red check: leave `baseFiles` out of the second update; Sixb keeps no files of the first
    // revision, and refuses with artifact_moved.
    await writeFile(join(mine, "document.md"), DOCUMENT.replace("Busy.", "Slower than June."))
    expect(await run("publish", mine)).toMatchObject({ id, merged: true, created: false })

    const merged = await text(mine, "document.md")
    expect(merged).toContain("Storms all week.")
    expect(merged).toContain("Slower than June.")

    // The folder is at the merged revision: publishing it again merges nothing.
    expect(await run("publish", mine)).not.toHaveProperty("merged")
  })

  test("refuses to write over a change to a kind that does not merge", async () => {
    const mine = await folderOf("mine", { "index.html": "<h1>One</h1>" })
    const { id } = await run("publish", mine, "--kind", "page", "--title", "Board")
    const theirs = join(root, "theirs")
    await run("pull", id, theirs)
    await writeFile(join(theirs, "index.html"), "<h1>Theirs</h1>")
    await run("publish", theirs)

    await writeFile(join(mine, "index.html"), "<h1>Mine</h1>")
    const { body } = await refusal("publish", mine)
    expect(body.code).toBe("artifact_moved")
    expect(body.hint).toContain(`sixb artifacts pull ${id}`)

    // Neither side lost anything.
    expect(await text(mine, "index.html")).toBe("<h1>Mine</h1>")
    await run("pull", id, theirs)
    expect(await text(theirs, "index.html")).toBe("<h1>Theirs</h1>")
  })

  // A refusal shows in the chat: a sandbox's own folders say nothing to whoever reads it there.
  // Guard proof: name the resolved path in the refusals of artifact-publish.ts.
  test("names what it refuses from where the command runs", async () => {
    const missing = await refusal("publish", "work/none", "--kind", "document", "--title", "Review")
    expect(missing.body.message).toBe("There is no file or folder at 'work/none'.")
    expect((await refusal("publish", join(root, "none"))).body.message).toContain(
      `'${join(root, "none")}'`
    )
  })

  test("refuses what it cannot publish before it sends a file", async () => {
    const linked = await folderOf("linked", { "document.md": DOCUMENT })
    await symlink("/etc/hosts", join(linked, "hosts.txt"))
    const broken = await folderOf("broken", {
      "document.md": DOCUMENT,
      [ARTIFACT_FOLDER_FILE]: "{",
    })
    const plain = await folderOf("plain", { "document.md": DOCUMENT })
    const empty = await folderOf("empty", { ".hidden": "" })
    const named = ["--kind", "document", "--title", "Review"]

    const requests = await requestsOf(async () => {
      for (const [args, message] of [
        [["publish", plain], "requires --kind and --title"],
        [["publish", plain, "--kind", "document"], "requires --title"],
        [["publish", plain, "--kind", "report", "--title", "Review"], "--kind must be"],
        [["publish", plain, "--revision", "2", ...named], "pass --id"],
        [["publish", join(root, "missing"), ...named], "no file or folder"],
        [["publish", empty, ...named], "holds no files"],
        [["publish", linked, ...named], "is a link"],
        [["publish", broken, ...named], "does not say which artifact"],
      ] as const) {
        expect((await refusal(...args)).body.message, args.join(" ")).toContain(message)
      }
    })
    expect(requests).toEqual([])
  })
})

describe("sixb artifacts pull", () => {
  test("brings a folder up to date, dropping the files the artifact lost", async () => {
    const mine = await folderOf("mine", { "index.html": "<h1>One</h1>", "data/rows.json": "[]" })
    const { id } = await run("publish", mine, "--kind", "page", "--title", "Board")
    const copy = join(root, "copy")
    expect(await run("pull", id, copy)).toMatchObject({
      id,
      kind: "page",
      access: "owner",
      files: ["data/rows.json", "index.html"],
    })
    expect(await text(copy, "data/rows.json")).toBe("[]")

    await rm(join(mine, "data"), { recursive: true })
    await writeFile(join(mine, "index.html"), "<h1>Two</h1>")
    await run("publish", mine)

    await run("pull", id, copy)
    expect(await text(copy, "index.html")).toBe("<h1>Two</h1>")
    expect((await readdir(copy)).sort()).toEqual([ARTIFACT_FOLDER_FILE, "index.html"])
  })

  // Guard proof: put the new files in place before removeFile in installFiles; both pulls fail,
  // one with a file where its folder goes, the other with a folder where its file goes.
  test("follows a file that became a folder, and a folder that became a file", async () => {
    const mine = await folderOf("mine", { "index.html": "<h1>One</h1>", data: "1" })
    const { id } = await run("publish", mine, "--kind", "page", "--title", "Board")
    const copy = join(root, "copy")
    await run("pull", id, copy)

    await rm(join(mine, "data"))
    await folderOf("mine", { "data/rows/all.json": "[]" })
    await run("publish", mine)
    await run("pull", id, copy)
    expect(await text(copy, "data/rows/all.json")).toBe("[]")

    await rm(join(mine, "data"), { recursive: true })
    await writeFile(join(mine, "data"), "2")
    await run("publish", mine)
    await run("pull", id, copy)
    expect(await text(copy, "data")).toBe("2")
  })

  // Guard proof: list the folder without clearStaging in pulledBefore; the pull says the folder
  // holds other files.
  test("starts over in a folder where a pull was killed", async () => {
    const mine = await folderOf("mine", { "index.html": "<h1>One</h1>" })
    const { id } = await run("publish", mine, "--kind", "page", "--title", "Board")
    const killed = `.sixb-${crypto.randomUUID()}.tmp`
    const copy = await folderOf("copy", { [`${killed}/0`]: "<h1>O" })

    await run("pull", id, copy)
    expect((await readdir(copy)).sort()).toEqual([ARTIFACT_FOLDER_FILE, "index.html"])
  })

  // An artifact made in another way may hold a name that starts with a dot, which a folder never
  // publishes. Guard proof: drop isHidden from keptInSixb; the update deletes both. Drop it from
  // installFiles; the pull replaces the folder's own record with the artifact's file.
  test("leaves files whose name starts with a dot in Sixb, and an update keeps them", async () => {
    const paths = ["index.html", ".well-known/app.json", ARTIFACT_FOLDER_FILE]
    const files = await Promise.all(
      paths.map(async (path) => ({
        path,
        file: await instance.host.blobStorage.put({
          body: new TextEncoder().encode(`<!-- ${path} -->`),
          fileName: path,
          mediaType: path === "index.html" ? "text/html" : "application/json",
        }),
      }))
    )
    const made = await instance.api.post("/api/artifacts", { kind: "page", title: "Board", files })
    const { id } = (made as { artifact: { id: string } }).artifact

    const copy = join(root, "copy")
    await run("pull", id, copy)
    expect((await readdir(copy)).sort()).toEqual([ARTIFACT_FOLDER_FILE, "index.html"])
    // Nothing changed here: a second pull is no loss.
    await run("pull", id, copy)

    await writeFile(join(copy, "index.html"), "<h1>Two</h1>")
    await run("publish", copy)
    const version = await run("version", id, "latest")
    expect(version.files.map(({ path }: { path: string }) => path).sort()).toEqual(paths.sort())
  })

  // Guard proof: read the artifact without the catch in publishTarget; the refusal says only that
  // there is none, and every publish of the folder ends there.
  test("says how to publish a folder again once its artifact is deleted", async () => {
    const folder = await folderOf("mine", { "index.html": "<h1>One</h1>" })
    const args = ["--kind", "page", "--title", "Board"]
    const { id } = await run("publish", folder, ...args)
    await instance.api.delete(`/api/artifacts/${id}`)

    const { body } = await refusal("publish", folder, ...args)
    expect(body.hint).toContain(`delete its ${ARTIFACT_FOLDER_FILE}`)
    await rm(join(folder, ARTIFACT_FOLDER_FILE))
    expect((await run("publish", folder, ...args)).created).toBe(true)
  })

  test("keeps changes that are not published, unless told to discard them", async () => {
    const folder = await folderOf("mine", { "index.html": "<h1>One</h1>" })
    const { id } = await run("publish", folder, "--kind", "page", "--title", "Board")
    await writeFile(join(folder, "index.html"), "<h1>Draft</h1>")
    await writeFile(join(folder, "extra.js"), "draft()")

    const { body } = await refusal("pull", id, folder)
    expect(body.code).toBe("unpublished_changes")
    expect(body.message).toContain("extra.js, index.html")
    expect(await text(folder, "index.html")).toBe("<h1>Draft</h1>")

    await run("pull", id, folder, "--discard")
    expect(await text(folder, "index.html")).toBe("<h1>One</h1>")
    expect((await readdir(folder)).sort()).toEqual([ARTIFACT_FOLDER_FILE, "index.html"])
  })

  test("refuses a folder that holds anything else", async () => {
    const mine = await folderOf("mine", { "index.html": "<h1>One</h1>" })
    const { id } = await run("publish", mine, "--kind", "page", "--title", "Board")
    const other = await folderOf("other", { "todo.txt": "mine" })

    expect((await refusal("pull", id, other)).body.message).toContain("holds other files")
    expect((await refusal("pull", "art_other00000", mine)).body.message).toContain(id)
    expect(await readdir(other)).toEqual(["todo.txt"])
  })
})

describe("a video's recordings", () => {
  const scene = (body: string) =>
    `<template><div data-composition-id="demo" data-width="1280" data-height="720">${body}</div></template>`
  const FILM = `<!doctype html><html><head></head><body><div data-composition-id="main" data-width="1280" data-height="720">
    <div data-composition-id="demo" data-composition-src="scenes/demo.html" data-start="0" data-duration="3"></div>
  </div></body></html>`
  const film = {
    "index.html": FILM,
    "scenes/demo.html": scene(
      '<video src="media/take one.mp4" muted></video><img src="logo.svg" alt="">'
    ),
    "logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
    "media/take one.mp4": "the footage",
  }
  const paths = async (id: string) => {
    const { artifact } = await run("get", id)
    const { files } = await run("version", id, String(artifact.latestVersion))
    return files.map((file: { path: string }) => file.path)
  }

  // Guard proof: drop `remote` from installFiles; the pull downloads the footage. Drop
  // keptInSixb from publishArtifact; the update loses it, and its scene plays nothing.
  test("stay in Sixb when it is pulled, and in the video while a scene plays them", async () => {
    const { id } = await run(
      "publish",
      await folderOf("film", film),
      "--kind",
      "video",
      "--title",
      "Launch"
    )
    const copy = join(root, "copy")
    const pulled = await run("pull", id, copy)
    expect(pulled.files).toEqual(["index.html", "logo.svg", "scenes/demo.html"])
    expect(pulled.recordings).toEqual(["media/take one.mp4"])
    expect(await readdir(copy)).not.toContain("media")
    // Nothing changed: a second pull is no loss.
    await run("pull", id, copy)

    await writeFile(join(copy, "logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg' id='new'/>")
    await run("publish", copy)
    expect(await paths(id)).toContain("media/take one.mp4")
    expect(await readdir(copy)).not.toContain("media")

    await writeFile(join(copy, "scenes/demo.html"), scene('<img src="logo.svg" alt="">'))
    await run("publish", copy)
    expect(await paths(id)).not.toContain("media/take one.mp4")
  })

  // Guard proof: look for the path as written alone in keptInSixb; the second scene, which
  // escapes it, loses its footage.
  test("are kept however a scene writes their path, and give way to one put in the folder", async () => {
    const { id } = await run(
      "publish",
      await folderOf("film", film),
      "--kind",
      "video",
      "--title",
      "Launch"
    )
    const copy = join(root, "copy")
    await run("pull", id, copy)
    await writeFile(
      join(copy, "scenes/demo.html"),
      scene('<video src="media/take%20one.mp4" muted></video><img src="logo.svg" alt="">')
    )
    await run("publish", copy)
    expect(await paths(id)).toContain("media/take one.mp4")

    await folderOf("copy", { "media/take one.mp4": "a better take" })
    await run("publish", copy)
    const { files } = await run("version", id, "1")
    const take = files.find((file: { path: string }) => file.path === "media/take one.mp4")
    expect(take.file.sizeBytes).toBe("a better take".length)
    expect(await text(copy, "media/take one.mp4")).toBe("a better take")
  })

  // Guard proof: look for the recording's whole path in keptInSixb; the update loses it.
  test("are kept when a scene names them from its own folder", async () => {
    const beside = {
      "index.html": FILM,
      "scenes/demo.html": scene('<video src="clip.mp4" muted></video>'),
      "scenes/clip.mp4": "the footage",
    }
    const folder = await folderOf("film", beside)
    const { id } = await run("publish", folder, "--kind", "video", "--title", "Launch")
    const copy = join(root, "copy")
    expect((await run("pull", id, copy)).recordings).toEqual(["scenes/clip.mp4"])

    await writeFile(
      join(copy, "index.html"),
      FILM.replace('data-duration="3"', 'data-duration="4"')
    )
    await run("publish", copy)
    expect(await paths(id)).toContain("scenes/clip.mp4")
  })
})

describe("the conversation's attachments", () => {
  const kept = process.env.SIXB_ATTACHMENTS
  afterEach(() => {
    if (kept === undefined) delete process.env.SIXB_ATTACHMENTS
    else process.env.SIXB_ATTACHMENTS = kept
  })

  // Guard proof: send the attachment's bytes again (drop `attachments`); a recording of gigabytes
  // passes through the sandbox, which may not hold it.
  test("join an artifact by their key, without passing through this computer", async () => {
    const fileRef = await instance.host.blobStorage.put({
      body: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
      fileName: "photo.svg",
      mediaType: "image/svg+xml",
    })
    const manifest = join(root, "attachments.json")
    await writeFile(manifest, JSON.stringify({ attachments: [{ key: "msg_1:0", fileRef }] }))
    const folder = await folderOf("report", {
      "document.md": "# Report\n\n![Photo](img/photo.svg)\n",
    })
    const publish = (attach: string) =>
      run("publish", folder, "--kind", "document", "--title", "Report", "--attach", attach)

    const outside = await publish("img/photo.svg=msg_1:0").catch((error: Error) => error.message)
    expect(outside).toBe("--attach is for an Agent's run, whose conversation has attachments.")

    process.env.SIXB_ATTACHMENTS = manifest
    for (const [attach, refusal] of [
      ["img/photo.svg", "--attach takes <path>=<key>, not 'img/photo.svg'."],
      ["img/photo.svg=msg_9:0", "'msg_9:0' is not an attachment of this conversation."],
      [
        "document.md=msg_1:0",
        "'document.md' is in the folder already: attach 'msg_1:0' at another path.",
      ],
    ] as const) {
      expect(await publish(attach).catch((error: Error) => error.message)).toBe(refusal)
    }

    await publish("img/photo.svg=msg_1:0")
    // The folder holds what the artifact does.
    expect(await text(folder, "img/photo.svg")).toStartWith("<svg")
  })
})

test("lists an artifact's parts by the addresses the app reads", async () => {
  const folder = await folderOf("review", {
    "document.md": "# Review\n\n## North (Q3)\n\nQuiet.\n\n#### Too deep\n",
  })
  const { id, address } = await run("publish", folder, "--kind", "document", "--title", "Review")
  expect(address).toBe(formatArtifactAddress({ artifactId: id }))

  const { parts } = await run("parts", id)
  expect(parts.map(({ name }: { name: string }) => name)).toEqual(["Review", "North (Q3)"])
  expect(parseArtifactAddress(parts[1].address)).toEqual({ artifactId: id, part: "north-q3" })
  const pinned = await run("parts", id, "--version", "1")
  expect(parseArtifactAddress(pinned.parts[0].address)).toEqual({
    artifactId: id,
    version: 1,
    part: "review",
  })

  // Guard proof: write a part into its address as it is; a sheet's name with a space or a bracket
  // ends the link it is in.
  for (const part of ["Q3 numbers!A1:D12", "a(b)[c]<d>#e", "chart=über"]) {
    expect(`artifact:${id}#${escapePart(part)}`).toBe(
      formatArtifactAddress({ artifactId: id, part })
    )
  }
})

test("tells whoever pulls it that it was last written elsewhere", async () => {
  // Guard proof: drop `edited` from pullArtifact; an Agent takes up its own old copy of what a
  // person rewrote since.
  const thread = process.env.SIXB_THREAD_ID
  try {
    const folder = await folderOf("review", { "document.md": DOCUMENT })
    const { id } = await run("publish", folder, "--kind", "document", "--title", "Review")
    delete process.env.SIXB_THREAD_ID
    expect((await run("pull", id, join(root, "one"))).edited).toBeUndefined()
    process.env.SIXB_THREAD_ID = "thread-1"
    expect((await run("pull", id, join(root, "two"))).edited).toBe(true)
  } finally {
    if (thread === undefined) delete process.env.SIXB_THREAD_ID
    else process.env.SIXB_THREAD_ID = thread
  }
})
