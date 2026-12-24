import {
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  project,
  prop,
  type SixbHostOptions,
} from "@sixb/core"
import { createSessionCredential } from "@sixb/core/internal/auth"
import { BRANCH_KEY_HEADER, branchNamespaceName } from "@sixb/core/internal/branches"
import type { HostedBranchCopyRecord } from "@sixb/core/storage"
import { createSixbApi, SixbServer } from "../src/server"
import { branchable, hostOnBranch } from "./helpers"

// The shop a branch's handover is tested on, production's side and the branch's: Ada, a
// developer, signs into its branch `feature/invoices`. A branch's own side runs only in a process
// on the branch: `tests/on-branch/handover.branch.ts`, and `fixtures/branch-server.ts` for a
// branch production reaches over HTTP.

export const projectId = "shop"
export const KEY = "k".repeat(43)
export const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})
export const developers = defineGroup("developers")
export const roles = [
  defineRole("developers", {
    grantedTo: [developers],
    grants: [can.view(Order), can.manage(project.source)],
  }),
]
export const ada = {
  id: "usr_ada",
  email: "ada@shop.test",
  displayName: "Ada",
  groupIds: ["developers"],
}

export function options(storage: InMemoryStorage, overrides: Partial<SixbHostOptions> = {}) {
  return {
    id: projectId,
    ontology: [Order],
    groups: [developers],
    roles,
    auth: { id: "test", kind: "dev" as const },
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    ...overrides,
  }
}

/**
 * A branch production runs, in this process on it: opened on its own storage, with the key
 * production's requests carry.
 */
export async function branchApp(
  origin = "http://branch.localhost",
  overrides: Partial<SixbHostOptions> = {},
  allowedOrigins: readonly string[] = [origin]
) {
  const storage = new InMemoryStorage()
  const host = await hostOnBranch(
    options(branchable(new InMemoryStorage(), storage), {
      lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
      blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
      ...overrides,
    }),
    {
      key: KEY,
      origin,
      productionOrigin: "https://app.shop.test",
      takenAt: "2026-11-25T08:00:00.000Z",
    }
  )
  // Some tests start it: on a port of its own, on the address they read, never 3000 beside a
  // parallel file.
  const server = new SixbServer({
    host,
    port: 0,
    hostname: "127.0.0.1",
    quiet: true,
    browser: { publicOrigin: origin, allowedOrigins },
  })
  return { app: createSixbApi(server), server, storage, origin, host }
}

export async function prepare(app: ReturnType<typeof createSixbApi>, key = KEY, person = ada) {
  return app.fetch(
    new Request("http://branch.localhost/api/branch-handover", {
      method: "POST",
      headers: { "content-type": "application/json", [BRANCH_KEY_HEADER]: key },
      body: JSON.stringify(person),
    })
  )
}

/** The page production's link opens: it posts the code as it loads, and spends nothing itself. */
export async function linkPage(app: ReturnType<typeof createSixbApi>, code: string) {
  return app.fetch(
    new Request(`http://branch.localhost/auth/branch-handover?code=${encodeURIComponent(code)}`, {
      redirect: "manual",
    })
  )
}

/** What that page posts: the code, traded for a session of the branch's. */
export async function exchange(app: ReturnType<typeof createSixbApi>, code: string) {
  return app.fetch(
    new Request("http://branch.localhost/auth/branch-handover", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }),
      redirect: "manual",
    })
  )
}

/** What `sixb use` does on the branch: trades the code for a branch CLI token. */
export async function tokenFor(app: ReturnType<typeof createSixbApi>, code: string) {
  return app.fetch(
    new Request("http://branch.localhost/api/branch-handover/token", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "sixb-cli" },
      body: JSON.stringify({ code, clientName: "sixb use on ada-mbp" }),
    })
  )
}

/** A branch CLI token for Ada, as the branch hands it over. */
export async function branchToken(app: ReturnType<typeof createSixbApi>) {
  const { code } = (await (await prepare(app)).json()) as { code: string }
  return (await (await tokenFor(app, code)).json()) as { token: string; expiresAt: string }
}

/** The cookies a response set, as a browser sends them back. */
export function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ")
}

export async function sessionOf(app: ReturnType<typeof createSixbApi>, cookie: string) {
  const response = await app.fetch(
    new Request("http://branch.localhost/api/auth/session", { headers: { cookie } })
  )
  return (await response.json()) as { authenticated?: boolean; user?: { id: string } }
}

export async function signIn(storage: InMemoryStorage) {
  const credential = createSessionCredential(`ses_${ada.id}`)
  await storage.auth.users.create({
    id: ada.id,
    projectId,
    email: ada.email,
    displayName: ada.displayName,
  })
  await storage.auth.groupMemberships.upsert({
    projectId,
    userId: ada.id,
    groupId: "developers",
    source: "manual",
  })
  await storage.auth.sessions.create({
    id: credential.sessionId,
    projectId,
    userId: ada.id,
    strategyId: "test",
    tokenHash: credential.tokenHash,
    createdAt: new Date(),
    expiresAt: new Date("2099-11-24T10:00:00.000Z"),
  })
  return {
    cookie: `sixb_session_app=${credential.cookieValue}; sixb_csrf_app=csrf_1`,
    "x-sixb-csrf": "csrf_1",
    "content-type": "application/json",
  }
}

export function readyBranch(url: string) {
  const at = new Date()
  return {
    projectId,
    name: "feature/invoices",
    namespace: branchNamespaceName("feature/invoices"),
    wanted: "running" as const,
    state: "ready" as const,
    createdBy: { type: "user" as const, id: ada.id },
    key: KEY,
    port: 20_000,
    sandbox: null,
    url,
    generation: 1,
    commit: null,
    error: null,
    remoteCommit: "a".repeat(40),
    remoteError: null,
    notices: [],
    deployment: null,
    owner: "worker",
    leaseExpiresAt: new Date(at.getTime() + 60_000),
    createdAt: at,
    openedAt: at,
    lastSeenAt: at,
  }
}

/** A copy of production on that branch, taken and with nothing on it: the preview's unless named. */
export function readyCopy(
  overrides: Partial<Omit<HostedBranchCopyRecord, "updatedAt" | "revision">> = {}
) {
  const at = new Date()
  return {
    projectId,
    name: "feature/invoices@1a2b3c4d",
    branch: "feature/invoices",
    holder: { kind: "preview" as const },
    requestedBy: { type: "user" as const, id: ada.id },
    wanted: "kept" as const,
    takenAt: at,
    login: null,
    attempt: null,
    error: null,
    runtime: null,
    createdAt: at,
    lastUsedAt: at,
    ...overrides,
  }
}
