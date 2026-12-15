import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSixb,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  migrateStorage,
  type SixbHost,
} from "@sixb/core"
import { createSessionCredential } from "@sixb/core/internal/auth"
import { BRANCH_KEY_HEADER } from "@sixb/core/internal/branches"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import { PostgresStorage } from "../../../storage/pg/src"
import { SixbServer } from "../src/server"
import { startLedger } from "./fixtures/writeback-branch/ledger"
import {
  billingProject,
  developers,
  Invoice,
  managers,
  projectId,
} from "./fixtures/writeback-branch/project"
import { createTestBrowserPolicy, getFreePort } from "./helpers"

// A writeback on a branch, end to end: production on PostgreSQL connects the billing project to
// its ledger over OAuth, then runs `feature/ledger` from a copy of its data, in a process of its
// own as it starts one. Ada, a developer, signs into the branch and sends invoices: simulated by
// default, for real when she asks, through production's connection. The ledger records every call
// it accepts, so what reached it is the durable record each test reads.

const BRANCH = "feature/ledger"
const KEY = "b".repeat(43)
const INVOICES = 120

const ledger = startLedger()
const project = billingProject(ledger.url)

let storage: PostgresStorage
let host: SixbHost
let schemaName: string
let branch: { url: string; token: string; stop(): Promise<void> }
let production: {
  server: SixbServer
  base: string
  call(path: string, init?: { method?: string; body?: unknown; cookie?: string }): Promise<Response>
}

beforeAll(async () => {
  if (!process.env.DATABASE_URL) {
    throw new Error("Run server E2E tests with bun run test:e2e to provision the test database")
  }

  schemaName = `billing_${randomUUID().replaceAll("-", "").slice(0, 16)}`
  storage = new PostgresStorage({
    connectionString: process.env.DATABASE_URL,
    schemaName,
    max: 12,
  })
  await migrateStorage(storage)

  host = await createSixb({
    ...project.definitions,
    projectRoot: await mkdtemp(join(tmpdir(), "billing-")),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    broker: new InMemoryBroker(),
    queues: new InMemoryQueues(),
  })

  await seedInvoices()
  production = await startProduction()
  await connectLedger()

  // Production copies its data to the branch, then starts it.
  await storage.branches!.create(BRANCH)
  branch = await startBranch()
}, 60_000)

afterAll(async () => {
  await branch?.stop()
  await production?.server.stop()
  await storage?.branches?.drop(BRANCH)
  await storage?.close()
  ledger.stop()

  const sql = new SQL({ url: process.env.DATABASE_URL!, max: 1 })
  try {
    await sql.unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
  } finally {
    await sql.close()
  }
}, 30_000)

async function seedInvoices() {
  const sixb = createTestSixb(host)
  for (let index = 0; index < INVOICES; index++) {
    await sixb
      .objects(Invoice)
      .upsert({ properties: { id: invoiceId(index), amount: 100 + index } })
  }
}

function invoiceId(index: number) {
  return `inv-${String(index).padStart(4, "0")}`
}

/** Production's API, and Dana, a manager, signed into it. Ada is a developer there. */
async function startProduction() {
  const users = [
    { id: "usr_dana", email: "dana@billing.test", groupId: managers.id },
    { id: "usr_ada", email: "ada@billing.test", groupId: developers.id },
  ]
  for (const user of users) {
    await storage.auth.users.create({ id: user.id, projectId, email: user.email })
    await storage.auth.groupMemberships.upsert({
      projectId,
      userId: user.id,
      groupId: user.groupId,
      source: "manual",
    })
  }

  const credential = createSessionCredential("ses_dana")
  await storage.auth.sessions.create({
    id: credential.sessionId,
    projectId,
    userId: "usr_dana",
    strategyId: "test",
    tokenHash: credential.tokenHash,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 10 * 60_000),
  })

  const port = await getFreePort()
  const base = `http://127.0.0.1:${port}`
  const server = new SixbServer({
    host,
    port,
    hostname: "127.0.0.1",
    quiet: true,
    browser: createTestBrowserPolicy({ apiOrigin: base, appOrigin: base }),
  })
  await server.start()

  const session = `sixb_session_app=${credential.cookieValue}; sixb_csrf_app=csrf`
  const call = (path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) =>
    fetch(new URL(path, base), {
      method: init.method ?? "GET",
      redirect: "manual",
      headers: {
        origin: base,
        cookie: init.cookie === undefined ? session : `${init.cookie}; ${session}`,
        "content-type": "application/json",
        "x-sixb-csrf": "csrf",
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })

  return { server, call, base }
}

/** Dana connects production to the ledger through the app, as anyone would. */
async function connectLedger() {
  const started = await production.call("/api/connectors/ledger/connection-runs", {
    method: "POST",
    body: { slot: "default", returnTo: `${production.base}/settings` },
  })
  expect(started.status, await started.clone().text()).toBe(201)
  const { runId, authorizationUrl } = (await started.json()) as {
    runId: string
    authorizationUrl: string
  }

  // The ledger sends Dana back with a code: the callback trades it for production's tokens.
  const state = new URL(authorizationUrl).searchParams.get("state")!
  const cookie = started.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ")
  const callback = await production.call(
    `/auth/connectors/callback?state=${encodeURIComponent(state)}&code=ledger-code`,
    { cookie }
  )
  expect(callback.status).toBe(302)

  // The ledger has one account: the run connects it without asking.
  const run = await production.call(`/api/connectors/ledger/connection-runs/${runId}`)
  expect(await run.json()).toMatchObject({
    status: "succeeded",
    connections: [{ account: { id: "acme-books" }, status: "connected" }],
  })
}

/** The branch, served by a process on it, and a token Ada signed into it with. */
async function startBranch() {
  const child = Bun.spawn(
    [process.execPath, `${import.meta.dir}/fixtures/writeback-branch/branch-server.ts`],
    {
      env: {
        ...process.env,
        SIXB_BRANCH: BRANCH,
        SIXB_BRANCH_KEY: KEY,
        SIXB_BRANCH_PUBLIC_ORIGIN: "http://branch.localhost",
        SCHEMA: schemaName,
        LEDGER_URL: ledger.url,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }
  )
  const kill = setTimeout(() => child.kill("SIGKILL"), 120_000)
  const stop = async () => {
    clearTimeout(kill)
    child.stdin.end()
    child.kill()
    await child.exited
  }

  const reader = child.stdout.getReader()
  let printed = ""
  while (!printed.includes("\n")) {
    const { done, value } = await reader.read()
    if (done) {
      throw new Error(`The branch did not start: ${await new Response(child.stderr).text()}`)
    }
    printed += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  const { url } = JSON.parse(printed.slice(0, printed.indexOf("\n"))) as { url: string }

  // Production hands Ada over to the branch: a code for the branch's key, then her token.
  const prepared = await fetch(new URL("/api/branch-handover", url), {
    method: "POST",
    headers: { "content-type": "application/json", [BRANCH_KEY_HEADER]: KEY },
    body: JSON.stringify({
      id: "usr_ada",
      email: "ada@billing.test",
      displayName: "Ada",
      groupIds: [developers.id],
    }),
  })
  expect(prepared.status).toBe(200)
  const { code } = (await prepared.json()) as { code: string }
  const traded = await fetch(new URL("/api/branch-handover/token", url), {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "sixb-cli" },
    body: JSON.stringify({ code, clientName: "sixb use" }),
  })
  expect(traded.status).toBe(200)
  const { token } = (await traded.json()) as { token: string }

  return { url, token, stop }
}

interface RunDetail {
  readonly id: string
  readonly status: string
  readonly simulate?: unknown
  readonly writeback?: { status: string; source?: string; result?: { ledgerId?: string } }
  readonly effects?: { status: string }
  readonly error?: { code?: string; message: string }
}

/** Ada requests an action on the branch, as the Console and the CLI do. */
async function request(
  actionId: string,
  invoice: string,
  options: { simulate?: false; runId?: string } = {}
): Promise<{ status: number; run: RunDetail }> {
  const response = await fetch(new URL(`/api/actions/${actionId}`, branch.url), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${branch.token}` },
    body: JSON.stringify({
      subject: { kind: "object", objectTypeId: "Invoice", primaryId: invoice },
      params: {},
      ...options,
    }),
  })
  return { status: response.status, run: (await response.json()) as RunDetail }
}

/** An invoice as the branch holds it. */
async function onBranch(invoice: string) {
  const response = await fetch(new URL(`/api/objects/Invoice/${invoice}`, branch.url), {
    headers: { authorization: `Bearer ${branch.token}` },
  })
  const body = (await response.json()) as { properties: { ledgerId?: string; status?: string } }
  return body.properties
}

/** An invoice as production holds it. */
async function inProduction(invoice: string) {
  return (await createTestSixb(host).objects(Invoice).get(invoice))?.properties
}

/** Polls until `reached` holds, for at most ten seconds: what an effect after the reply needs. */
async function until<T>(read: () => Promise<T> | T, reached: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const value = await read()
    if (reached(value) || Date.now() > deadline) return value
    await Bun.sleep(25)
  }
}

/** A branch run once its effects have settled: they finish after the request answers. */
async function settled(runId: string): Promise<RunDetail> {
  return until(
    async () => {
      const response = await fetch(new URL(`/api/action-runs/${runId}`, branch.url), {
        headers: { authorization: `Bearer ${branch.token}` },
      })
      return (await response.json()) as RunDetail
    },
    (run) => run.effects !== undefined
  )
}

describe("a writeback on a branch, against the ledger", () => {
  test("is simulated by default: nothing reaches the ledger, the branch keeps the answer", async () => {
    const { status, run } = await request("sendInvoice", invoiceId(0))

    expect(status).toBe(200)
    expect(run.status).toBe("succeeded")
    expect(run.writeback).toMatchObject({ status: "simulated", source: "declared" })
    expect((await settled(run.id)).effects?.status).toBe("skipped")

    const ledgerId = run.writeback?.result?.ledgerId
    expect(ledgerId).toStartWith("sim_led_")
    expect((await onBranch(invoiceId(0))).ledgerId).toBe(ledgerId)
    expect((await inProduction(invoiceId(0)))?.ledgerId).toBeUndefined()

    expect(ledger.calls).toEqual([])
    expect(ledger.refreshes).toEqual([])
    expect(ledger.emails).toEqual([])
  })

  // A few at once: concurrent commits on PostgreSQL abort each other even on different objects,
  // and an Action's retries cover only so many (`storage/pg/tests/pg-action-commits.e2e.ts`).
  test("answers concurrent requests, each with a simulated id of its own", async () => {
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) => request("sendInvoice", invoiceId(60 + index)))
    )

    expect(results.map(({ run }) => run.status)).toEqual(Array(4).fill("succeeded"))
    const ids = results.map(({ run }) => run.writeback?.result?.ledgerId)
    expect(new Set(ids).size).toBe(4)
    expect(ledger.calls).toEqual([])
  })

  // Production's token had expired. Rotating refresh tokens work once: two refreshes, from the
  // branch and from production at once, would spend the same one and fail the second caller.
  //
  // Guard checks: drop `attachProductionStorage` from createSixb() (`runtime/create.ts`), and the
  // branch reaches no connection; set `real = !branch` in `runWritebackPhase`
  // (`actions/run/writeback.ts`), and the real call is recorded as a simulated one.
  test("runs for real when asked, through production's connection, refreshed once for all", async () => {
    const real = Array.from({ length: 4 }, (_, index) =>
      request("sendInvoice", invoiceId(10 + index), { simulate: false })
    )
    const inProductionToo = createTestSixb(host)
      .objects(Invoice)
      .requestAction({ id: invoiceId(50), action: project.sendInvoice, params: {} })

    const [runs, productionRun] = await Promise.all([Promise.all(real), inProductionToo])

    expect(runs.map(({ run }) => run.status)).toEqual(Array(4).fill("succeeded"))
    expect(productionRun.status).toBe("succeeded")
    // Recorded as the real call it was: the Console's run page says so.
    expect(runs.map(({ run }) => [run.simulate, run.writeback?.status])).toEqual(
      Array(4).fill([false, "succeeded"])
    )

    // One refresh, with the token production was issued, and five invoices on the ledger.
    expect(ledger.refreshes).toEqual(["rt-1"])
    expect(ledger.calls.map((call) => call.token)).toEqual(Array(5).fill("at-2"))
    expect(ledger.calls.map((call) => call.invoice).sort()).toEqual(
      [...Array.from({ length: 4 }, (_, index) => invoiceId(10 + index)), invoiceId(50)].sort()
    )

    // The branch keeps its numbers; production never sees them.
    const sent = runs[0]!.run.writeback?.result?.ledgerId
    expect(sent).toStartWith("LED-")
    expect((await onBranch(invoiceId(10))).ledgerId).toBe(sent)
    expect((await inProduction(invoiceId(10)))?.ledgerId).toBeUndefined()

    // Effects run in production only: its email is the one the ledger receives.
    expect(
      await until(
        () => ledger.emails,
        (emails) => emails.length > 0
      )
    ).toEqual([invoiceId(50)])
    for (const { run } of runs) expect((await settled(run.id)).effects?.status).toBe("skipped")
    expect(ledger.emails).toEqual([invoiceId(50)])
  })

  test("returns the run it already made to a client that retries, and calls nothing again", async () => {
    const runId = `act_${randomUUID()}`
    const first = await request("sendInvoice", invoiceId(20), { simulate: false, runId })
    const calls = ledger.calls.length

    const retried = await request("sendInvoice", invoiceId(20), { simulate: false, runId })

    expect(first.run.status).toBe("succeeded")
    expect(retried.run.id).toBe(runId)
    expect(retried.run.writeback).toEqual(first.run.writeback!)
    expect(ledger.calls.length).toBe(calls)
  })

  test("fails when the ledger is down, and the branch keeps nothing; simulation goes on", async () => {
    ledger.setDown(true)
    try {
      const real = await request("sendInvoice", invoiceId(30), { simulate: false })
      const simulated = await request("sendInvoice", invoiceId(31))

      expect(real.run.status).toBe("failed")
      expect(real.run.error?.code).toBe("action.phase_failed")
      expect(real.run.writeback?.status).toBe("failed")
      expect((await onBranch(invoiceId(30))).ledgerId).toBeUndefined()
      expect(simulated.run.status).toBe("succeeded")
    } finally {
      ledger.setDown(false)
    }
  })

  test("answers a writeback that returns nothing without .simulate(), and runs it for real", async () => {
    const simulated = await request("voidInvoice", invoiceId(60))

    expect(simulated.run).toMatchObject({
      status: "succeeded",
      writeback: { status: "simulated", source: "declared", result: null },
    })
    expect(ledger.calls.some((call) => call.path === "/voids")).toBe(false)
    expect((await onBranch(invoiceId(60))).status).toBe("void")

    const voided = await request("voidInvoice", invoiceId(61), { simulate: false })

    expect(voided.run.status).toBe("succeeded")
    expect(ledger.calls.filter((call) => call.path === "/voids")).toEqual([
      { path: "/voids", invoice: invoiceId(61), token: "at-2" },
    ])
    expect((await onBranch(invoiceId(61))).status).toBe("void")
  })

  // Last: it disconnects production.
  test("fails a real request once production revokes its connection; simulation goes on", async () => {
    const listed = await production.call("/api/connectors/ledger/connections")
    const [connection] = (await listed.json()) as { id: string }[]
    const revoked = await production.call(
      `/api/connectors/ledger/connections/${connection!.id}/revoke`,
      { method: "POST", body: {} }
    )
    expect(revoked.status).toBe(200)
    const calls = ledger.calls.length

    const real = await request("sendInvoice", invoiceId(40), { simulate: false })
    const simulated = await request("sendInvoice", invoiceId(41))

    expect(real.run.status).toBe("failed")
    expect(real.run.writeback?.status).toBe("failed")
    expect(simulated.run.status).toBe("succeeded")
    expect(ledger.calls.length).toBe(calls)
  })
})
