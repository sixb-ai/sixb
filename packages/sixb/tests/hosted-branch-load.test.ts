import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  can,
  defineGroup,
  defineMigration,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  project,
  prop,
  resolveAuthorizationContext,
  SixbHost,
  type SixbHostOptions,
} from "@sixb/core"
import { branchRuntimeOf, copyForBranch, HOSTED_BRANCH_COPY } from "@sixb/core/internal/branches"
import { putOnBranch } from "@sixb/core/internal/runtime"
import { createTestSixb } from "@sixb/core/testing"
import { hostedBranchFromProduction, loadedCopyOf } from "../src/lib/branch-from-production"

// A branch production runs is `sixb dev` in branch mode: its copy arrives beside the checkout, and
// the runtime loads it into the branch's storage.

const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const Ticket = defineObjectType({
  id: "ticket",
  name: "Ticket",
  properties: [prop("id", "string", { required: true, primary: true }), prop("title", "string")],
})
const developers = defineGroup("developers")
const roles = [
  defineRole("developers", {
    grantedTo: [developers],
    grants: [can.view([Order, Ticket]), can.manage(project.source)],
  }),
]

/** The branch's database as production hands it over: the in-memory lake never opens it. */
const BRANCH_DATABASE = { url: "postgres://branch@db.shop.test/branch", schema: "public" }

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sixb-hosted-branch-"))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** The project's host options, or the branch's own `changes` to them. */
function options(storage: InMemoryStorage, changes: Partial<SixbHostOptions> = {}) {
  return {
    id: "shop",
    ontology: [Order, Ticket],
    groups: [developers],
    roles,
    auth: { id: "test", kind: "dev" as const },
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
    ...changes,
  }
}

/** What production writes into the branch's sandbox: the copy, whole, and what it came from. */
async function deliverCopy(production: SixbHost) {
  const person = resolveAuthorizationContext({
    principal: { type: "user", id: "usr_bo" },
    groupIds: ["developers"],
    roles: production.definitions.security.listResolvedRoles(),
  })
  const parts: Uint8Array[] = []
  for await (const part of copyForBranch(production, {
    person,
    branch: "feature/invoices",
    directory: root,
  })) {
    parts.push(part)
  }

  const directory = join(root, ".sixb", "branches")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const spool = join(directory, `${HOSTED_BRANCH_COPY}.copy`)
  await writeFile(spool, Buffer.concat(parts), { mode: 0o600 })
  await writeFile(
    `${spool}.json`,
    JSON.stringify({
      gitBranch: "feature/invoices",
      apiUrl: "https://api.shop.test",
    }),
    { mode: 0o600 }
  )
  return spool
}

// Guard check: drop the `loadCopy` call from `hostedBranchFromProduction`: the branch has no copy.
test("loads the copy production delivered into the branch's storage, and runs on it", async () => {
  const productionStorage = new InMemoryStorage()
  const production = new SixbHost(options(productionStorage))
  await productionStorage.auth.users.create({
    projectId: "shop",
    id: "usr_bo",
    email: "bo@shop.test",
  })
  await createTestSixb(production)
    .objects(Order)
    .upsert({ properties: { id: "ord-1" } })
  const spool = await deliverCopy(production)
  await chmod(join(root, ".sixb", "branches"), 0o755)

  const branchStorage = new InMemoryStorage()
  const loaded = new SixbHost(
    putOnBranch(options(new InMemoryStorage()), {
      name: "feature/invoices",
      dataFrom: "production",
    })
  )
  const branch = await hostedBranchFromProduction({
    host: loaded,
    projectRoot: root,
    storage: branchStorage,
    database: BRANCH_DATABASE,
    hosted: {
      key: "k".repeat(43),
      origin: "https://feature-invoices.preview.shop.test",
      productionOrigin: null,
    },
  })

  expect(branch.copied).toBe(true)
  expect(branchRuntimeOf(branch.host)).toMatchObject({
    person: { userId: "usr_bo" },
    production: { url: "https://api.shop.test" },
    hosted: { key: "k".repeat(43) },
  })
  const orders = await branchStorage.objects.list({ projectId: "shop", objectTypeId: Order.id })
  expect(orders.objects.map((order) => order.primaryId)).toEqual(["ord-1"])
  // Loaded once: the spool goes, and what it held stays for production to read.
  expect(await stat(spool).catch(() => null)).toBeNull()

  // What the runtime keeps holds the branch's credential: its owner's only, whatever an older run
  // left. Guard check: drop the `chmod` from `branchesDirectory` or `writeIndex`.
  const directory = join(root, ".sixb", "branches")
  expect((await stat(directory)).mode & 0o777).toBe(0o700)
  expect((await stat(join(directory, "index.json"))).mode & 0o777).toBe(0o600)
  expect(await loadedCopyOf(root, HOSTED_BRANCH_COPY)).toMatchObject({
    objects: 1,
    skipped: [],
    lakeSliceId: null,
  })

  // The next generation runs on the same copy, without a spool.
  const again = await hostedBranchFromProduction({
    host: loaded,
    projectRoot: root,
    storage: branchStorage,
    database: BRANCH_DATABASE,
    hosted: {
      key: "k".repeat(43),
      origin: "https://feature-invoices.preview.shop.test",
      productionOrigin: null,
    },
  })
  expect(again.copied).toBe(false)
})

test("refuses to start without a copy production delivered", async () => {
  const loaded = new SixbHost(
    putOnBranch(options(new InMemoryStorage()), {
      name: "feature/invoices",
      dataFrom: "production",
    })
  )

  const refused = await hostedBranchFromProduction({
    host: loaded,
    projectRoot: root,
    storage: new InMemoryStorage(),
    database: BRANCH_DATABASE,
    hosted: {
      key: "k".repeat(43),
      origin: "https://feature-invoices.preview.shop.test",
      productionOrigin: null,
    },
  }).catch((error: unknown) => error)

  expect(String(refused)).toContain("has no copy of production")
})

// A refresh whose load failed once left the branch Ready on the empty schema, announcing the last
// copy. Guard check: keep the last record when a new copy arrives (`hostedBranchFromProduction`).
test("keeps no copy when a new one fails to load, and says so at the next start", async () => {
  const productionStorage = new InMemoryStorage()
  const production = new SixbHost(options(productionStorage))
  await productionStorage.auth.users.create({
    projectId: "shop",
    id: "usr_bo",
    email: "bo@shop.test",
  })
  await createTestSixb(production)
    .objects(Order)
    .upsert({ properties: { id: "ord-1" } })
  await deliverCopy(production)

  const loaded = new SixbHost(
    putOnBranch(options(new InMemoryStorage()), {
      name: "feature/invoices",
      dataFrom: "production",
    })
  )
  const start = () =>
    hostedBranchFromProduction({
      host: loaded,
      projectRoot: root,
      storage: new InMemoryStorage(),
      database: BRANCH_DATABASE,
      hosted: {
        key: "k".repeat(43),
        origin: "https://feature-invoices.preview.shop.test",
        productionOrigin: null,
      },
    })
  await start()

  // The refresh's copy arrives cut short.
  const spool = await deliverCopy(production)
  await writeFile(spool, new Uint8Array([1, 0, 0, 0]))
  expect(await start().catch((error: unknown) => error)).toBeInstanceOf(Error)

  expect(await loadedCopyOf(root, HOSTED_BRANCH_COPY)).toBeNull()
  expect(String(await start().catch((error: unknown) => error))).toContain(
    "has no copy of production"
  )
})

/** Production with Bo and three tickets, and its copy delivered to the branch. */
async function productionWithTickets() {
  const productionStorage = new InMemoryStorage()
  const production = new SixbHost(options(productionStorage))
  await productionStorage.auth.users.create({
    projectId: "shop",
    id: "usr_bo",
    email: "bo@shop.test",
  })
  const trusted = createTestSixb(production)
  for (const id of ["t-1", "t-2", "t-3"]) {
    await trusted.objects(Ticket).upsert({ properties: { id, title: `Ticket ${id}` } })
  }
  await deliverCopy(production)
}

/** The branch's runtime on its own code, as `sixb dev` loads it in the sandbox. */
function branchOn(changes: Partial<SixbHostOptions>) {
  const storage = new InMemoryStorage()
  const loaded = new SixbHost(
    putOnBranch(options(new InMemoryStorage(), changes), {
      name: "feature/invoices",
      dataFrom: "production",
    })
  )
  const start = () =>
    hostedBranchFromProduction({
      host: loaded,
      projectRoot: root,
      storage,
      database: BRANCH_DATABASE,
      hosted: {
        key: "k".repeat(43),
        origin: "https://feature-invoices.preview.shop.test",
        productionOrigin: null,
      },
    })
  return { start }
}

// Guard check: in `loadCopy` (lib/branch-from-production.ts), pass no `migrations` to the import:
// `title` is left out of the copy, and every heading is empty.
test("runs the branch's migrations on the copy, and says which ran", async () => {
  const Retitled = defineObjectType({
    id: Ticket.id,
    name: "Ticket",
    properties: [
      prop("id", "string", { required: true, primary: true }),
      prop("heading", "string"),
    ],
  })
  const retitle = defineMigration("ticket-heading", Retitled).renameProperty("title", "heading")
  await productionWithTickets()

  const branch = await branchOn({ ontology: [Order, Retitled], migrations: [retitle] }).start()

  const tickets = await createTestSixb(branch.host as never)
    .objects(Retitled)
    .query()
    .list()
  expect(tickets.objects.map((row) => `${row.properties.id}:${row.properties.heading}`)).toEqual([
    "t-1:Ticket t-1",
    "t-2:Ticket t-2",
    "t-3:Ticket t-3",
  ])

  const migrated = [{ objectTypeId: Ticket.id, migrationIds: ["ticket-heading"] }]
  expect(branch.copy).toEqual({ skipped: [], refusedByDeploy: [], unchecked: [], migrated })
  expect((await loadedCopyOf(root, HOSTED_BRANCH_COPY))?.migrated).toEqual(migrated)
})

// Guard check: in `loadCopy`, hand the import the spent stream again instead of reading the spool
// anew: the second load ends before its manifest.
test("loads the copy again from its spool without a type the branch's code doesn't fit", async () => {
  const Numbered = defineObjectType({
    id: Ticket.id,
    name: "Ticket",
    properties: [prop("id", "string", { required: true, primary: true }), prop("title", "integer")],
  })
  await productionWithTickets()

  const branch = await branchOn({ ontology: [Order, Numbered] }).start()

  expect(branch.copy.skipped).toEqual([
    expect.objectContaining({ objectTypeId: Ticket.id, kind: "unfit" }),
  ])
  expect(branch.copy.skipped[0]?.findings[0]).toContain("'title'")
  const tickets = await createTestSixb(branch.host as never)
    .objects(Numbered)
    .query()
    .list()
  expect(tickets.objects).toEqual([])
})
