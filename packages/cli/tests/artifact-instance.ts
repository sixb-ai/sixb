import { spyOn } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  defineGroup,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { createAccessTokenCredential } from "@sixb/core/internal/auth"
import { SixbServer } from "@sixb/server"
import type { ApiClient } from "../src/api-client"
import { artifacts } from "../src/commands/artifacts"
import { createInstanceApiClient } from "../src/run"

// The real API over HTTP, for the artifact commands to publish to: what they send is what it takes.

const PROJECT_ID = "cli-artifact-tests"

/** What a command prints, read loosely: a test says what it expects of it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test names the fields it reads.
type PrintedJson = Record<string, any>

export interface ArtifactInstance {
  readonly host: SixbHost
  /** A client signed in as Ava. */
  readonly api: ApiClient
  /** What signs a command in its own process in as Ava. */
  readonly env: Readonly<Record<string, string>>
  /** Runs `sixb artifacts …` and returns the JSON it printed. */
  run(...args: string[]): Promise<PrintedJson>
  /** What the last command wrote to stderr. */
  stderr(): string
  stop(): Promise<void>
}

const members = defineGroup("members")

type HostOptions = ConstructorParameters<typeof SixbHost>[0]

/** Starts an instance with these object types, and what its members, Ava among them, may do. */
export async function startArtifactInstance(
  options: {
    readonly ontology?: HostOptions["ontology"]
    readonly grants?: Parameters<typeof defineRole>[1]["grants"]
  } = {}
): Promise<ArtifactInstance> {
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: PROJECT_ID,
    ontology: options.ontology ?? [],
    groups: [members],
    roles: options.grants
      ? [defineRole("member", { grantedTo: [members], grants: options.grants })]
      : [],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    auth: { id: "test", kind: "dev" as const },
  })
  const server = new SixbServer({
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
  await storage.auth.groupMemberships.upsert({
    projectId: PROJECT_ID,
    userId: "usr_ava",
    groupId: members.id,
    source: "manual",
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
  const baseUrl = `http://127.0.0.1:${server.getPort()}`
  const token = credential.tokenValue
  const api = createInstanceApiClient({ baseUrl, token })

  let written = ""
  return {
    host,
    api,
    env: { SIXB_API_URL: baseUrl, SIXB_API_TOKEN: token },
    stderr: () => written,
    async run(...args) {
      const stdout = spyOn(process.stdout, "write").mockImplementation(() => true)
      const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
      try {
        await artifacts(api, args)
        return JSON.parse(stdout.mock.calls.map(([chunk]) => String(chunk)).join(""))
      } finally {
        written = stderr.mock.calls.map(([chunk]) => String(chunk)).join("")
        stdout.mockRestore()
        stderr.mockRestore()
      }
    },
    stop: async () => void (await server.stop()),
  }
}

/** Writes a folder with these files under `root`, and returns its path. */
export async function folderOf(
  root: string,
  name: string,
  files: Readonly<Record<string, string>>
): Promise<string> {
  const folder = join(root, name)
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true })
    await writeFile(join(folder, path), text)
  }
  return folder
}
