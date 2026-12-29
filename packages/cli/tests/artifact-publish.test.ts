import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { ARTIFACT_KINDS as API_KINDS } from "@sixb/core/artifacts"
import { ARTIFACT_LIMITS } from "@sixb/core/internal/artifacts/publish"
import { createAccessTokenCredential } from "@sixb/core/internal/auth"
import { SixbServer } from "@sixb/server"
import { ARTIFACT_FOLDER_FILE, MAX_ARTIFACT_FILES } from "../src/artifact-folder"
import { ARTIFACT_KINDS } from "../src/commands/artifact-publish"
import { artifacts } from "../src/commands/artifacts"
import { CliError } from "../src/output"
import { createInstanceApiClient } from "../src/run"

// The commands against the real API, over HTTP: what they send is what it takes, and a folder
// follows the artifact it holds.

const PROJECT_ID = "cli-artifact-tests"

let root: string
let server: SixbServer
let host: SixbHost
let api: ReturnType<typeof createInstanceApiClient>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sixb-cli-artifacts-"))
  const storage = new InMemoryStorage()
  host = new SixbHost({
    id: PROJECT_ID,
    ontology: [],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    auth: { id: "test", kind: "dev" as const },
  })
  server = new SixbServer({
    host,
    quiet: true,
    port: 0,
    browser: { publicOrigin: "http://api.localhost", allowedOrigins: ["http://app.localhost"] },
  })
  await server.start()

  await storage.auth.users.create({
    id: "usr_ava",
    projectId: PROJECT_ID,
    email: "ava@example.com",
  })
  const credential = createAccessTokenCredential("personal")
  await storage.auth.accessTokens.create({
    id: credential.tokenId,
    projectId: PROJECT_ID,
    name: "CLI",
    kind: "personal",
    subject: { type: "user", id: "usr_ava" },
    tokenHash: credential.tokenHash,
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
    expiresAt: new Date("2099-12-01T10:00:00.000Z"),
  })
  api = createInstanceApiClient({
    baseUrl: `http://127.0.0.1:${server.getPort()}`,
    token: credential.tokenValue,
  })
})

afterEach(async () => {
  await server.stop()
  await rm(root, { recursive: true, force: true })
})

async function run(...args: string[]) {
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true)
  try {
    await artifacts(api, args)
    return JSON.parse(stdout.mock.calls.map(([chunk]) => String(chunk)).join(""))
  } finally {
    stdout.mockRestore()
  }
}

async function refusal(...args: string[]): Promise<CliError> {
  const error = await run(...args).catch((caught: unknown) => caught)
  if (!(error instanceof CliError)) throw new Error(`Not refused: ${JSON.stringify(error)}`)
  return error
}

/** A folder under the test's root with these files. */
async function folderOf(name: string, files: Readonly<Record<string, string>>): Promise<string> {
  const folder = join(root, name)
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true })
    await writeFile(join(folder, path), text)
  }
  return folder
}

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

test("restates the API's kinds and file limit", () => {
  expect<readonly string[]>(ARTIFACT_KINDS).toEqual(API_KINDS)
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
    expect(await readdir(join(copy, "data"))).toEqual([])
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
