import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { cliAssets } from "@sixb/cli/assets"
import {
  AgentToolPublicError,
  AuthorizationError,
  artifactRef,
  type BlobStorage,
  defineMarking,
  defineObjectType,
  type FileRef,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  type JsonValue,
  link,
  type Principal,
  prop,
  ref,
  SixbHost,
} from "@sixb/core"
import { documentFiles } from "@sixb/core/artifacts/live"
import { bindDurableAgentExecution } from "@sixb/core/internal/agent-execution"
import { AgentExecutionLostError, agentRunArtifacts } from "@sixb/core/internal/agents"
import {
  loadArtifactDocument,
  storeLiveFiles,
  writeLiveArtifact,
} from "@sixb/core/internal/artifacts/live"
import { videoFilesPlayed } from "@sixb/core/internal/artifacts/publish"
import { emptyGrantIndex, type GrantIndex } from "@sixb/core/internal/authorization"
import { inferFileMediaType } from "@sixb/core/internal/blob-storage"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import type { AgentMessageRecord } from "@sixb/core/storage"
import { createTestAgentExecution, createTestSixb } from "@sixb/core/testing"
import * as Y from "yjs"
import {
  type InstalledArtifacts,
  installTurnArtifacts,
  materializeThreadArtifacts,
} from "../src/artifacts/materialize"
import { createPublishArtifactTools } from "../src/artifacts/publish-tool"
import { prepareAgentAttachments } from "../src/attachments"
import { SANDBOX_CONTEXT_DIRECTORY } from "../src/run-sandbox"
import { BUILT_IN_SKILLS } from "../src/skills/built-in"
import { AgentFileBudget } from "../src/tools/tool-files"
import { LocalBashSandbox } from "./helpers"

const projectId = "publish-tests"
const owner: Principal = { type: "user", id: "usr_owner" }
const run = { id: "run_1", threadId: "thr_1", executionToken: "exec_1" }
const context = { signal: new AbortController().signal, callId: "call", toolCallId: "call" }

const financial = defineMarking("financial")

const Customer = defineObjectType({
  id: "Customer",
  name: "Customer",
  properties: [prop("id", "string", { primary: true, required: true }), prop("name", "string")],
})

/** The invoices the skill's live sheet example reads. */
const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("number", "string"),
    prop("status", "string", { query: { searchable: true, filterable: true } }),
    prop("dueDate", "date", { query: { searchable: true, sortable: true } }),
    prop("amount", "double", { markings: [financial] }),
    prop("paid", "double"),
  ],
  links: [link("customer", Customer, { cardinality: "one" })],
})

/** A brief holds the document it was written from. */
const Brief = defineObjectType({
  id: "Brief",
  name: "Brief",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("doc", ref.artifact(), { nullable: true }),
  ],
})

/** What reading the invoices takes. */
const invoiceReader = { "view:object": new Set(["Invoice", "Customer"]) }

let root: string
let storage: InMemoryStorage
let blobStorage: InMemoryBlobStorage
let host: SixbHost

/**
 * What a turn asked for by this user reads of artifacts, by the project's one rule: signed in
 * with a session, as a person asking in the app is.
 */
function readerFor(
  user: Principal,
  grants: Partial<GrantIndex> = {},
  clearances?: ReadonlySet<string>
) {
  return bindRequestExecution(host, {
    request: new Request("http://localhost/test"),
    authorization: {
      type: "principal",
      credential: { type: "session", id: `session-${user.id}` },
      context: {
        principal: user,
        sessionId: `session-${user.id}`,
        groupIds: [],
        roleIds: [],
        grants: { ...emptyGrantIndex(), "run:agent": true, ...grants },
        ...(clearances ? { clearances } : {}),
      },
    },
  }).artifacts
}

/**
 * A turn's artifacts as its session reaches them: through the run's own SDK, bound to its
 * execution as the user who asked for it, with their rights now.
 */
function runArtifactsFor(
  options: {
    readonly user?: Principal
    readonly grants?: Partial<GrantIndex>
    readonly clearances?: ReadonlySet<string>
    readonly run?: typeof run
    readonly executionToken?: string
    readonly reader?: (reader: ReturnType<typeof readerFor>) => void
  } = {}
) {
  const user = options.user ?? owner
  if (user.type !== "user") throw new Error("A turn is asked for by a user.")
  const publishing = options.run ?? run
  const credential = { type: "session" as const, id: `session-${user.id}` }
  const sdk = bindDurableAgentExecution(host, {
    execution: {
      id: `exec_${publishing.id}`,
      projectId,
      requesterGroupIds: [],
      requestedBy: user,
      executor: { type: "agent", runId: publishing.id },
      source: { type: "execution", executionId: `request_${publishing.id}` },
      correlationId: `correlation_${publishing.id}`,
      authorizationRef: { type: "principal", principal: user, credential },
      createdAt: new Date(),
    },
    runId: publishing.id,
    authorization: {
      type: "principal",
      context: {
        principal: user,
        sessionId: credential.id,
        groupIds: [],
        roleIds: [],
        grants: { ...emptyGrantIndex(), "run:agent": true, ...options.grants },
        ...(options.clearances ? { clearances: options.clearances } : {}),
      },
    },
  })
  options.reader?.(sdk.artifacts)
  return agentRunArtifacts(
    { projectId, storage, domainEvents: host.events, broker: host.broker },
    { id: publishing.id, projectId, kind: "conversation", threadId: publishing.threadId },
    options.executionToken ?? publishing.executionToken,
    async () => sdk
  )
}

/** A thread with a turn running in it, as `run` is in thr_1. */
async function startRun(threadId: string, threadOwner: Principal) {
  await storage.agents.threads.create({ id: threadId, projectId, ownerPrincipal: threadOwner })
  const started = { id: `run_${threadId}`, threadId, executionToken: `exec_${threadId}` }
  const executionId = await createTestAgentExecution(storage, { projectId, runId: started.id })
  await storage.agents.runs.create({
    id: started.id,
    projectId,
    threadId,
    triggerMessageId: `msg_${threadId}`,
    executionId,
    spec: { model: { provider: "test", modelId: "model" } },
  })
  await storage.agents.runs.start({
    projectId,
    id: started.id,
    execution: { token: started.executionToken, queueLeaseExpiresAt: new Date("2099-01-01") },
  })
  return started
}

beforeEach(async () => {
  // realpath: on macOS the temporary directory sits behind the /var → /private/var symlink.
  root = realpathSync(mkdtempSync(join(tmpdir(), "sixb-publish-")))
  storage = new InMemoryStorage()
  blobStorage = new InMemoryBlobStorage()
  host = new SixbHost({
    id: projectId,
    ontology: [Customer, Invoice, Brief],
    markings: [financial],
    storage,
    blobStorage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    queues: new InMemoryQueues(),
  })
  await storage.agents.threads.create({ id: run.threadId, projectId, ownerPrincipal: owner })
  const executionId = await createTestAgentExecution(storage, { projectId, runId: run.id })
  await storage.agents.runs.create({
    id: run.id,
    projectId,
    threadId: run.threadId,
    triggerMessageId: "msg_1",
    executionId,
    spec: { model: { provider: "test", modelId: "model" } },
  })
  await storage.agents.runs.start({
    projectId,
    id: run.id,
    execution: { token: run.executionToken, queueLeaseExpiresAt: new Date("2099-01-01") },
  })
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function write(path: string, contents: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), contents)
}

type ToolOptions = {
  /** What the sandbox's layout check reports; it has no browser when omitted. */
  readonly check?: Check
  readonly budget?: AgentFileBudget
  readonly executionToken?: string
  /** The run's install; each call is a run of its own without one. */
  readonly installed?: Promise<InstalledArtifacts>
  /** Who asked for the turn; the thread's owner when omitted. */
  readonly author?: Principal
  /** The turn that publishes; `run`, in thr_1, when omitted. */
  readonly run?: typeof run
  /** What the requester may do besides running the Agent. */
  readonly grants?: Partial<GrantIndex>
  /** The markings the requester is cleared for. */
  readonly clearances?: ReadonlySet<string>
  /** Changes the requester's view of artifacts, as their rights changing mid-turn would. */
  readonly reader?: (reader: ReturnType<typeof readerFor>) => void
  /** The blob storage the tools store and read the Agent's files in; the project's when omitted. */
  readonly blobStorage?: BlobStorage
  /** The run's environment in its sandbox, as `sixb` reads it. */
  readonly env?: Readonly<Record<string, string>>
  /** The run's attachments, as `$SIXB_ATTACHMENTS` lists them; none when omitted. */
  readonly attachments?: Awaited<ReturnType<typeof prepareAgentAttachments>>["entries"]
}

/** What a run installs in its sandbox before it publishes. */
function install(
  options: {
    readonly maxBytes?: number
    readonly requester?: Principal
    readonly grants?: Partial<GrantIndex>
    /** Where the install reads stored files; the project's when omitted. */
    readonly blobStorage?: BlobStorage
  } = {}
): Promise<InstalledArtifacts> {
  const { requester, grants, ...rest } = options
  return materializeThreadArtifacts({
    threadId: run.threadId,
    artifacts: runArtifactsFor({ user: requester ?? owner, ...(grants ? { grants } : {}) }),
    blobStorage,
    directory: ".sixb/agent/artifacts",
    manifestPath: ".sixb/agent/context/artifacts.json",
    ...rest,
  })
}

/**
 * The run's sandbox: a real bash in the directory, without the agent image's browser or
 * HyperFrames, so a layout or a video check skips at once on any host. layout-check.test.ts runs
 * the layout check itself.
 */
function sandbox(check: Check = skippedCheck): LocalBashSandbox {
  const local = new LocalBashSandbox(root)
  const run = local.runCommand.bind(local)
  local.runCommand = async (command, args, options) =>
    options?.env?.SIXB_CHECK_OUT === undefined
      ? run(command, args, options)
      : {
          exitCode: 0,
          stdout: `${JSON.stringify(check(options.env.SIXB_CHECK_OUT ?? ""))}\n`,
          stderr: "",
          durationMs: 0,
        }
  return local
}

/** What the check's script reports, given its output directory. */
type Check = (output: string) => Record<string, unknown>
const skippedCheck: Check = () => ({ skipped: "no_browser" })

/** A canvas's check as the browser runs it: each board screenshot in light mode, and the canvas. */
const canvasCheck: Check = (output) => {
  const boards = JSON.parse(readFileSync(join(output, "boards.json"), "utf8")) as {
    readonly id: string
  }[]
  const shot = (name: string, contents: string) => {
    mkdirSync(join(output, "boards"), { recursive: true })
    writeFileSync(join(output, "boards", name), contents)
    return join(output, "boards", name)
  }
  writeFileSync(join(output, "overview.png"), "the canvas")
  return {
    layout: "canvas",
    problems: [],
    errors: [],
    screenshots: boards.map((board) => shot(`${board.id}.png`, `${board.id} light`)),
    overview: join(output, "overview.png"),
  }
}

function tools(options: ToolOptions = {}) {
  const [create, open] = createPublishArtifactTools({
    artifacts: runArtifactsFor({ ...options, user: options.author ?? owner }),
    threadId: (options.run ?? run).threadId,
    owner,
    blobStorage: options.blobStorage ?? blobStorage,
    budget: options.budget ?? new AgentFileBudget(),
    resolveSandbox: async () => ({
      sandbox: sandbox(options.check),
      contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
      ...(options.env ? { env: options.env } : {}),
    }),
    installed: options.installed ?? install({ requester: options.author ?? owner }),
    ...(options.attachments ? { attachments: options.attachments } : {}),
  })
  // One tool: `version` is it, called with an id.
  return { create, version: create, open }
}

/** `open_artifact`: installs one the conversation does not list. */
async function openArtifact(id: string, options?: ToolOptions): Promise<JsonValue> {
  const { open } = tools(options)
  return open.execute(open.parseInput({ id }), context)
}

/** `publish_artifact`: a new artifact. */
async function publish(input: Record<string, unknown>, options?: ToolOptions): Promise<JsonValue> {
  const { create } = tools(options)
  return create.execute(create.parseInput(input), context)
}

/** `publish_artifact` with an id: one's latest version. */
async function publishVersion(
  input: Record<string, unknown>,
  options?: ToolOptions
): Promise<JsonValue> {
  const { version } = tools(options)
  return version.execute(version.parseInput(input), context)
}

/** A Markdown file, stored. */
function documentFile(markdown: string) {
  const body = new TextEncoder().encode(markdown)
  return blobStorage.put({
    body,
    expectedSizeBytes: body.byteLength,
    fileName: "document.md",
    mediaType: "text/markdown",
  })
}

/** The run's `sixb`, installed in the sandbox as a run installs it, reaching `apiBaseUrl`. */
async function installSandboxCli(apiBaseUrl: string): Promise<Record<string, string>> {
  const bin = join(root, SANDBOX_CONTEXT_DIRECTORY, "bin")
  const lib = join(root, SANDBOX_CONTEXT_DIRECTORY, "lib")
  for (const directory of [bin, lib]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(bin, "sixb"), cliAssets.launcher, { mode: 0o755 })
  writeFileSync(join(lib, "sixb.mjs"), cliAssets.artifact)
  return { SIXB_BIN_DIR: bin, SIXB_API_URL: apiBaseUrl }
}

/**
 * The API as far as the sandbox's `sixb` reaches it: the simple upload, into the project's blobs,
 * typed as the API types one sent without a type, and a file of an artifact's version, read from
 * them.
 */
function startSandboxApi() {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url)
      requests.push(`${request.method} ${url.pathname}`)

      const content = /^\/api\/artifacts\/([^/]+)\/versions\/(\d+)\/content$/.exec(url.pathname)
      if (request.method === "GET" && content) {
        const version = await storage.artifacts.getVersion({
          projectId,
          artifactId: decodeURIComponent(content[1] ?? ""),
          version: Number(content[2]),
        })
        const file = version?.files.find((each) => each.path === url.searchParams.get("path"))
        return file
          ? new Response(await blobStorage.open(file.file.blobId))
          : Response.json({ error: "File not found" }, { status: 404 })
      }

      const file =
        request.method === "POST" && url.pathname === "/api/files"
          ? (await request.formData()).get("file")
          : null
      if (!(file instanceof File)) {
        return Response.json({ error: "Unexpected request" }, { status: 404 })
      }
      const leading = new Uint8Array(await file.slice(0, 64).arrayBuffer())
      const mediaType = file.type || inferFileMediaType(file.name, leading)
      return Response.json(await blobStorage.put({ body: file, fileName: file.name, mediaType }))
    },
  })
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    close: () => server.stop(true),
  }
}

/** The project's blobs, refusing to open those named: a test proves they are never read. */
function refusingToOpen(blobIds: readonly string[]): BlobStorage {
  return {
    put: (input) => blobStorage.put(input),
    stat: (blobId) => blobStorage.stat(blobId),
    open: async (blobId) => {
      if (blobIds.includes(blobId)) throw new Error(`'${blobId}' was read whole.`)
      return blobStorage.open(blobId)
    },
  }
}

function read(path: string): string {
  return readFileSync(join(root, path), "utf8")
}

async function refusal(
  input: Record<string, unknown>,
  which: "create" | "version" = "create"
): Promise<string> {
  const { create, version } = tools()
  try {
    if (which === "create") await create.execute(create.parseInput(input), context)
    else await version.execute(version.parseInput(input), context)
  } catch (error) {
    expect(error).toBeInstanceOf(AgentToolPublicError)
    return create.errorText(error)
  }
  throw new Error("Expected the publish to be refused.")
}

/** A document version published outside this run: a person's save in the app has no origin. */
async function publishElsewhere(
  artifactId: string,
  markdown: string,
  origin?: { readonly threadId: string; readonly runId: string },
  kind: "document" | "page" = "document"
): Promise<void> {
  const latest = await storage.artifacts.get({ projectId, id: artifactId })
  if (!latest) throw new Error(`Artifact '${artifactId}' was not stored.`)

  const body = new TextEncoder().encode(markdown)
  const file = await blobStorage.put({ body, expectedSizeBytes: body.byteLength })

  await storage.artifacts.publish({
    projectId,
    artifactId,
    kind,
    version: {
      title: "Plan",
      entry: kind === "page" ? "index.html" : "document.md",
      files: [{ path: kind === "page" ? "index.html" : "document.md", file }],
      outline: kind === "page" ? { kind: "page" } : { kind: "document", headings: [] },
      references: [],
      author: owner,
      ...(origin ? { origin } : {}),
      updatedAt: new Date(),
    },
    baseRevision: latest.revision,
  })
}

describe("publish_artifact", () => {
  test("publishes a directory as the thread's owner, from this run", async () => {
    write(
      "work/review/document.md",
      "# Q3 review\n\nRevenue grew.\n\n![Chart](figures/chart.svg)\n"
    )
    write("work/review/figures/chart.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>")
    write("work/review/.notes", "a working note")

    const output = await publish({ path: "work/review", kind: "document", title: "Q3 review" })

    expect(output).toMatchObject({
      version: 1,
      revision: 1,
      open: true,
      kind: "document",
      title: "Q3 review",
      warnings: [],
    })
    const id = (output as { artifactId: string }).artifactId
    const artifact = await storage.artifacts.get({ projectId, id })
    expect(artifact?.owner).toEqual(owner)
    const version = await storage.artifacts.getVersion({ projectId, artifactId: id, version: 1 })
    expect(version?.files.map((file) => file.path)).toEqual(["document.md", "figures/chart.svg"])
    expect(version?.origin).toEqual({ threadId: run.threadId, runId: run.id })
    expect(version?.author).toEqual(owner)
    expect(tools().create.toModelOutput?.(output, context)).toEqual({
      type: "text",
      value: `Published "Q3 review" as artifact ${id}, version 1 at revision 1.\nThe version is open: each update replaces it until the user creates a version. To change it, call publish_artifact with this id.`,
    })
  })

  test("points the Agent at a page's screenshots at both widths, and its warnings", () => {
    // Reproduce by wording every check as a deck's: the Agent looks for slide-NN.png.
    const output = {
      artifactId: "art_fl33tpl4n0",
      version: 2,
      revision: 5,
      open: true,
      kind: "page",
      title: "Fleet planner",
      warnings: [
        {
          code: "layout_wide",
          part: "phone",
          message: "On a phone (390px): table “Region” runs past the screen's right edge.",
        },
      ],
      layoutCheck: {
        screenshots: [
          ".sixb/agent/checks/art_fl33tpl4n0-r5/desktop.png",
          ".sixb/agent/checks/art_fl33tpl4n0-r5/phone.png",
        ],
      },
    }
    expect(tools().version.toModelOutput?.(output, context)).toEqual({
      type: "text",
      value: [
        'Updated "Fleet planner": artifact art_fl33tpl4n0, version 2 at revision 5.',
        "The version is open: each update replaces it until the user creates a version. To change it, call publish_artifact with this id.",
        "Warning (phone): On a phone (390px): table “Region” runs past the screen's right edge.",
        "Layout check: the page as the reader sees it, in light mode or the mode its theme.json pins, is .sixb/agent/checks/art_fl33tpl4n0-r5/desktop.png at 1280px and .sixb/agent/checks/art_fl33tpl4n0-r5/phone.png at 390px, each its top 4000px. Open them with read, fix what the warnings name, and update the artifact.",
      ].join("\n"),
    })
  })

  test("points the Agent at a designed document's pages, or its one sheet without paper", () => {
    // Reproduce by wording a document's check as a deck's: the Agent looks for slide-NN.png.
    const output = (screenshots: string[], pages?: number) => ({
      artifactId: "art_pr0p0sa1x0",
      version: 1,
      revision: 3,
      open: true,
      kind: "document",
      title: "Proposal",
      warnings: [],
      layoutCheck: { screenshots, ...(pages ? { pages } : {}) },
    })
    const check = (screenshots: string[], pages?: number) => {
      const value = tools().version.toModelOutput?.(output(screenshots, pages), context)
      return (value as { value: string }).value.split("\n").at(-1)
    }
    expect(
      check(
        [
          ".sixb/agent/checks/art_pr0p0sa1x0-r3/phone.png",
          ".sixb/agent/checks/art_pr0p0sa1x0-r3/page-01.png",
          ".sixb/agent/checks/art_pr0p0sa1x0-r3/page-02.png",
        ],
        2
      )
    ).toBe(
      "Layout check: each page as it prints is .sixb/agent/checks/art_pr0p0sa1x0-r3/page-NN.png (2 pages). .sixb/agent/checks/art_pr0p0sa1x0-r3/phone.png is its top 4000px on a phone (390px), where it shows as one sheet: check that nothing runs off the side. Open them with read, check where each page breaks and that nothing is cut off, fix what the warnings name, and update the artifact."
    )
    const unpaged = check([
      ".sixb/agent/checks/art_pr0p0sa1x0-r3/document.png",
      ".sixb/agent/checks/art_pr0p0sa1x0-r3/phone.png",
    ])
    expect(unpaged).toContain(
      "the document as one sheet is .sixb/agent/checks/art_pr0p0sa1x0-r3/document.png. It has no paper"
    )
    expect(unpaged).toContain("art_pr0p0sa1x0-r3/phone.png is its top 4000px on a phone")
  })

  test("points the Agent at a canvas's board screenshots", () => {
    // Reproduce by wording a canvas's check as a deck's: the Agent looks for slide-NN.png.
    const output = {
      artifactId: "art_0nb0ard1ng",
      version: 1,
      kind: "canvas",
      title: "Field app onboarding",
      warnings: [],
      layoutCheck: {
        screenshots: [
          ".sixb/agent/checks/art_0nb0ard1ng-r1/boards/welcome.png",
          ".sixb/agent/checks/art_0nb0ard1ng-r1/boards/region.png",
        ],
      },
    }
    expect(tools().create.toModelOutput?.(output, context)).toMatchObject({
      value: expect.stringContaining(
        "Layout check: each board as the reader sees it, at its own size, in light mode or the mode its theme.json pins, is .sixb/agent/checks/art_0nb0ard1ng-r1/boards/<id>.png (2 boards)."
      ),
    })
  })

  test("tells the Agent of a board smaller than its page, with the size to give it", () => {
    // Reproduce by leaving the check's warnings out of the summary: the Agent reads only the
    // screenshots, each the page's top left, and never learns why.
    const output = {
      artifactId: "art_0nb0ard1ng",
      version: 1,
      kind: "canvas",
      title: "Pitch",
      warnings: [
        {
          code: "layout_board_too_small",
          part: "cover",
          message: "Board 'cover' is 520×292 but its page draws 1280×720.",
        },
      ],
      layoutCheck: { screenshots: [".sixb/agent/checks/art_0nb0ard1ng-v1/boards/cover.png"] },
    }
    expect(tools().create.toModelOutput?.(output, context)).toMatchObject({
      value: expect.stringContaining(
        "Warning (cover): Board 'cover' is 520×292 but its page draws 1280×720."
      ),
    })
  })

  test("checks a canvas's boards and draws it as it opens, leaving its pictures to the render worker", async () => {
    // Reproduce by storing the check's screenshots as previews: the agent's light screenshot of
    // each board is kept as what every reader sees, in every mode.
    const board = (id: string, x: number) => ({
      id,
      type: "board",
      file: `${id}.html`,
      x,
      y: 0,
      w: 390,
      h: 844,
    })
    write(
      "work/flow/canvas.json",
      JSON.stringify({ items: [board("welcome", 0), board("region", 480)] })
    )
    write("work/flow/welcome.html", "<main><h1>Welcome</h1></main>")
    write("work/flow/region.html", "<main><h1>Regions</h1></main>")

    const first = (await publish(
      { path: "work/flow", kind: "canvas", title: "Onboarding" },
      { check: canvasCheck }
    )) as { artifactId: string; layoutCheck: { overview: string } }
    expect(first.layoutCheck.overview).toBe(
      `.sixb/agent/checks/${first.artifactId}-r1/overview.png`
    )
    expect(tools().create.toModelOutput?.(first as unknown as JsonValue, context)).toMatchObject({
      value: expect.stringContaining(
        `Open .sixb/agent/checks/${first.artifactId}-r1/overview.png to see the canvas as it opens`
      ),
    })

    const stored = await storage.artifacts.getVersion({
      projectId,
      artifactId: first.artifactId,
      version: 1,
    })
    const outline = stored?.outline
    const keys =
      outline?.kind === "canvas"
        ? outline.items.flatMap((item) => (item.type === "board" ? [item.renderKey ?? ""] : []))
        : []
    expect(await storage.artifacts.listBoardPreviews({ projectId, renderKeys: keys })).toEqual([])
    expect(
      JSON.parse(read(`.sixb/agent/checks/${first.artifactId}-r1/boards.json`)).map(
        ({ id }: { id: string }) => id
      )
    ).toEqual(["welcome", "region"])
  })

  test("publishes one Markdown or HTML file as a document and any other file under its name", async () => {
    // Reproduce the HTML case by storing every one-file document as document.md: a designed
    // document's HTML is refused as Markdown with no title, or renders as its source.
    write("drafts/brief.md", "# Brief\n\nShort.\n")
    write("drafts/letter.html", "<h1>Letter</h1><p>Dear Dana,</p>")
    write("exports/regions.csv", "region,visits\nNorth,1284\n")

    const document = await publish({ path: "drafts/brief.md", kind: "document", title: "Brief" })
    const designed = await publish({
      path: "drafts/letter.html",
      kind: "document",
      title: "Letter",
    })
    const file = await publish({ path: "exports/regions.csv", kind: "file", title: "Regions" })

    for (const [output, path] of [
      [document, "document.md"],
      [designed, "document.html"],
      [file, "regions.csv"],
    ] as const) {
      const artifactId = (output as { artifactId: string }).artifactId
      const version = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
      expect(version?.files.map((entry) => entry.path)).toEqual([path])
    }
  })

  test("updates an artifact the owner has, in its kind, in its open version", async () => {
    write("work/review/document.md", "# Q3 review\n\nDraft.\n")
    write("exports/regions.csv", "region,visits\nNorth,1284\n")
    const review = (await publish({
      path: "work/review",
      kind: "document",
      title: "Q3 review",
    })) as {
      artifactId: string
    }
    const regions = (await publish({
      path: "exports/regions.csv",
      kind: "file",
      title: "Regions",
    })) as {
      artifactId: string
    }
    write("work/review/document.md", "# Q3 review\n\nFinal.\n")
    write("exports/regions.csv", "region,visits\nNorth,1300\n")

    expect(
      await publishVersion({ id: review.artifactId, path: "work/review", title: "Final" })
    ).toMatchObject({
      artifactId: review.artifactId,
      version: 1,
      revision: 2,
      open: true,
      kind: "document",
      title: "Final",
    })
    // A file keeps its kind, so a single file publishes under its own name, not as a document.
    await publishVersion({ id: regions.artifactId, path: "exports/regions.csv", title: "Regions" })
    const regionsUpdated = await storage.artifacts.getVersion({
      projectId,
      artifactId: regions.artifactId,
      version: 1,
    })
    expect(regionsUpdated?.files.map((file) => file.path)).toEqual(["regions.csv"])
    expect(regionsUpdated?.revision).toBe(2)

    // Once the user creates the version, the next update opens the next one.
    await storage.artifacts.freeze({
      projectId,
      artifactId: review.artifactId,
      frozenAt: new Date(),
      frozenBy: owner,
    })
    write("work/review/document.md", "# Q3 review\n\nAfter the review.\n")
    const opened = await publishVersion(
      { id: review.artifactId, path: "work/review", title: "Final" },
      { installed: install() }
    )
    expect(opened).toMatchObject({ version: 2, revision: 4, open: true })
    expect(tools().version.toModelOutput?.(opened, context)).toMatchObject({
      value: expect.stringContaining(
        `Updated "Final": artifact ${review.artifactId}, version 2 at revision 4.\nThe version is open:`
      ),
    })
  })

  test("refuses ids that are not an artifact of the owner's, and says how to create one", async () => {
    write("work/review/document.md", "# Q3 review\n\nDraft.\n")
    const shape =
      "[SixbAgent] publish_artifact refused: id must be an artifact id such as art_k3m9q2x7tp. $SIXB_ARTIFACTS lists this conversation's artifacts; to create a new one, leave out id and pass its kind."
    for (const id of ["new", "0", ".sixb-new"]) {
      expect(await refusal({ id, path: "work/review", title: "Q3" }, "version")).toBe(shape)
    }
    // An id that is not text is refused, never read as no id: a new artifact would be created.
    expect(await refusal({ id: 123, kind: "page", path: "work/review", title: "Q3" })).toBe(
      "[SixbAgent] publish_artifact refused: id must be an artifact id such as art_k3m9q2x7tp."
    )
    // What a model sends when it means "no artifact yet" is no id: without a kind, nothing.
    for (const id of [" ", "", "null", null]) {
      expect(await refusal({ id, path: "work/review", title: "Q3" }, "version")).toBe(
        "[SixbAgent] publish_artifact refused: pass kind to publish a new artifact, or the id of one to update it."
      )
    }
    expect(
      await refusal({ id: "art_0000000000", path: "work/review", title: "Q3" }, "version")
    ).toBe(
      "[SixbAgent] publish_artifact refused: there is no artifact 'art_0000000000'. $SIXB_ARTIFACTS lists this conversation's artifacts; to create a new one, leave out id and pass its kind."
    )
  })

  // Guard proof: return `accessTo(artifact)` from `publishAccess` in core's artifacts/access.ts
  // whatever the thread; Bob's turn in his own thread then publishes Alice's report and shares it
  // there, so he keeps updating it once Alice removes him.
  test("refuses a participant's turn elsewhere the artifacts their conversation shares", async () => {
    const bob = { type: "user", id: "usr_bob" } as const
    write("work/review/document.md", "# Q3 review\n\nDraft.\n")
    const { artifactId } = (await publish({
      path: "work/review",
      kind: "document",
      title: "Q3 review",
    })) as { artifactId: string }
    await storage.agents.threads.addParticipants({
      projectId,
      threadId: run.threadId,
      principals: [bob],
      addedBy: owner,
      maxParticipants: 50,
    })
    const bobsThread = await startRun("thr_bob", bob)

    const elsewhere = await publishVersion(
      { id: artifactId, path: "work/review", title: "Bob's" },
      { author: bob, run: bobsThread }
    ).catch((error: unknown) => error)
    expect(tools().version.errorText(elsewhere)).toBe(
      `[SixbAgent] publish_artifact refused: there is no artifact '${artifactId}'. $SIXB_ARTIFACTS lists this conversation's artifacts; to create a new one, leave out id and pass its kind.`
    )
    expect(await storage.artifacts.listThreadIds({ projectId, id: artifactId })).toEqual([
      run.threadId,
    ])

    // In the conversation that shares it, Bob's turn revises it.
    expect(
      await publishVersion({ id: artifactId, path: "work/review", title: "Bob's" }, { author: bob })
    ).toMatchObject({ version: 1, revision: 2 })

    // Removed, Bob reaches it no more: nothing else shares it with him.
    await storage.agents.threads.removeParticipant({
      projectId,
      threadId: run.threadId,
      principal: bob,
    })
    expect(await readerFor(bob).access(artifactId)).toBe("none")
    await expect(
      publishVersion(
        { id: artifactId, path: "work/review", title: "After" },
        { author: bob, run: bobsThread }
      )
    ).rejects.toBeInstanceOf(AgentToolPublicError)
    expect((await storage.artifacts.get({ projectId, id: artifactId }))?.revision).toBe(2)
  })

  test("shares the owner's own artifact in the conversation their turn revises it in", async () => {
    const bob = { type: "user", id: "usr_bob" } as const
    await storage.agents.threads.addParticipants({
      projectId,
      threadId: run.threadId,
      principals: [bob],
      addedBy: owner,
      maxParticipants: 50,
    })
    const ownersThread = await startRun("thr_owner", owner)
    write("work/notes/document.md", "# Notes\n\nPrivate.\n")
    const { artifactId } = (await publish(
      { path: "work/notes", kind: "document", title: "Notes" },
      { run: ownersThread }
    )) as { artifactId: string }
    expect(await readerFor(bob).access(artifactId)).toBe("none")

    // Revising it in a conversation Bob takes part in shows it to him, with its history: that is
    // how a conversation starts sharing an artifact. The turn opens it first, never writing blind.
    const installed = install()
    const blind = await publishVersion(
      { id: artifactId, path: "work/notes", title: "Notes" },
      { installed }
    ).catch((error: unknown) => tools().version.errorText(error))
    expect(blind).toBe(
      `[SixbAgent] publish_artifact refused: artifact '${artifactId}' is not open in this conversation, so nothing was published: call open_artifact with its id, then revise its copy and publish it with its id.`
    )

    expect(await openArtifact(artifactId, { installed })).toMatchObject({
      artifactId,
      revision: 1,
      readOnly: false,
    })
    expect(read(`.sixb/agent/artifacts/${artifactId}/document.md`)).toBe("# Notes\n\nPrivate.\n")
    expect(await readerFor(bob).access(artifactId)).toBe("none")

    await publishVersion({ id: artifactId, path: "work/notes", title: "Notes" }, { installed })
    expect(await storage.artifacts.listThreadIds({ projectId, id: artifactId })).toEqual([
      run.threadId,
      ownersThread.threadId,
    ])
    expect(await readerFor(bob).access(artifactId)).toBe("update")
  })

  // Guard proof: drop the refusal of an artifact the manifest does not list from publish(); the
  // turn then writes over Carol's brief without having read it.
  test("revises an artifact an object its requester edits holds, from what it holds", async () => {
    const carol = { type: "user", id: "usr_carol" } as const
    const editor = { "view:object": new Set([Brief.id]), "edit:object": new Set([Brief.id]) }
    const { artifact } = await readerFor(carol).create({
      kind: "document",
      title: "Brief",
      files: [{ path: "document.md", file: await documentFile("# Brief\n\nCarol's.\n") }],
    })
    await createTestSixb(host)
      .objects(Brief)
      .upsert({ properties: { id: "b1", doc: artifactRef(artifact.id) } })

    const installed = install()
    write("work/brief/document.md", "# Brief\n\nWritten blind.\n")
    const blind = await publishVersion(
      { id: artifact.id, path: "work/brief", title: "Brief" },
      { installed, grants: editor }
    ).catch((error: unknown) => tools().version.errorText(error))
    expect(blind).toContain("is not open in this conversation")
    expect((await storage.artifacts.get({ projectId, id: artifact.id }))?.revision).toBe(1)

    expect(await openArtifact(artifact.id, { installed, grants: editor })).toMatchObject({
      title: "Brief",
      readOnly: false,
      directory: `.sixb/agent/artifacts/${artifact.id}`,
    })
    const copy = `.sixb/agent/artifacts/${artifact.id}/document.md`
    write(copy, "# Brief\n\nCarol's, revised.\n")
    expect(
      await publishVersion(
        { id: artifact.id, path: `.sixb/agent/artifacts/${artifact.id}`, title: "Brief" },
        { installed, grants: editor }
      )
    ).toMatchObject({ artifactId: artifact.id, revision: 2 })
    expect(await storage.artifacts.listThreadIds({ projectId, id: artifact.id })).toEqual([
      run.threadId,
    ])
  })

  // Guard proof: install every opened artifact as changeable in `open` (publish-tool.ts); the
  // manifest then offers Carol's brief for revision, and the update is refused as if it were gone.
  test("opens to read an artifact an object its requester reads holds, and changes nothing", async () => {
    const carol = { type: "user", id: "usr_carol" } as const
    const reader = { "view:object": new Set([Brief.id]) }
    const { artifact } = await readerFor(carol).create({
      kind: "document",
      title: "Brief",
      files: [{ path: "document.md", file: await documentFile("# Brief\n\nCarol's.\n") }],
    })
    await createTestSixb(host)
      .objects(Brief)
      .upsert({ properties: { id: "b1", doc: artifactRef(artifact.id) } })

    const installed = install()
    const opened = await openArtifact(artifact.id, { installed, grants: reader })
    expect(opened).toMatchObject({ artifactId: artifact.id, title: "Brief", readOnly: true })
    expect(await tools().open.toModelOutput?.(opened, context)).toEqual({
      type: "text",
      value: `Opened "Brief": artifact ${artifact.id}, version 1 at revision 1, installed under .sixb/agent/artifacts/${artifact.id}/. The user may read it but not change it: do not update it.`,
    })
    expect(read(`.sixb/agent/artifacts/${artifact.id}/document.md`)).toBe("# Brief\n\nCarol's.\n")
    expect(JSON.parse(read(".sixb/agent/context/artifacts.json")).artifacts).toEqual([
      expect.objectContaining({ id: artifact.id, revision: 1, edited: true, readOnly: true }),
    ])

    // Updating it from there is refused as a reader's change, and nothing shares it.
    const refused = await publishVersion(
      { id: artifact.id, path: `.sixb/agent/artifacts/${artifact.id}`, title: "Brief" },
      { installed, grants: reader }
    ).catch((error: unknown) => tools().version.errorText(error))
    expect(refused).toBe(
      `[SixbAgent] publish_artifact refused: you can read artifact '${artifact.id}' but not change it, so nothing was published.`
    )
    expect(await storage.artifacts.listThreadIds({ projectId, id: artifact.id })).toEqual([])

    // One the requester cannot read, or that does not exist, opens nothing.
    const unread = await openArtifact(artifact.id).catch((error: unknown) =>
      tools().open.errorText(error)
    )
    expect(unread).toBe(
      `[SixbAgent] open_artifact refused: there is no artifact '${artifact.id}' you can read.`
    )
  })

  // Guard proof: let `updatableArtifact` accept "read"; the observer's turn then reads the sandbox
  // before the transaction refuses it, and is told the path is missing instead.
  test("refuses an observer's turn before reading anything", async () => {
    const olivia: Principal = { type: "user", id: "usr_olivia" }
    write("work/review/document.md", "# Q3 review\n\nDraft.\n")
    const { artifactId } = (await publish({
      path: "work/review",
      kind: "document",
      title: "Q3 review",
    })) as { artifactId: string }

    const observes = { "observe:agentThreads": true }
    const [version] = createPublishArtifactTools({
      artifacts: runArtifactsFor({ user: olivia, grants: observes }),
      threadId: run.threadId,
      owner,
      blobStorage,
      budget: new AgentFileBudget(),
      installed: install({ requester: olivia, grants: observes }),
      resolveSandbox: async () => ({
        sandbox: sandbox(),
        contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
      }),
    })
    expect(await readerFor(olivia, { "observe:agentThreads": true }).access(artifactId)).toBe(
      "read"
    )

    const refused = await version
      .execute(version.parseInput({ id: artifactId, path: "missing", title: "Hers" }), context)
      .catch((error: unknown) => error)
    expect(version.errorText(refused)).toContain(`there is no artifact '${artifactId}'`)
  })

  test("says what to fix and stores nothing when the version is invalid", async () => {
    write("work/review/document.md", "# Q3 review\n\n![Chart](figures/missing.svg)\n")
    write("empty/.keep", "")
    mkdirSync(join(root, "blank"))

    expect(await refusal({ path: "work/review", kind: "document", title: "Q3" })).toBe(
      "[SixbAgent] publish_artifact refused: document.md shows the image 'figures/missing.svg', which is not one of the artifact's files."
    )
    expect(await refusal({ path: "missing", kind: "document", title: "Q3" })).toBe(
      "[SixbAgent] publish_artifact refused: there is no file or directory at 'missing'."
    )
    expect(await refusal({ path: "empty", kind: "document", title: "Q3" })).toBe(
      "[SixbAgent] publish_artifact refused: 'empty' holds no files to publish."
    )
    expect(await refusal({ path: "blank", kind: "document", title: "Q3" })).toBe(
      "[SixbAgent] publish_artifact refused: 'blank' is an empty directory."
    )
    expect(await refusal({ path: "../outside", kind: "document", title: "Q3" })).toContain(
      "path must stay inside the sandbox working directory"
    )
    expect((await storage.artifacts.list({ projectId })).artifacts).toEqual([])
  })

  test("counts what it stores against the run's file budget, and only what it published", async () => {
    write("work/review/document.md", "# Q3 review\n\nRevenue grew.\n")
    write("work/broken/document.md", "# Broken\n\n![Missing](missing.png)\n")
    const budget = new AgentFileBudget(1024)

    await expect(
      publish({ path: "work/broken", kind: "document", title: "Broken" }, { budget })
    ).rejects.toBeInstanceOf(AgentToolPublicError)
    expect(budget.reservedBytes).toBe(0)

    await publish({ path: "work/review", kind: "document", title: "Q3 review" }, { budget })
    expect(budget.reservedBytes).toBe("# Q3 review\n\nRevenue grew.\n".length)

    write("work/big/document.md", `# Big\n\n${"x".repeat(2048)}\n`)
    await expect(
      publish({ path: "work/big", kind: "document", title: "Big" }, { budget })
    ).rejects.toThrow("exceed the 1024-byte run limit")
  })

  test("counts a file once per run, however many updates keep it", async () => {
    // The publish, look, fix loop the layout check asks for: each update keeps the figure.
    // Reproduce by reserving each update's whole size: the third one exceeds the budget.
    const figure = `<svg xmlns='http://www.w3.org/2000/svg'><desc>${"x".repeat(600)}</desc></svg>`
    write("work/review/figures/chart.svg", figure)
    write("work/review/document.md", "# Q3 review\n\n![Chart](figures/chart.svg)\n")
    const budget = new AgentFileBudget(1024)
    const installed = install()
    const first = (await publish(
      { path: "work/review", kind: "document", title: "Q3 review" },
      { budget, installed }
    )) as { artifactId: string }
    const firstBytes = budget.reservedBytes

    for (const draft of ["Second draft", "Third draft"]) {
      write("work/review/document.md", `# Q3 review\n\n${draft}.\n\n![Chart](figures/chart.svg)\n`)
      await publishVersion(
        { id: first.artifactId, path: "work/review", title: "Q3 review" },
        { budget, installed }
      )
    }
    expect(budget.reservedBytes).toBe(
      firstBytes +
        "# Q3 review\n\nSecond draft.\n\n![Chart](figures/chart.svg)\n".length +
        "# Q3 review\n\nThird draft.\n\n![Chart](figures/chart.svg)\n".length
    )
  })

  test("publishes nothing once the run no longer owns its execution", async () => {
    write("work/review/document.md", "# Q3 review\n\nRevenue grew.\n")

    const stale = await publish(
      { path: "work/review", kind: "document", title: "Q3 review" },
      { executionToken: "exec_stale" }
    ).catch((error: unknown) => error)
    expect(stale).toBeInstanceOf(AgentExecutionLostError)
    // The trace says why, not "An error occurred."
    expect(tools().create.errorText(stale)).toBe(
      "[SixbAgent] publish_artifact refused: this run no longer holds its conversation, so nothing was published."
    )
    expect((await storage.artifacts.list({ projectId })).artifacts).toEqual([])
  })

  test("keeps the installed copy and the manifest at the revision it just wrote", async () => {
    // Reproduce by not replacing the install after a publish: the copy and the manifest stay at
    // the revision before, and revising from the copy is refused as moved.
    write("work/review/document.md", "# Q3 review\n\n![Chart](figures/chart.svg)\n")
    write("work/review/figures/chart.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>")
    const installed = install()
    const { artifactId } = (await publish(
      { path: "work/review", kind: "document", title: "Q3 review" },
      { installed }
    )) as { artifactId: string }
    const copy = `.sixb/agent/artifacts/${artifactId}`
    expect(read(`${copy}/document.md`)).toBe("# Q3 review\n\n![Chart](figures/chart.svg)\n")

    write("work/review/document.md", "# Q3 review\n\nNo chart.\n")
    rmSync(join(root, "work/review/figures"), { recursive: true })
    await publishVersion({ id: artifactId, path: "work/review", title: "Q3, final" }, { installed })

    expect(read(`${copy}/document.md`)).toBe("# Q3 review\n\nNo chart.\n")
    // The copy holds that revision alone. Open, the version has no pinned address.
    expect(existsSync(join(root, copy, "figures"))).toBe(false)
    const [entry] = JSON.parse(read(".sixb/agent/context/artifacts.json")).artifacts
    expect(entry).toEqual(
      expect.objectContaining({
        id: artifactId,
        title: "Q3, final",
        version: 1,
        revision: 2,
        open: true,
        address: `artifact:${artifactId}`,
        directory: copy,
        files: ["document.md"],
      })
    )
    expect(entry).not.toHaveProperty("pinned")
    expect(JSON.parse((await installed).manifestJson)).toEqual(
      JSON.parse(read(".sixb/agent/context/artifacts.json"))
    )
  })

  // Reproduce by leaving `baseFiles` out of the update in publish(): the person's note, saved in
  // the app meanwhile, refuses the update; drop `mergedFiles`, and the copy lacks their note.
  test("merges an update to a canvas with a save made during the run, and says so", async () => {
    const items = (note?: string) =>
      JSON.stringify({
        items: [
          { id: "welcome", type: "board", file: "welcome.html", x: 0, y: 0, w: 390, h: 844 },
          ...(note ? [{ id: "todo", type: "note", x: 0, y: 900, w: 200, text: note }] : []),
        ],
      })
    write("work/flow/canvas.json", items())
    write("work/flow/welcome.html", "<main><h1>Welcome</h1></main>")
    const { artifactId } = (await publish({
      path: "work/flow",
      kind: "canvas",
      title: "Flow",
    })) as {
      artifactId: string
    }
    const installed = install()
    await installed

    // The person adds a note in the app.
    const latest = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
    if (!latest) throw new Error("Expected version 1.")
    const body = new TextEncoder().encode(items("Ship it"))
    const canvas = await blobStorage.put({ body, expectedSizeBytes: body.byteLength })
    await storage.artifacts.publish({
      projectId,
      artifactId,
      kind: "canvas",
      version: {
        ...latest,
        files: latest.files.map((entry) =>
          entry.path === "canvas.json" ? { ...entry, file: canvas } : entry
        ),
        updatedAt: new Date(),
      },
      baseRevision: 1,
    })

    // The Agent, from its copy at revision 1, rewrites the board.
    write("work/flow/welcome.html", "<main><h1>Hello</h1></main>")
    const output = (await publishVersion(
      { id: artifactId, path: "work/flow", title: "Flow" },
      { installed }
    )) as { revision: number; mergedSince?: number }

    expect(output).toMatchObject({ revision: 3, mergedSince: 1 })
    expect(tools().version.toModelOutput?.(output as unknown as JsonValue, context)).toMatchObject({
      value: expect.stringContaining(
        "Merged with changes made meanwhile, since revision 1, which you started from: your folder now holds the merged result"
      ),
    })
    const copy = `.sixb/agent/artifacts/${artifactId}`
    expect(
      JSON.parse(read(`${copy}/canvas.json`)).items.map((item: { id: string }) => item.id)
    ).toEqual(["welcome", "todo"])
    expect(read(`${copy}/welcome.html`)).toBe("<main><h1>Hello</h1></main>")
  })

  // Reproduce by reading the whole merged version in `mergedFiles`, as before: the store refuses
  // the poster, and the merged result is not installed.
  test("merges a canvas reading only its text, and fetches its large picture into the copy", async () => {
    const poster = new Uint8Array(9 * 1024 * 1024).map((_, index) => index % 239)
    const posterId = `blob_${new Bun.CryptoHasher("sha256").update(poster).digest("hex")}`
    const refusing = refusingToOpen([posterId])
    const items = (note?: string) =>
      JSON.stringify({
        items: [
          { id: "welcome", type: "board", file: "welcome.html", x: 0, y: 0, w: 390, h: 844 },
          ...(note ? [{ id: "todo", type: "note", x: 0, y: 900, w: 200, text: note }] : []),
        ],
      })
    write("work/flow/canvas.json", items())
    write("work/flow/welcome.html", "<main><h1>Welcome</h1></main>")
    writeFileSync(join(root, "work/flow/poster.png"), poster)
    const api = startSandboxApi()
    try {
      const options = { env: await installSandboxCli(api.baseUrl), blobStorage: refusing }
      const { artifactId } = (await publish(
        { path: "work/flow", kind: "canvas", title: "Flow" },
        options
      )) as { artifactId: string }
      const installed = install({ blobStorage: refusing })
      await installed

      // The person adds a note in the app.
      const latest = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
      if (!latest) throw new Error("Expected version 1.")
      const body = new TextEncoder().encode(items("Ship it"))
      const canvas = await blobStorage.put({ body, expectedSizeBytes: body.byteLength })
      await storage.artifacts.publish({
        projectId,
        artifactId,
        kind: "canvas",
        version: {
          ...latest,
          files: latest.files.map((entry) =>
            entry.path === "canvas.json" ? { ...entry, file: canvas } : entry
          ),
          updatedAt: new Date(),
        },
        baseRevision: 1,
      })

      write("work/flow/welcome.html", "<main><h1>Hello</h1></main>")
      expect(
        await publishVersion(
          { id: artifactId, path: "work/flow", title: "Flow" },
          { ...options, installed }
        )
      ).toMatchObject({ revision: 3, mergedSince: 1 })

      const copy = `.sixb/agent/artifacts/${artifactId}`
      expect(
        JSON.parse(read(`${copy}/canvas.json`)).items.map((item: { id: string }) => item.id)
      ).toEqual(["welcome", "todo"])
      expect(readFileSync(join(root, copy, "poster.png"))).toEqual(Buffer.from(poster))
      expect(api.requests).toContain(`GET /api/artifacts/${artifactId}/versions/1/content`)
    } finally {
      api.close()
    }
  })

  // Reproduce by dropping `syncPublishedFolder` from publish(): the Agent's folder keeps what it
  // wrote, without the words merged in, and its next update, made from that folder, takes them
  // out.
  test("keeps every word a person types in a board live while the Agent's turn updates it", async () => {
    const board = (heading: string) => `<main>\n  <p>Notes:</p>\n  <h1>${heading}</h1>\n</main>\n`
    write(
      "work/flow/canvas.json",
      JSON.stringify({
        items: [{ id: "welcome", type: "board", file: "welcome.html", x: 0, y: 0, w: 390, h: 844 }],
      })
    )
    write("work/flow/welcome.html", board("Welcome"))
    const { artifactId } = (await publish({
      path: "work/flow",
      kind: "canvas",
      title: "Flow",
    })) as {
      artifactId: string
    }
    const installed = install()
    await installed

    // The person's live document, as a room holds it, typing in the paragraph and writing back.
    const latest = async () => {
      const artifact = await storage.artifacts.get({ projectId, id: artifactId })
      const version =
        artifact &&
        (await storage.artifacts.getVersion({
          projectId,
          artifactId,
          version: artifact.latestVersion,
        }))
      if (!artifact || !version) throw new Error("Expected the canvas.")
      return { artifact, version }
    }
    const stored = async () => {
      const { artifact, version } = await latest()
      return loadArtifactDocument(blobStorage, artifact, version.files)
    }
    const doc = await stored()
    const text = () => doc.getMap("files").get("welcome.html") as Y.Text
    const type = (word: string) => text().insert(text().toString().indexOf("</p>"), ` ${word}`)
    const follow = async () => Y.applyUpdate(doc, Y.encodeStateAsUpdate(await stored()))
    const writeBack = async () => {
      const { artifact, version } = await latest()
      await writeLiveArtifact(readerFor(owner), artifactId, {
        title: artifact.title,
        baseTitle: artifact.title,
        files: await storeLiveFiles(blobStorage, documentFiles(doc), version.files),
        baseRevision: artifact.revision,
        update: Y.encodeStateAsUpdate(doc),
      })
      await follow()
    }

    type("w1")
    await writeBack()

    // The Agent, from its copy, retitles the board: merged, its copy is installed again.
    write("work/flow/welcome.html", board("Hello"))
    await publishVersion({ id: artifactId, path: "work/flow", title: "Flow" }, { installed })
    await follow()

    // It edits its folder again, which holds the merged result, while the person types: nobody
    // wrote since its last update, which merged their first word in.
    const edit = (heading: string) =>
      write(
        "work/flow/welcome.html",
        read("work/flow/welcome.html").replace(/<h1>.*<\/h1>/, `<h1>${heading}</h1>`)
      )
    expect(read("work/flow/welcome.html")).toContain("Notes: w1</p>")
    type("w2")
    edit("Hello again")
    await publishVersion({ id: artifactId, path: "work/flow", title: "Flow" }, { installed })
    await follow()
    type("w3")
    type("w4")
    await writeBack()
    type("w5")

    // And once more, now that the person wrote since.
    edit("Hello, team")
    await publishVersion({ id: artifactId, path: "work/flow", title: "Flow" }, { installed })
    await follow()
    type("w6")
    await writeBack()

    const { version } = await latest()
    const welcome = version.files.find((entry) => entry.path === "welcome.html")
    const html = welcome
      ? await new Response(await blobStorage.open(welcome.file.blobId)).text()
      : ""
    expect(html).toBe(
      "<main>\n  <p>Notes: w1 w2 w3 w4 w5 w6</p>\n  <h1>Hello, team</h1>\n</main>\n"
    )
    expect(text().toString()).toBe(html)
  })

  // Reproduce by installing the Agent's own files when the merged ones cannot be read, as before:
  // the base moves to the merged revision while the folder lacks the person's word, and the next
  // update, from the folder, takes it out.
  test("keeps a person's words when the merged result cannot be read back into the Agent's folder", async () => {
    const board = (heading: string) => `<main>\n  <p>Notes:</p>\n  <h1>${heading}</h1>\n</main>\n`
    write(
      "work/flow/canvas.json",
      JSON.stringify({
        items: [{ id: "welcome", type: "board", file: "welcome.html", x: 0, y: 0, w: 390, h: 844 }],
      })
    )
    write("work/flow/welcome.html", board("Welcome"))
    const { artifactId } = (await publish({
      path: "work/flow",
      kind: "canvas",
      title: "Flow",
    })) as {
      artifactId: string
    }
    const installed = install()
    await installed

    // The person types a word in the board, live.
    const { artifact, version } = await (async () => {
      const stored = await storage.artifacts.get({ projectId, id: artifactId })
      const latest =
        stored &&
        (await storage.artifacts.getVersion({
          projectId,
          artifactId,
          version: stored.latestVersion,
        }))
      if (!stored || !latest) throw new Error("Expected the canvas.")
      return { artifact: stored, version: latest }
    })()
    const doc = await loadArtifactDocument(blobStorage, artifact, version.files)
    const text = doc.getMap("files").get("welcome.html") as Y.Text
    text.insert(text.toString().indexOf("</p>"), " w1")
    await writeLiveArtifact(readerFor(owner), artifactId, {
      title: artifact.title,
      baseTitle: artifact.title,
      files: await storeLiveFiles(blobStorage, documentFiles(doc), version.files),
      baseRevision: artifact.revision,
      update: Y.encodeStateAsUpdate(doc),
    })

    // The Agent retitles the board: merged and stored, but the blob store fails as the tool reads
    // the merged files back.
    const unreadable = new Proxy(blobStorage, {
      get(target, key) {
        if (key === "open") {
          return async () => {
            throw new Error("The blob store is unavailable.")
          }
        }
        const value = Reflect.get(target, key)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
    write("work/flow/welcome.html", board("Hello"))
    const output = await publishVersion(
      { id: artifactId, path: "work/flow", title: "Flow" },
      { installed, blobStorage: unreadable }
    )

    expect(output).toMatchObject({ mergedSince: 1, notInstalled: true, nextUpdateFrom: 1 })
    expect(tools().version.toModelOutput?.(output, context)).toMatchObject({
      value: expect.stringContaining(
        "the merged result could not be installed: your folder and $SIXB_ARTIFACTS_DIR/"
      ),
    })
    expect(read("work/flow/welcome.html")).toBe(board("Hello"))

    // From its folder, which lacks the word, it retitles the board again.
    write("work/flow/welcome.html", board("Hello again"))
    await publishVersion({ id: artifactId, path: "work/flow", title: "Flow" }, { installed })

    const { version: latest } = await (async () => {
      const stored = await storage.artifacts.get({ projectId, id: artifactId })
      const at =
        stored &&
        (await storage.artifacts.getVersion({
          projectId,
          artifactId,
          version: stored.latestVersion,
        }))
      if (!at) throw new Error("Expected the canvas.")
      return { version: at }
    })()
    const welcome = latest.files.find((entry) => entry.path === "welcome.html")
    expect(
      welcome ? await new Response(await blobStorage.open(welcome.file.blobId)).text() : ""
    ).toBe("<main>\n  <p>Notes: w1</p>\n  <h1>Hello again</h1>\n</main>\n")
  })

  // Reproduce by recording the files the Agent submitted as the base of its next update, instead
  // of the stored result: the word its copy holds, and the person typed, is in the board twice.
  test("keeps each of their words once when the Agent updates from its installed copy", async () => {
    const board = (heading: string) => `<main>\n  <p>Notes:</p>\n  <h1>${heading}</h1>\n</main>\n`
    write(
      "work/flow/canvas.json",
      JSON.stringify({
        items: [{ id: "welcome", type: "board", file: "welcome.html", x: 0, y: 0, w: 390, h: 844 }],
      })
    )
    write("work/flow/welcome.html", board("Welcome"))
    const { artifactId } = (await publish({
      path: "work/flow",
      kind: "canvas",
      title: "Flow",
    })) as {
      artifactId: string
    }
    const installed = install()
    await installed

    // The person's live document, as a room holds it, typing in the paragraph and writing back.
    const latest = async () => {
      const artifact = await storage.artifacts.get({ projectId, id: artifactId })
      const version =
        artifact &&
        (await storage.artifacts.getVersion({
          projectId,
          artifactId,
          version: artifact.latestVersion,
        }))
      if (!artifact || !version) throw new Error("Expected the canvas.")
      return { artifact, version }
    }
    const stored = async () => {
      const { artifact, version } = await latest()
      return loadArtifactDocument(blobStorage, artifact, version.files)
    }
    const doc = await stored()
    const text = () => doc.getMap("files").get("welcome.html") as Y.Text
    const type = (word: string) => text().insert(text().toString().indexOf("</p>"), ` ${word}`)
    const follow = async () => Y.applyUpdate(doc, Y.encodeStateAsUpdate(await stored()))
    const writeBack = async () => {
      const { artifact, version } = await latest()
      await writeLiveArtifact(readerFor(owner), artifactId, {
        title: artifact.title,
        baseTitle: artifact.title,
        files: await storeLiveFiles(blobStorage, documentFiles(doc), version.files),
        baseRevision: artifact.revision,
        update: Y.encodeStateAsUpdate(doc),
      })
      await follow()
    }

    type("w1")
    await writeBack()

    // The Agent, from its copy, retitles the board: merged, its copy is installed again.
    write("work/flow/welcome.html", board("Hello"))
    await publishVersion({ id: artifactId, path: "work/flow", title: "Flow" }, { installed })
    await follow()

    // It starts from its copy, as it is told to, which holds the person's first word; they type on.
    const copy = `.sixb/agent/artifacts/${artifactId}/welcome.html`
    write("work/flow/welcome.html", read(copy).replace("Hello", "Hello, team"))
    type("w2")
    type("w3")
    await writeBack()
    await publishVersion({ id: artifactId, path: "work/flow", title: "Flow" }, { installed })
    await follow()

    const { version } = await latest()
    const welcome = version.files.find((entry) => entry.path === "welcome.html")
    const html = welcome
      ? await new Response(await blobStorage.open(welcome.file.blobId)).text()
      : ""
    expect(html).toBe("<main>\n  <p>Notes: w1 w2 w3</p>\n  <h1>Hello, team</h1>\n</main>\n")
    expect(text().toString()).toBe(html)
  })

  // Reproduce by not writing the revision into the folder the Agent published from in
  // InstalledArtifacts.replace: the folder lacks the child's note, and the parent's update from
  // it takes the note out.
  test("writes a child's write into the folder the parent published from, so the parent keeps it", async () => {
    const items = (note?: string) =>
      JSON.stringify({
        items: [
          { id: "welcome", type: "board", file: "welcome.html", x: 0, y: 0, w: 390, h: 844 },
          ...(note ? [{ id: "todo", type: "note", x: 0, y: 900, w: 200, text: note }] : []),
        ],
      })
    write("work/flow/canvas.json", items())
    write("work/flow/welcome.html", "<main><h1>Welcome</h1></main>")
    const installed = install()
    const { artifactId } = (await publish(
      { path: "work/flow", kind: "canvas", title: "Flow" },
      { installed }
    )) as { artifactId: string }

    // A child of the turn adds a note to the canvas.
    const latest = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
    if (!latest) throw new Error("Expected version 1.")
    const body = new TextEncoder().encode(items("Ship it"))
    const canvas = await blobStorage.put({ body, expectedSizeBytes: body.byteLength })
    await runArtifactsFor().publish({
      artifactId,
      title: "Flow",
      files: latest.files.map((entry) =>
        entry.path === "canvas.json" ? { ...entry, file: canvas } : entry
      ),
      baseRevision: latest.revision,
      baseFiles: latest.files,
    })

    // Waiting for it, the parent installs what it wrote: in its copy, and in its folder.
    const folders = await installTurnArtifacts({
      installed: await installed,
      artifacts: runArtifactsFor(),
      blobStorage,
      handle: { sandbox: sandbox(), contextDirectory: SANDBOX_CONTEXT_DIRECTORY },
      signal: new AbortController().signal,
    })
    expect(folders).toEqual(["work/flow"])
    expect(read("work/flow/canvas.json")).toContain("Ship it")

    // It updates from its folder: the child's note stays.
    write("work/flow/welcome.html", "<main><h1>Hello</h1></main>")
    await publishVersion({ id: artifactId, path: "work/flow", title: "Flow" }, { installed })
    const artifact = await storage.artifacts.get({ projectId, id: artifactId })
    const version =
      artifact &&
      (await storage.artifacts.getVersion({
        projectId,
        artifactId,
        version: artifact.latestVersion,
      }))
    const stored = version?.files.find((entry) => entry.path === "canvas.json")
    const json = stored ? await new Response(await blobStorage.open(stored.file.blobId)).text() : ""
    expect(JSON.parse(json).items.map((item: { id: string }) => item.id)).toEqual([
      "welcome",
      "todo",
    ])
  })

  test("refuses to update over a save made during the run, and installs it", async () => {
    // Reproduce by publishing without the installed revision as base: the Agent's update replaces
    // the person's save unseen. Reproduce the install by skipping it on the refusal: the copy
    // still holds revision 1. A page, as a document or a canvas would merge both instead.
    write("work/plan/index.html", "<!doctype html><title>Plan</title><p>Draft.</p>")
    const { artifactId } = (await publish({
      path: "work/plan",
      kind: "page",
      title: "Plan",
    })) as {
      artifactId: string
    }
    const installed = install()
    await installed

    await publishElsewhere(
      artifactId,
      "<!doctype html><title>Plan</title><p>The person's edit.</p>",
      undefined,
      "page"
    )

    write("work/plan/index.html", "<!doctype html><title>Plan</title><p>The Agent's edit.</p>")
    const { version } = tools({ installed })
    const error = await version
      .execute(version.parseInput({ id: artifactId, path: "work/plan", title: "Plan" }), context)
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(AgentToolPublicError)
    expect(version.errorText(error)).toBe(
      `[SixbAgent] publish_artifact refused: artifact '${artifactId}' changed since revision 1, which you started from: it is at revision 2, whose version 1 was last written by its owner outside a conversation, such as in the app, so nothing was published. $SIXB_ARTIFACTS lists revision 2, installed under $SIXB_ARTIFACTS_DIR/${artifactId}/: start again from it as it is, keep its changes, make yours again, and publish it with its id.`
    )
    expect((await storage.artifacts.get({ projectId, id: artifactId }))?.revision).toBe(2)

    // The copy and the manifest now hold the person's version, marked as edited.
    const copy = `.sixb/agent/artifacts/${artifactId}`
    expect(read(`${copy}/index.html`)).toBe(
      "<!doctype html><title>Plan</title><p>The person's edit.</p>"
    )
    expect(JSON.parse(read(".sixb/agent/context/artifacts.json")).artifacts).toEqual([
      expect.objectContaining({ id: artifactId, version: 1, revision: 2, edited: true }),
    ])

    // Built on that revision, the next update goes through.
    write(
      "work/plan/index.html",
      "<!doctype html><title>Plan</title><p>The person's edit, then the Agent's.</p>"
    )
    expect(
      await publishVersion({ id: artifactId, path: "work/plan", title: "Plan" }, { installed })
    ).toMatchObject({ artifactId, version: 1, revision: 3 })

    // A version created during the run is named with who created it.
    const bob = { type: "user", id: "usr_bob" } as const
    await storage.artifacts.freeze({ projectId, artifactId, frozenAt: new Date(), frozenBy: bob })
    const stale = await version
      .execute(version.parseInput({ id: artifactId, path: "work/plan", title: "Plan" }), context)
      .catch((error: unknown) => error)
    expect(version.errorText(stale)).toContain(
      "whose version 1 was last written earlier in this conversation, and then created as a version by user 'usr_bob', so nothing was published"
    )

    // Published from work/plan since, that folder takes what a refusal installs, as the copy does.
    await publishElsewhere(
      artifactId,
      "<!doctype html><title>Plan</title><p>The person's second edit.</p>",
      undefined,
      "page"
    )
    write(
      "work/plan/index.html",
      "<!doctype html><title>Plan</title><p>The Agent's second edit.</p>"
    )
    const refused = await version
      .execute(version.parseInput({ id: artifactId, path: "work/plan", title: "Plan" }), context)
      .catch((error: unknown) => error)
    expect(version.errorText(refused)).toContain(
      "and written into work/plan, the folder you published it from"
    )
    expect(read("work/plan/index.html")).toBe(
      "<!doctype html><title>Plan</title><p>The person's second edit.</p>"
    )
  })

  test("lays a deck out with the files it publishes, and only those", async () => {
    write(
      "work/q3/index.html",
      '<!doctype html><html><head><title>Q3</title></head><body><section class="slide"><h2>Q3</h2><img src="img/fleet.svg" alt=""></section></body></html>'
    )
    write("work/q3/img/fleet.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>")
    write("work/q3/.notes", "a working note")

    // One file publishes alone, so its folder's images are not the reader's.
    const single = (await publish({ path: "work/q3/index.html", kind: "slides", title: "Q3" })) as {
      artifactId: string
    }
    const whole = (await publish({ path: "work/q3", kind: "slides", title: "Q3" })) as {
      artifactId: string
    }
    const served = (id: string) => JSON.parse(read(`.sixb/agent/checks/${id}-r1/files.json`))
    expect(served(single.artifactId)).toEqual(["index.html"])
    expect(served(whole.artifactId)).toEqual(["img/fleet.svg", "index.html"])
  })

  test("refuses input outside its schema", () => {
    const { create } = tools()
    expect(() => create.parseInput({ path: "a", kind: "map", title: "A" })).toThrow(
      "kind must be one of document, sheet, slides, page, canvas, video, file"
    )
    expect(() => create.parseInput({ path: "a", kind: "file", title: "A", version: 2 })).toThrow(
      "unknown property 'version'"
    )
  })

  // Reproduce by raising SANDBOX_INLINE_BYTES past the recording: it is read through stdout, and
  // the API never sees an upload. Leave it in the copy that `replace` removes, and publishing again
  // from that copy finds nothing to copy back.
  test("uploads a large file from the sandbox with its own sixb, never through stdout", async () => {
    const recording = new Uint8Array(9 * 1024 * 1024).map((_, index) => index % 251)
    mkdirSync(join(root, "work"), { recursive: true })
    writeFileSync(join(root, "work/demo.mp4"), recording)
    const api = startSandboxApi()
    try {
      // A file artifact's publish may take the run past its budget; any other file may not.
      const budget = new AgentFileBudget(1024 * 1024)
      const installed = install()
      const env = await installSandboxCli(api.baseUrl)

      const output = (await publish(
        { path: "work/demo.mp4", kind: "file", title: "Demo" },
        { budget, installed, env }
      )) as { artifactId: string }

      // Past the API's simple-upload ceiling, `sixb` uploads staged: its own tests cover that.
      expect(api.requests).toEqual(["POST /api/files"])
      const version = await storage.artifacts.getVersion({
        projectId,
        artifactId: output.artifactId,
        version: 1,
      })
      const digest = `sha256:${new Bun.CryptoHasher("sha256").update(recording).digest("hex")}`
      expect(version?.files).toEqual([
        {
          path: "demo.mp4",
          file: expect.objectContaining({
            digest,
            sizeBytes: recording.byteLength,
            mediaType: "video/mp4",
          }),
        },
      ])
      expect(budget.reservedBytes).toBe(recording.byteLength)

      // The copy is made in the sandbox, from the file it uploaded: also when the Agent publishes
      // again from that very copy, which the update replaces.
      const copy = `.sixb/agent/artifacts/${output.artifactId}/demo.mp4`
      expect(readFileSync(join(root, copy))).toEqual(Buffer.from(recording))
      await publishVersion(
        { id: output.artifactId, path: copy, title: "Demo, final" },
        { budget, installed, env }
      )
      expect(readFileSync(join(root, copy))).toEqual(Buffer.from(recording))
      expect(budget.reservedBytes).toBe(recording.byteLength)
    } finally {
      api.close()
    }
  })

  // Reproduce by passing whatever type the name gives: the sandbox's sixb is told the recording is
  // application/octet-stream, and the API never reads its bytes for a better one.
  test("leaves a large file's type to the API when its name tells none", async () => {
    const recording = new Uint8Array(9 * 1024 * 1024)
    recording.set(new TextEncoder().encode("\0\0\0\x18ftypmp42"))
    mkdirSync(join(root, "work"), { recursive: true })
    writeFileSync(join(root, "work/recording"), recording)
    const api = startSandboxApi()
    try {
      const env = await installSandboxCli(api.baseUrl)
      // The run's sixb, noting what it is asked before it runs.
      const noting = join(root, "noting-bin")
      mkdirSync(noting)
      writeFileSync(
        join(noting, "sixb"),
        [
          "#!/bin/sh",
          `printf '%s\\n' "$@" > "${join(root, "sixb-args")}"`,
          `exec "${env.SIXB_BIN_DIR}/sixb" "$@"`,
          "",
        ].join("\n"),
        { mode: 0o755 }
      )

      const { artifactId } = (await publish(
        { path: "work/recording", kind: "file", title: "Recording" },
        { env: { ...env, SIXB_BIN_DIR: noting } }
      )) as { artifactId: string }

      expect(read("sixb-args").trim().split("\n")).toEqual([
        "files",
        "upload",
        join(root, "work/recording"),
      ])
      const version = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
      expect(version?.files[0]?.file.mediaType).toBe("video/mp4")
    } finally {
      api.close()
    }
  })

  // Reproduce by reading every stored file from blob storage as it is installed (`#write` in
  // materialize.ts): the store refuses the recording, and the API serves nothing.
  test("installs a large file the sandbox fetches itself, never reading it", async () => {
    const recording = new Uint8Array(9 * 1024 * 1024).map((_, index) => index % 241)
    const file = await blobStorage.put({ body: recording, fileName: "demo.mp4" })
    const { artifact } = await readerFor(owner).create({
      kind: "file",
      title: "Demo",
      files: [{ path: "demo.mp4", file }],
    })
    const refusing = refusingToOpen([file.blobId])
    const api = startSandboxApi()
    try {
      const env = await installSandboxCli(api.baseUrl)
      const installed = install({ blobStorage: refusing })

      expect(
        await openArtifact(artifact.id, { installed, env, blobStorage: refusing })
      ).toMatchObject({ directory: `.sixb/agent/artifacts/${artifact.id}` })

      expect(api.requests).toEqual([`GET /api/artifacts/${artifact.id}/versions/1/content`])
      expect(readFileSync(join(root, `.sixb/agent/artifacts/${artifact.id}/demo.mp4`))).toEqual(
        Buffer.from(recording)
      )
    } finally {
      api.close()
    }
  })

  test("lists a version past the install budget without reading or fetching its files", async () => {
    const recording = new Uint8Array(2048).fill(7)
    const file = await blobStorage.put({ body: recording, fileName: "demo.mp4" })
    const { artifact } = await readerFor(owner).create({
      kind: "file",
      title: "Demo",
      files: [{ path: "demo.mp4", file }],
    })
    const refusing = refusingToOpen([file.blobId])
    const installed = install({ blobStorage: refusing, maxBytes: 1024 })

    const opened = await openArtifact(artifact.id, { installed, blobStorage: refusing })

    expect(opened).not.toHaveProperty("directory")
    expect(existsSync(join(root, `.sixb/agent/artifacts/${artifact.id}`))).toBe(false)
  })

  // Removal proof: keep a kind sent with an id in parsePublishArtifactInput and refuse a mismatch;
  // a model that fills every field, as strict mode has it, guesses a kind and is refused.
  test("with an id, ignores a kind: the update keeps the artifact's", async () => {
    write("work/review/document.md", "# Q3 review\n\nDraft.\n")
    const { artifactId } = (await publish({
      path: "work/review",
      kind: "document",
      title: "Q3 review",
    })) as { artifactId: string }

    expect(
      await publishVersion({ id: artifactId, kind: "sheet", path: "work/review", title: "Q3" })
    ).toMatchObject({ artifactId, created: false, kind: "document", revision: 2 })
    // "null" for no id, beside a kind: a new artifact.
    expect(
      await publish({ id: "null", kind: "document", path: "work/review", title: "Q3 copy" })
    ).toMatchObject({ created: true, revision: 1 })
  })
})

describe("the sixb-artifacts skill's examples", () => {
  test("publish as they are", async () => {
    // The skill describes what the publisher accepts; its examples prove it.
    const skill = BUILT_IN_SKILLS.find((candidate) => candidate.name === "sixb-artifacts")
    const examples = (skill?.files ?? []).filter((file) => file.path.startsWith("examples/"))
    for (const file of examples) write(file.path, String(file.contents))
    const directories = [
      ...new Set(examples.map((file) => file.path.split("/").slice(0, 3).join("/"))),
    ]
    expect(directories).toEqual([
      "examples/document/operations-review",
      "examples/document/incident-report",
      "examples/document/service-proposal",
      "examples/slides/q3-review",
      "examples/slides/launch-plan",
      "examples/sheet/service-metrics",
      "examples/sheet/parts-inventory",
      "examples/sheet/overdue-invoices",
      "examples/page/fleet-planner",
      "examples/page/service-explorer",
      "examples/page/dispatch-board",
      "examples/page/collections-desk",
      "examples/canvas/onboarding-flow",
      "examples/canvas/retro",
      "examples/video/launch-teaser",
    ])
    // A video's example leaves out its recordings: a stand-in for each one it plays.
    const teaser = "examples/video/launch-teaser"
    const held = new Set(examples.map((file) => file.path.slice(teaser.length + 1)))
    const played = videoFilesPlayed(
      read(`${teaser}/index.html`),
      (path) => (held.has(path) ? read(`${teaser}/${path}`) : undefined),
      (path) => held.has(path)
    )
    for (const path of played) if (!held.has(path)) write(`${teaser}/${path}`, "a recording")
    expect([...played].filter((path) => !held.has(path)).sort()).toEqual([
      "media/dispatch.mp4",
      "media/music.m4a",
    ])
    // slides.md says the decks use its layouts and classes alone; a legend's swatch is one.
    const decks = examples.filter(
      (file) => file.path.startsWith("examples/slides/") && file.path.endsWith(".html")
    )
    expect(decks).toHaveLength(2)
    for (const deck of decks) {
      expect(String(deck.contents)).not.toMatch(/<style|style="(?!--swatch:)/)
    }
    for (const directory of directories) {
      const kind = directory.split("/")[1] as
        | "document"
        | "sheet"
        | "slides"
        | "page"
        | "canvas"
        | "video"
      // A live sheet's query is run as the requester, who reads the invoices and their amounts.
      expect(
        await publish(
          { path: directory, kind, title: directory },
          { grants: invoiceReader, clearances: new Set([financial.id]) }
        )
      ).toMatchObject({
        version: 1,
        kind,
        warnings: [],
      })
    }
  })
})

describe("the sixb-artifacts skill's live page", () => {
  afterEach(() => setSystemTime())

  test("shows a value the reader may not see as locked, and totals nothing over it", async () => {
    // The page example the Agent copies for live rows: an amount the reader isn't cleared for is
    // in the row's `redactions`, not its `properties`. Reproduce by computing collections-desk's
    // outstanding amount as `(amount ?? 0) - (paid ?? 0)` for every row again: the tile adds the
    // hidden amount as 0, and its row reads $0.
    const skill = BUILT_IN_SKILLS.find((candidate) => candidate.name === "sixb-artifacts")
    const html = String(
      skill?.files.find((file) => file.path === "examples/page/collections-desk/index.html")
        ?.contents
    )
    const script = /<script type="module">([\s\S]*)<\/script>/.exec(html)?.[1] ?? ""
    const page = fakePage()

    const invoice = (number: string, properties: Record<string, unknown>) => ({
      primaryId: number,
      objectTypeId: "Invoice",
      properties: { number, dueDate: "2026-09-01", paid: 0, ...properties },
    })
    const objects = [
      invoice("INV-1", { amount: 1000 }),
      { ...invoice("INV-2", {}), redactions: { amount: { reason: "missing_clearance" } } },
    ]
    const sixb = { query: async () => ({ kind: "objects", objects, total: 2, truncated: false }) }

    setSystemTime(new Date("2026-10-23T12:00:00.000Z"))
    const run = Object.getPrototypeOf(async () => {}).constructor("sixb", "document", script)
    await run(sixb, page.document)

    const money = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 0,
    })
    expect(page.byId("outstanding").textContent).toBe("Locked")
    expect(page.byId("outstanding-locked").textContent).toBe(
      "You don't have permission to see Amount"
    )
    expect(page.byId("rows").children.map((row) => row.children.at(-1)?.textContent)).toEqual([
      money.format(1000),
      "Locked",
    ])
    // What reads no amount still counts every row.
    expect(page.byId("count").textContent).toBe("2")
  })
})

/** Just enough of a document for the example's script: elements by id, and the age chips. */
function fakePage() {
  class Element {
    textContent = ""
    className = ""
    title = ""
    innerHTML = ""
    value = ""
    children: Element[] = []
    readonly classes = new Set<string>()
    readonly classList = {
      add: (name: string) => this.classes.add(name),
      remove: (name: string) => this.classes.delete(name),
      contains: (name: string) => this.classes.has(name),
      toggle: (name: string, on: boolean) =>
        on ? this.classes.add(name) : this.classes.delete(name),
    }
    append(child: Element) {
      this.children.push(child)
    }
    replaceChildren(...children: Element[]) {
      this.children = children
    }
    addEventListener() {}
  }

  const elements = new Map<string, Element>()
  const byId = (id: string) => {
    const known = elements.get(id) ?? new Element()
    elements.set(id, known)
    return known
  }
  const chip = Object.assign(new Element(), { value: "0" })
  const document = {
    querySelector: (selector: string) =>
      selector.startsWith("#") ? byId(selector.slice(1)) : chip,
    querySelectorAll: () => [chip],
    createElement: () => new Element(),
  }
  return { document, byId }
}

describe("materializeThreadArtifacts", () => {
  test("installs the thread's latest versions, newest first, within the byte budget", async () => {
    // Reproduce the pins by listing them for open versions too: the Agent's reply then pins
    // content its next update replaces.
    const freeze = (artifactId: string) =>
      storage.artifacts.freeze({ projectId, artifactId, frozenAt: new Date(), frozenBy: owner })
    write("a/document.md", "# First\n\nOne.\n")
    write("b/document.md", "# Second\n\nTwo.\n")
    const first = (await publish({ path: "a", kind: "document", title: "First" })) as {
      artifactId: string
    }
    // The user creates version 1; the update opens version 2.
    await freeze(first.artifactId)
    write("a/document.md", "# First\n\nOne, revised.\n")
    await publishVersion({ id: first.artifactId, path: "a", title: "First" })
    const second = (await publish({ path: "b", kind: "document", title: "Second" })) as {
      artifactId: string
    }
    await freeze(second.artifactId)

    const installed = await install()

    expect(JSON.parse(installed.manifestJson)).toEqual({
      artifacts: [
        {
          id: second.artifactId,
          kind: "document",
          title: "Second",
          version: 1,
          revision: 2,
          open: false,
          // Ready to copy: the Agent never works out a heading's slug.
          address: `artifact:${second.artifactId}`,
          pinned: `artifact:${second.artifactId}@1`,
          parts: [
            {
              address: `artifact:${second.artifactId}#second`,
              pinned: `artifact:${second.artifactId}@1#second`,
              name: "Second",
            },
          ],
          directory: `.sixb/agent/artifacts/${second.artifactId}`,
          files: ["document.md"],
        },
        {
          id: first.artifactId,
          kind: "document",
          title: "First",
          version: 2,
          revision: 3,
          open: true,
          address: `artifact:${first.artifactId}`,
          parts: [{ address: `artifact:${first.artifactId}#first`, name: "First" }],
          directory: `.sixb/agent/artifacts/${first.artifactId}`,
          files: ["document.md"],
        },
      ],
    })
    expect(
      installed.files.map((file) => [
        file.path,
        new TextDecoder().decode(file.contents as Uint8Array),
      ])
    ).toEqual([
      [`.sixb/agent/artifacts/${second.artifactId}/document.md`, "# Second\n\nTwo.\n"],
      [`.sixb/agent/artifacts/${first.artifactId}/document.md`, "# First\n\nOne, revised.\n"],
    ])

    // Past the budget, an older artifact is listed without its files.
    const bounded = await install({ maxBytes: "# Second\n\nTwo.\n".length })
    expect(JSON.parse(bounded.manifestJson).artifacts[1]).toEqual({
      id: first.artifactId,
      kind: "document",
      title: "First",
      version: 2,
      revision: 3,
      open: true,
      address: `artifact:${first.artifactId}`,
      parts: [{ address: `artifact:${first.artifactId}#first`, name: "First" }],
      files: ["document.md"],
    })
    expect(bounded.files).toHaveLength(1)

    const elsewhere = await materializeThreadArtifacts({
      threadId: "thr_other",
      artifacts: runArtifactsFor({ run: await startRun("thr_other", owner) }),
      blobStorage,
      directory: ".sixb/agent/artifacts",
      manifestPath: ".sixb/agent/context/artifacts.json",
    })
    expect(JSON.parse(elsewhere.manifestJson)).toEqual({ artifacts: [] })
  })

  test("marks an artifact a person edited after the Agent published it", async () => {
    write("a/document.md", "# Plan\n\nDraft.\n")
    const { artifactId } = (await publish({ path: "a", kind: "document", title: "Plan" })) as {
      artifactId: string
    }
    expect(JSON.parse((await install()).manifestJson).artifacts[0]).not.toHaveProperty("edited")

    // The person saves in the app: no thread origin.
    const first = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
    if (!first) throw new Error("Version 1 was not stored.")
    const {
      projectId: _project,
      artifactId: _artifact,
      version: _version,
      revision: _revision,
      origin: _origin,
      createdAt: _created,
      ...content
    } = first
    await storage.artifacts.publish({
      projectId,
      artifactId,
      kind: "document",
      version: { ...content, updatedAt: new Date() },
      baseRevision: 1,
    })
    // Reproduce by marking every entry: the Agent's own writes read as edited too.
    expect(JSON.parse((await install()).manifestJson).artifacts[0]).toMatchObject({
      version: 1,
      revision: 2,
      edited: true,
    })
  })

  test("marks an artifact anyone with a link may view, and keeps it marked as the Agent updates it", async () => {
    // Reproduce by dropping `linked` from materializeThreadArtifacts: the entry says nothing. Drop
    // what #replace keeps of it, and the Agent's update unmarks it.
    write("a/document.md", "# Plan\n\nDraft.\n")
    const { artifactId } = (await publish({ path: "a", kind: "document", title: "Plan" })) as {
      artifactId: string
    }
    expect(JSON.parse((await install()).manifestJson).artifacts[0]).not.toHaveProperty("linked")

    // A link holds while its owner is a member of the project.
    await storage.auth.users.create({ projectId, id: owner.id, email: "owner@example.com" })
    await readerFor(owner).links.create(artifactId)
    const installed = install()
    expect(JSON.parse((await installed).manifestJson).artifacts[0]).toMatchObject({ linked: true })
    expect(await openArtifact(artifactId, { installed })).toMatchObject({ linked: true })

    write("a/document.md", "# Plan\n\nRevised.\n")
    await publishVersion({ id: artifactId, path: "a", title: "Plan" }, { installed })
    expect(JSON.parse((await installed).manifestJson).artifacts[0]).toMatchObject({
      revision: 2,
      linked: true,
    })
  })

  test("marks an artifact another conversation published after this one as edited too", async () => {
    // `edited` means "published outside this conversation", which is what the skill tells the
    // Agent. Reproduce by marking only versions without an origin: this one reads as unchanged.
    write("a/document.md", "# Plan\n\nDraft.\n")
    const { artifactId } = (await publish({ path: "a", kind: "document", title: "Plan" })) as {
      artifactId: string
    }

    await publishElsewhere(artifactId, "# Plan\n\nRevised elsewhere.\n", {
      threadId: "thr_other",
      runId: "run_other",
    })

    expect(JSON.parse((await install()).manifestJson).artifacts[0]).toMatchObject({
      version: 1,
      revision: 2,
      edited: true,
    })
  })

  test("lists a deck's slides with their addresses", async () => {
    write(
      "deck/index.html",
      '<!doctype html><html><head><title>Q3</title></head><body><section class="slide"><h1>Q3 review</h1></section><section class="slide"><p>No heading</p></section></body></html>'
    )
    const { artifactId } = (await publish({ path: "deck", kind: "slides", title: "Q3" })) as {
      artifactId: string
    }
    // Pinned too once the user created the version.
    await storage.artifacts.freeze({ projectId, artifactId, frozenAt: new Date(), frozenBy: owner })
    expect(JSON.parse((await install()).manifestJson).artifacts[0].parts).toEqual([
      {
        address: `artifact:${artifactId}#1`,
        pinned: `artifact:${artifactId}@1#1`,
        name: "Slide 1: Q3 review",
      },
      {
        address: `artifact:${artifactId}#2`,
        pinned: `artifact:${artifactId}@1#2`,
        name: "Slide 2",
      },
    ])
  })

  test("lists an artifact whose files cannot be read without them, and installs the rest", async () => {
    write("a/document.md", "# First\n\nOne.\n")
    write("b/document.md", "# Second\n\nTwo.\n")
    const first = (await publish({ path: "a", kind: "document", title: "First" })) as {
      artifactId: string
    }
    const second = (await publish({ path: "b", kind: "document", title: "Second" })) as {
      artifactId: string
    }
    const unreadable = (await storage.artifacts.getVersion({
      projectId,
      artifactId: first.artifactId,
      version: 1,
    }))!.files[0]!.file.blobId
    const open = blobStorage.open.bind(blobStorage)
    blobStorage.open = async (blobId) => {
      if (blobId === unreadable) throw new Error("the blob is gone")
      return open(blobId)
    }
    // One lost blob would otherwise fail every later run of the thread as its sandbox starts.
    // Reproduce by letting the read throw out of materializeThreadArtifacts.
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const installed = await install()
      const entries = JSON.parse(installed.manifestJson).artifacts
      expect(entries.map((entry: { directory?: string }) => entry.directory)).toEqual([
        `.sixb/agent/artifacts/${second.artifactId}`,
        undefined,
      ])
      expect(installed.files.map((file) => file.path)).toEqual([
        `.sixb/agent/artifacts/${second.artifactId}/document.md`,
      ])
      expect(String(warn.mock.calls[0]?.[0])).toStartWith(
        `[SixbAgent] Could not install revision 1 of artifact '${first.artifactId}'`
      )
    } finally {
      warn.mockRestore()
    }
  })

  // Reproduce the first row by dropping readBlob's abort listener, and the second by dropping its
  // check for a cancel that came before that listener: either way the install waits on the blob.
  test.each([
    { when: "while the blob downloads", on: "pull" },
    { when: "after the blob opens, before the install listens", on: "getReader" },
  ] as const)("stops downloading when the run is cancelled $when", async ({ on }) => {
    write("a/document.md", "# First\n\nOne.\n")
    await publish({ path: "a", kind: "document", title: "First" })
    const cancel = new AbortController()
    const cancelRun = () => cancel.abort(new Error("cancelled"))
    blobStorage.open = async () => {
      // A blob that never finishes arriving, as a stalled download does. It is pulled once read.
      const stalled = new ReadableStream<Uint8Array>(
        {
          pull: () => {
            if (on === "pull") cancelRun()
            return new Promise(() => {})
          },
        },
        { highWaterMark: 0 }
      )
      if (on === "getReader") {
        const getReader = stalled.getReader.bind(stalled)
        Object.defineProperty(stalled, "getReader", {
          value: () => {
            cancelRun()
            return getReader()
          },
        })
      }
      return stalled
    }
    const installing = materializeThreadArtifacts({
      threadId: run.threadId,
      artifacts: runArtifactsFor(),
      blobStorage,
      directory: ".sixb/agent/artifacts",
      manifestPath: ".sixb/agent/context/artifacts.json",
      signal: cancel.signal,
    })
    let bound: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      installing.catch((error: unknown) => error),
      new Promise((resolve) => {
        bound = setTimeout(resolve, 1_000, "still downloading")
      }),
    ]).finally(() => clearTimeout(bound))
    expect(outcome).toEqual(new Error("cancelled"))
  })
})

describe("a version's queries", () => {
  /** Every invoice, without the amount the requester is not cleared to read. */
  const invoiceIds =
    '{"kind":"project","input":{"kind":"start","objectTypeId":"Invoice"},"properties":["id"]}'

  // Guard proof: drop `checkQuery: artifactQueryChecker(input.reader)` from the tool's publish; the
  // second version is then refused too, as a query nothing checks.
  test("are checked as the requester, who must be able to run each one", async () => {
    write("work/overdue/index.html", "<!doctype html><title>Overdue</title><p>Overdue</p>")
    write("work/overdue/queries/invoices.json", invoiceIds)
    const request = { path: "work/overdue", kind: "page", title: "Overdue" }

    const refused = await publish(request).catch((error: unknown) => error)
    expect(tools().create.errorText(refused)).toContain(
      "queries/invoices.json: Principal 'usr_owner' is not allowed to view object type 'Invoice'."
    )

    expect(
      await publish(request, { grants: { "view:object": new Set(["Invoice"]) } })
    ).toMatchObject({ version: 1 })
  })

  // Guard proof: drop the assertReturnsReadable call from createArtifactQueryChecker; the first
  // version then publishes with the amounts its requester is not cleared to read.
  test("return only what the requester can read", async () => {
    write("work/overdue/index.html", "<!doctype html><title>Overdue</title><p>Overdue</p>")
    write("work/overdue/queries/invoices.json", '{"kind":"start","objectTypeId":"Invoice"}')
    const request = { path: "work/overdue", kind: "page", title: "Overdue" }
    const grants = { "view:object": new Set(["Invoice"]) }

    const refused = await publish(request, { grants }).catch((error: unknown) => error)
    expect(tools().create.errorText(refused)).toContain(
      `queries/invoices.json: $: returns 'amount' on 'Invoice', which you are not cleared to read: add a "project" node that lists only the properties you can read.`
    )

    write("work/overdue/queries/invoices.json", invoiceIds)
    expect(await publish(request, { grants })).toMatchObject({ version: 1 })
  })

  // Guard proof: leave `queries/` out of listSources' files; the sheet is then refused, as its
  // query is not in the version.
  test("publish with the live sheet that reads one, which the manifest names", async () => {
    write(
      "work/overdue/workbook.json",
      JSON.stringify({
        sheets: [
          {
            name: "Overdue",
            query: "overdue",
            columns: { Invoice: { from: "number" }, Customer: { from: "customer.name" } },
          },
        ],
      })
    )
    write(
      "work/overdue/queries/overdue.json",
      JSON.stringify({
        kind: "expand",
        // Only what the requester can read: the invoices' amounts are marked.
        input: {
          kind: "project",
          input: { kind: "start", objectTypeId: "Invoice" },
          properties: ["number"],
        },
        expansions: [{ linkId: "customer", direction: "outgoing" }],
      })
    )

    const published = (await publish(
      { path: "work/overdue", kind: "sheet", title: "Overdue" },
      { grants: invoiceReader }
    )) as { artifactId: string }
    const version = await storage.artifacts.getVersion({
      projectId,
      artifactId: published.artifactId,
      version: 1,
    })
    expect(version?.files.map((file) => file.path).sort()).toEqual([
      "queries/overdue.json",
      "workbook.json",
    ])

    const [entry] = JSON.parse((await install()).manifestJson).artifacts
    expect(entry.parts[0].name).toBe(
      "Sheet Overdue: live rows of query overdue; columns Invoice, Customer"
    )
  })

  test("are run as the requester for the layout check, served as the API answers them", async () => {
    // The page reads the query route's JSON in the app, so the check serves that: rows with their
    // dates as ISO text. Reproduce by serving the rows as the reader returns them: each carries
    // what storage keeps beside it, its projectId and lastCommitId, which the route never sends.
    await createTestSixb(host).objects.upsert(Invoice.id, { id: "inv_1" })
    write("work/overdue/index.html", "<!doctype html><title>Overdue</title><p>Overdue</p>")
    write("work/overdue/queries/invoices.json", '{"kind":"start","objectTypeId":"Invoice"}')
    const grants = { "view:object": new Set(["Invoice"]) }

    // Cleared for the amounts the query returns, which publishing refuses otherwise.
    const published = (await publish(
      { path: "work/overdue", kind: "page", title: "Overdue" },
      { grants, clearances: new Set([financial.id]) }
    )) as { artifactId: string }

    const checks = `.sixb/agent/checks/${published.artifactId}-r1`
    expect(JSON.parse(read(`${checks}/queries.json`))).toEqual({ invoices: 200 })
    expect(JSON.parse(read(`${checks}/queries/invoices.json`))).toEqual({
      kind: "objects",
      objects: [
        {
          primaryId: "inv_1",
          objectTypeId: "Invoice",
          properties: { id: "inv_1" },
          createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
          updatedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
        },
      ],
      total: 1,
      truncated: false,
      resultObjectTypeIds: ["Invoice"],
      readObjectTypeIds: ["Invoice"],
      // What a live view types its columns by, as the requester may view the ontology.
      schema: {
        properties: {
          id: { type: "string" },
          number: { type: "string" },
          status: { type: "string" },
          dueDate: { type: "date" },
          amount: { type: "double" },
          paid: { type: "double" },
        },
        links: {},
      },
    })
  })

  test("that fail for the requester are a warning, and the version stays published", async () => {
    // Publishing checked the query as the requester, but their rights can change before the
    // check runs it. Reproduce by letting the query's error out of checkedQueries: the publish
    // fails, though the version exists, and the Agent publishes it again.
    write("work/overdue/index.html", "<!doctype html><title>Overdue</title><p>Overdue</p>")
    write("work/overdue/queries/invoices.json", invoiceIds)
    const revoked = new AuthorizationError(
      "view:object:Invoice",
      "Principal 'usr_owner' is not allowed to view object type 'Invoice'."
    )

    const published = (await publish(
      { path: "work/overdue", kind: "page", title: "Overdue" },
      {
        grants: { "view:object": new Set(["Invoice"]) },
        reader: (reader) => {
          spyOn(reader, "query").mockRejectedValue(revoked)
        },
      }
    )) as { artifactId: string; version: number; warnings: unknown[] }

    expect(published.version).toBe(1)
    expect(published.warnings).toEqual([
      {
        code: "query_failed",
        message:
          "Query 'invoices' failed when the check ran it as you: Principal 'usr_owner' is not allowed to view object type 'Invoice'. The page was checked with sixb.query(\"invoices\") rejecting, as it does for every reader it fails for.",
      },
    ])

    const checks = `.sixb/agent/checks/${published.artifactId}-r1`
    expect(JSON.parse(read(`${checks}/queries.json`))).toEqual({ invoices: 409 })
    expect(JSON.parse(read(`${checks}/queries/invoices.json`))).toEqual({
      error: "Principal 'usr_owner' is not allowed to view object type 'Invoice'.",
    })
  })
})

describe("a video", () => {
  const scene = (id: string, body = "") =>
    `<template><div data-composition-id="${id}" data-width="1280" data-height="720">${body}</div></template>`
  const film = (demo = 3) =>
    `<div data-composition-id="main" data-width="1280" data-height="720">
      <div data-composition-id="intro" data-composition-src="scenes/intro.html" data-start="0" data-duration="2" data-label="Opening"></div>
      <div data-composition-id="demo" data-composition-src="scenes/demo.html" data-start="intro" data-duration="${demo}"></div>
    </div>`
  const clip = '<video src="media/clip.mp4" muted></video>'

  /** A film whose demo plays a clip: its index, its scenes, its footage and its logo. */
  function writeFilm(folder: string, demo = scene("demo", clip)) {
    write(`${folder}/index.html`, film())
    write(`${folder}/scenes/intro.html`, scene("intro", '<img src="media/logo.svg" alt="">'))
    write(`${folder}/scenes/demo.html`, demo)
    write(`${folder}/media/logo.svg`, "<svg xmlns='http://www.w3.org/2000/svg'/>")
    write(`${folder}/media/clip.mp4`, "the footage")
  }

  /** What is derived of a file: its probe, proxy, cuts and transcript ready. */
  async function derive(digest: string) {
    const transcript = new TextEncoder().encode(
      JSON.stringify({ text: "Hello there", words: [{ text: "Hello", startMs: 0, endMs: 400 }] })
    )
    const stored = await blobStorage.put({
      body: transcript,
      expectedSizeBytes: transcript.byteLength,
    })
    await storage.artifacts.putMedia({
      projectId,
      digest,
      parts: {
        probe: {
          status: "ready",
          durationMs: 12_000,
          container: "mov,mp4,m4a,3gp,3g2,mj2",
          video: { codec: "h264", width: 1920, height: 1080, rotation: 0, fps: 30 },
          audio: { codec: "aac" },
        },
        proxy: { status: "ready", file: stored },
        poster: { status: "pending" },
        filmstrip: { status: "failed", reason: "FFmpeg stopped." },
        waveform: { status: "pending" },
        cuts: { status: "ready", atMs: [4_200, 8_000] },
        transcript: { status: "ready", file: stored },
      },
      attempts: 1,
      updatedAt: new Date(),
    })
  }

  /** A video's check as HyperFrames runs it: a finding, and each instant snapshotted. */
  const videoCheck: Check = (output) => {
    const instants = JSON.parse(readFileSync(join(output, "instants.json"), "utf8")) as {
      at: number
    }[]
    mkdirSync(join(output, "frames"), { recursive: true })
    writeFileSync(join(output, "frames", "contact-sheet.jpg"), "the sheet")
    return {
      layout: "video",
      findings: [
        {
          pass: "layout",
          code: "canvas_overflow",
          severity: "warning",
          message: "Text extends outside the composition canvas.",
          text: "Ship faster",
          time: 2.4,
          fixHint: "Move the text inward, or reduce its size.",
        },
        { pass: "audio", code: "audio_none", severity: "info", message: "The film has no sound." },
      ],
      sheets: [join(output, "frames", "contact-sheet.jpg")],
      frames: instants.map(({ at: time }, index) => ({
        path: join(output, "frames", `frame-${String(index).padStart(2, "0")}-at-${time}s.png`),
        time,
      })),
      missing: [],
    }
  }

  test("is published, checked on the files its export renders, and shown as a contact sheet", async () => {
    write("shot/a.png", "a picture")
    const shot = (await publish({ path: "shot/a.png", kind: "file", title: "Shot" })) as {
      artifactId: string
    }
    writeFilm("film")
    write(
      "film/scenes/intro.html",
      scene("intro", `<img src="artifact:${shot.artifactId}/a.png" alt="">`)
    )
    const published = (await publish(
      { path: "film", kind: "video", title: "Launch film" },
      { check: videoCheck }
    )) as { artifactId: string; layoutCheck: { frames: unknown[] } }

    const checks = join(root, `.sixb/agent/checks/${published.artifactId}-r1`)
    // Its HTML as a frame serves it, an address pointed at the file it lends, fetched as the
    // export fetches it; every other file linked from where the Agent wrote it.
    // Guard proof: give checkVideo no lent files or targets (publish-tool.ts); the picture from
    // the other artifact is dropped from the check's frames, which the export shows.
    const intro = read(`.sixb/agent/checks/${published.artifactId}-r1/project/scenes/intro.html`)
    expect(intro).not.toContain("artifact:")
    expect(intro).toContain(`__sixb/ref/${shot.artifactId}@latest/a.png`)
    expect(JSON.parse(readFileSync(join(checks, "fetches.json"), "utf8"))).toEqual([
      {
        path: `__sixb/ref/${shot.artifactId}@latest/a.png`,
        args: ["files", "download", "artifact", shot.artifactId, "1", "--path", "a.png"],
      },
    ])
    expect(JSON.parse(readFileSync(join(checks, "links.json"), "utf8"))).toEqual({
      "media/clip.mp4": join(root, "film/media/clip.mp4"),
      "media/logo.svg": join(root, "film/media/logo.svg"),
    })
    // The first frame, then each scene 0.4 s in, at its middle and at its end, with the scenes
    // playing at each, whose media the check looks at.
    expect(JSON.parse(readFileSync(join(checks, "instants.json"), "utf8"))).toEqual(
      [0, 0.4, 1, 1.8, 2.4, 3.5, 4.75].map((at) => ({ at, scenes: [at < 2 ? "intro" : "demo"] }))
    )
    expect(published.layoutCheck.frames).toHaveLength(7)

    const { create } = tools()
    const summary = create.toModelOutput?.(published as unknown as JsonValue, context)
    const text = summary && "value" in summary ? String(summary.value) : ""
    expect(text).toContain(
      `Warning (demo): At 2.4 s, in scene 'demo': Text extends outside the composition canvas. (“Ship faster”) Move the text inward, or reduce its size.`
    )
    expect(text).not.toContain("The film has no sound")
    expect(text).toContain(
      `Its contact sheet is .sixb/agent/checks/${published.artifactId}-r1/frames/contact-sheet.jpg (1–4 intro, 5–7 demo): 7 frames`
    )
    expect(text).not.toContain("slide")
  })

  // Guard proof: put back craftWarnings in checkVideo's warnings (video-check.ts at 6f2cceabc); it
  // then tells the Agent to cut a minute-long film, lengthen its flash, shorten its end card, and
  // fill a frame left dark, all of them the person's and the project's choices.
  test("reports no choice of length, pacing or emptiness as a warning", async () => {
    write(
      "film/index.html",
      `<div data-composition-id="main" data-width="1280" data-height="720">
        <div data-composition-id="intro" data-composition-src="scenes/intro.html" data-start="0" data-duration="0.6"></div>
        <div data-composition-id="demo" data-composition-src="scenes/demo.html" data-start="intro" data-duration="53.4"></div>
        <div data-composition-id="outro" data-composition-src="scenes/outro.html" data-start="demo" data-duration="6"></div>
      </div>`
    )
    for (const id of ["intro", "demo", "outro"]) write(`film/scenes/${id}.html`, scene(id))

    // What the check measured before: a frame with next to nothing on it.
    const dark: Check = (output) => {
      const report = videoCheck(output) as { frames: Record<string, unknown>[] }
      return { ...report, frames: report.frames.map((frame) => ({ ...frame, ink: 0.001 })) }
    }
    const published = (await publish(
      { path: "film", kind: "video", title: "Long film" },
      { check: dark }
    )) as { warnings: { code: string }[] }

    expect(published.warnings.map((warning) => warning.code)).toEqual(["video_canvas_overflow"])
  })

  // Guard proof: number the frames across sheets in videoShots (publish-tool.ts), as before; the
  // second sheet's legend then names frames 10 to 13, which no sheet shows.
  test("names the scenes of each contact sheet, as each numbers its frames from 1", async () => {
    const ids = ["intro", "demo", "detail", "outro"]
    write(
      "film/index.html",
      `<div data-composition-id="main" data-width="1280" data-height="720">${ids
        .map(
          (id, index) =>
            `<div data-composition-id="${id}" data-composition-src="scenes/${id}.html" data-start="${index * 2}" data-duration="2"></div>`
        )
        .join("")}</div>`
    )
    for (const id of ids) write(`film/scenes/${id}.html`, scene(id, "<h1>A line</h1>"))

    // HyperFrames pages its sheet by nine frames.
    const paged: Check = (output) => {
      const report = videoCheck(output)
      writeFileSync(join(output, "frames", "contact-sheet-2.jpg"), "the second sheet")
      const sheets = ["contact-sheet-1.jpg", "contact-sheet-2.jpg"]
      return { ...report, sheets: sheets.map((sheet) => join(output, "frames", sheet)) }
    }
    const published = (await publish(
      { path: "film", kind: "video", title: "Launch film" },
      { check: paged }
    )) as { artifactId: string }

    const { create } = tools()
    const summary = create.toModelOutput?.(published as unknown as JsonValue, context)
    const text = summary && "value" in summary ? String(summary.value) : ""
    const frames = `.sixb/agent/checks/${published.artifactId}-r1/frames`
    expect(text).toContain(
      `Its contact sheets are ${frames}/contact-sheet-1.jpg (1–4 intro, 5–7 demo, 8–9 detail); ${frames}/contact-sheet-2.jpg (1 detail, 2–4 outro): 13 frames`
    )
  })

  // Guard proof: install a video's recordings as any other file (remotePaths in materialize.ts
  // returning nothing); the copy then holds the footage, and no transcript or cuts beside it.
  test("is installed without its recordings, each listed with what is derived of it", async () => {
    writeFilm("film")
    const { artifactId } = (await publish({
      path: "film",
      kind: "video",
      title: "Launch film",
    })) as {
      artifactId: string
    }
    const version = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
    const footage = version?.files.find((file) => file.path === "media/clip.mp4")
    await derive(footage?.file.digest ?? "")

    const installed = await install()
    const [entry] = JSON.parse(installed.manifestJson).artifacts
    const directory = `.sixb/agent/artifacts/${artifactId}`
    expect(entry.parts).toEqual([
      { address: `artifact:${artifactId}#intro`, name: "Scene intro, 0s to 2s: Opening" },
      { address: `artifact:${artifactId}#demo`, name: "Scene demo, 2s to 5s" },
    ])
    expect(entry.media).toEqual([
      {
        path: "media/clip.mp4",
        sizeBytes: "the footage".length,
        durationMs: 12_000,
        video: { width: 1920, height: 1080, fps: 30 },
        audio: true,
        transcript: `${directory}/.derived/media/clip.mp4/transcript.json`,
        cuts: `${directory}/.derived/media/clip.mp4/cuts.json`,
        parts: {
          probe: "ready",
          proxy: "ready",
          poster: "pending",
          filmstrip: "failed: FFmpeg stopped.",
          waveform: "pending",
          cuts: "ready",
          transcript: "ready",
        },
      },
    ])

    const paths = installed.files.map((file) => file.path).sort()
    expect(paths).toEqual([
      `${directory}/.derived/media/clip.mp4/cuts.json`,
      `${directory}/.derived/media/clip.mp4/transcript.json`,
      `${directory}/index.html`,
      `${directory}/media/logo.svg`,
      `${directory}/scenes/demo.html`,
      `${directory}/scenes/intro.html`,
    ])
    const written = (path: string) =>
      new TextDecoder().decode(
        installed.files.find((file) => file.path === `${directory}/${path}`)?.contents as Uint8Array
      )
    expect(JSON.parse(written(".derived/media/clip.mp4/cuts.json"))).toEqual({
      atMs: [4_200, 8_000],
    })
    expect(JSON.parse(written(".derived/media/clip.mp4/transcript.json")).text).toBe("Hello there")
  })

  test("counts only what its copy holds against the install budget", async () => {
    writeFilm("film")
    write("film/media/clip.mp4", "f".repeat(64 * 1024))
    await publish({ path: "film", kind: "video", title: "Launch film" })

    const installed = await install({ maxBytes: 16 * 1024 })
    expect(JSON.parse(installed.manifestJson).artifacts[0].directory).toBeDefined()
  })

  // Guard proof: drop keptRecordings from publish (publish-tool.ts); the update from the copy then
  // plays a file it does not hold, and publishing refuses it.
  test("updated from its copy, keeps the recordings its scenes still play, fetched for its check", async () => {
    writeFilm("film")
    const { artifactId } = (await publish({
      path: "film",
      kind: "video",
      title: "Launch film",
    })) as {
      artifactId: string
    }
    const first = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
    const footage = first?.files.find((file) => file.path === "media/clip.mp4")
    await derive(footage?.file.digest ?? "")

    // A later turn edits the copy, which holds no footage.
    const installed = install()
    const copy = `.sixb/agent/artifacts/${artifactId}`
    for (const file of (await installed).files)
      write(file.path, new TextDecoder().decode(file.contents as Uint8Array))
    rmSync(join(root, "film"), { recursive: true })
    write(`${copy}/index.html`, film(4))

    const updated = (await publishVersion(
      { id: artifactId, path: copy, title: "Launch film" },
      { installed, check: videoCheck }
    )) as { revision: number }
    const second = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
    expect(second?.files.find((file) => file.path === "media/clip.mp4")?.file).toEqual(
      footage?.file
    )
    expect(existsSync(join(root, copy, "media/clip.mp4"))).toBe(false)

    // The check fetches its proxy, as the export renders it from the original.
    const fetches = JSON.parse(
      read(`.sixb/agent/checks/${artifactId}-r${updated.revision}/fetches.json`)
    )
    expect(fetches).toEqual([
      {
        path: "media/clip.mp4",
        args: [
          "artifacts",
          "media",
          artifactId,
          "--version",
          "1",
          "--path",
          "media/clip.mp4",
          "--part",
          "proxy",
        ],
      },
    ])

    // A scene that no longer plays it leaves it out.
    write(`${copy}/scenes/demo.html`, scene("demo", "<h1>Ship faster</h1>"))
    await publishVersion({ id: artifactId, path: copy, title: "Launch film" }, { installed })
    const third = await storage.artifacts.getVersion({ projectId, artifactId, version: 1 })
    expect(third?.files.map((file) => file.path).sort()).toEqual([
      "index.html",
      "media/logo.svg",
      "scenes/demo.html",
      "scenes/intro.html",
    ])
  })

  // Guard proof: upload every large file again (drop storedAlready from publish, publish-tool.ts);
  // the update from the same folder then posts the recording a second time.
  test("never uploads again a recording the version holds, while its folder keeps it", async () => {
    writeFilm("film")
    const recording = new Uint8Array(9 * 1024 * 1024).map((_, index) => index % 251)
    writeFileSync(join(root, "film/media/clip.mp4"), recording)
    const api = startSandboxApi()
    try {
      const env = await installSandboxCli(api.baseUrl)
      const installed = install()
      const { artifactId } = (await publish(
        { path: "film", kind: "video", title: "Launch film" },
        { installed, env }
      )) as { artifactId: string }
      expect(api.requests).toEqual(["POST /api/files"])
      const clip = async () =>
        (await storage.artifacts.getVersion({ projectId, artifactId, version: 1 }))?.files.find(
          (file) => file.path === "media/clip.mp4"
        )?.file
      const footage = await clip()

      write("film/scenes/intro.html", scene("intro", "<h1>Ship faster</h1>"))
      await publishVersion(
        { id: artifactId, path: "film", title: "Launch film" },
        { installed, env }
      )

      expect(api.requests).toEqual(["POST /api/files"])
      expect(await clip()).toEqual(footage)

      // Other bytes at its path are another recording.
      recording[0] = 7
      writeFileSync(join(root, "film/media/clip.mp4"), recording)
      await publishVersion(
        { id: artifactId, path: "film", title: "Launch film" },
        { installed, env }
      )

      expect(api.requests).toEqual(["POST /api/files", "POST /api/files"])
      expect((await clip())?.digest).not.toBe(footage?.digest)
    } finally {
      api.close()
    }
  })

  /** The conversation's attachments as a run lists them: a user's message in `threadId`. */
  async function attachmentsOf(threadId: string, messageId: string, file: FileRef) {
    const message: AgentMessageRecord = {
      id: messageId,
      projectId,
      threadId,
      runId: null,
      role: "user",
      seq: 1,
      parts: [
        { type: "text", text: "Here is the talk." },
        { type: "file", fileRef: file },
      ],
      contentVersion: 2,
      createdAt: new Date(0),
    }
    const { entries } = await prepareAgentAttachments({
      projectId,
      threadId,
      messages: [message],
      blobStorage,
      apiBaseUrl: "http://sixb.test",
      contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
      inlineImages: false,
    })
    return entries
  }

  /** A user's recording, stored as they attached it. */
  function talk(contents = "the talk") {
    const body = new TextEncoder().encode(contents)
    return blobStorage.put({ body, fileName: "IMG_0042.MOV", mediaType: "video/quicktime" })
  }

  /** A film whose demo plays the user's talk, which its folder does not hold. */
  function writeTalkFilm(folder: string) {
    writeFilm(folder, scene("demo", '<video src="media/talk.mov" muted></video>'))
    rmSync(join(root, folder, "media/clip.mp4"))
  }

  // Guard proof: leave the attachments out of the version (attachedFiles in publish-tool.ts); its
  // demo then plays a file it does not hold, and publishing refuses it. Warn only of what the
  // sandbox reports missing (checkVideo, video-check.ts), and the first check goes without the
  // recording silently.
  test("holds an attachment as it is stored, never reading it, and keeps it on later updates", async () => {
    const recording = await talk()
    const attachments = await attachmentsOf(run.threadId, "msg_talk", recording)
    writeTalkFilm("film")
    // Neither the tool nor the install reads the recording's bytes.
    const refusing = refusingToOpen([recording.blobId])
    const installed = install({ blobStorage: refusing })

    const published = (await publish(
      {
        path: "film",
        kind: "video",
        title: "Talk",
        attachments: [{ path: "media/talk.mov", key: attachments[0]?.key }],
      },
      { installed, blobStorage: refusing, attachments, check: videoCheck }
    )) as { artifactId: string; warnings: unknown[] }
    const { artifactId } = published
    const held = async () =>
      (await storage.artifacts.getVersion({ projectId, artifactId, version: 1 }))?.files.find(
        (file) => file.path === "media/talk.mov"
      )?.file

    expect(await held()).toEqual(recording)
    expect(existsSync(join(root, "film/media/talk.mov"))).toBe(false)
    // It has no proxy yet: the check says it went without it.
    expect(published.warnings).toContainEqual({
      code: "video_unchecked_media",
      message: expect.stringMatching(
        /^media\/talk\.mov was not checked, and its frames show without it: it has no proxy: [^.]+\.$/
      ),
    })

    // An update from the folder keeps it, and the check fetches its proxy once it is ready.
    await derive(recording.digest)
    write("film/index.html", film(4))
    const updated = (await publishVersion(
      { id: artifactId, path: "film", title: "Talk" },
      { installed, blobStorage: refusing, check: videoCheck }
    )) as { revision: number }

    expect(await held()).toEqual(recording)
    const fetches = JSON.parse(
      read(`.sixb/agent/checks/${artifactId}-r${updated.revision}/fetches.json`)
    )
    expect(fetches).toEqual([
      {
        path: "media/talk.mov",
        args: [
          "artifacts",
          "media",
          artifactId,
          "--version",
          "1",
          "--path",
          "media/talk.mov",
          "--part",
          "proxy",
        ],
      },
    ])
  })

  /** Why publishing the talk film with this attachment key is refused. */
  async function attachmentRefusal(
    key: string,
    attachments: Awaited<ReturnType<typeof attachmentsOf>>
  ): Promise<string> {
    writeTalkFilm("film")
    const { create } = tools({ attachments })
    const input = {
      path: "film",
      kind: "video",
      title: "Talk",
      attachments: [{ path: "media/talk.mov", key }],
    }

    const error = await create.execute(create.parseInput(input), context).catch((each) => each)
    expect(error).toBeInstanceOf(AgentToolPublicError)
    expect((await storage.artifacts.list({ projectId })).artifacts).toEqual([])
    return create.errorText(error)
  }

  // Guard proof: drop the refusal of a key the run does not list (attachedFiles in
  // publish-tool.ts); the publish then fails reading a file of nothing, which the Agent cannot act
  // on.
  test("refuses an attachment key the conversation does not list, saying where keys are", async () => {
    const attachments = await attachmentsOf(run.threadId, "msg_talk", await talk())

    expect(await attachmentRefusal("msg_nope:1", attachments)).toBe(
      "[SixbAgent] publish_artifact refused: 'msg_nope:1' is not an attachment of this conversation: pass a key $SIXB_ATTACHMENTS lists."
    )
  })

  test("refuses another conversation's attachment", async () => {
    await startRun("thr_2", owner)
    const ours = await attachmentsOf(run.threadId, "msg_talk", await talk())
    const theirs = await attachmentsOf("thr_2", "msg_theirs", await talk("their talk"))
    const key = theirs[0]?.key ?? ""

    expect(key).not.toBe(ours[0]?.key)
    expect(await attachmentRefusal(key, ours)).toContain(`'${key}' is not an attachment`)
  })
})
