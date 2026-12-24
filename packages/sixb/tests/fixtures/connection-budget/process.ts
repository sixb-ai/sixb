/**
 * The process of `connection-budget.e2e.ts`: the providers a project constructs, PostgreSQL
 * storage and DuckLake on a PostgreSQL catalog, driven past what its budget lets run at once.
 * Every kind of connection it opens is busy together: transactions on the pool, claims, lease
 * renewals that wait on a row lock, the listener for queued work, and lake writes and reads.
 *
 * bun process.ts, with SIXB_ROLE as `sixb serve` sets it, BUDGET_DATABASE_URL and BUDGET_DATA_DIR.
 * It prints `ready` once the load runs, and exits once it has run for LOAD_MS.
 *
 * On a branch, as a branch's runtime: BUDGET_STEP=branch first creates the branch's copy, from a
 * process of production's, and prints the copy's login. Then, with SIXB_BRANCH and SIXB_BRANCH_COPY
 * as `sixb dev --branch` sets them, and that login in BUDGET_BRANCH_LOGIN, the process opens
 * production's providers on that copy as `createSixb` does, prints `opened`, and waits for a line
 * on its input before the load, which runs on the copy.
 */
import { col, defineDataset, migrateStorage } from "@sixb/core"
import type { Branches, BranchLogin, ProjectionRunClaim } from "@sixb/core/storage"
import { startTestProjectionRun } from "@sixb/core/testing"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresStorage } from "@sixb/pg"

const LOAD_MS = 6_000
const PROJECT = "connection-budget"
/** More of each than the budget runs at once, so each waits for its turn. */
const TRANSACTIONS = 12
const RUNS = 8
const DATASETS = 6
const COPY = "feature/budget@1a2b3c4d"

const databaseUrl = requireEnv("BUDGET_DATABASE_URL")
const url = new URL(databaseUrl)

const production = new PostgresStorage({ connectionString: databaseUrl, schemaName: "sixb" })
const productionLake = new DuckLakeStorage({
  catalog: {
    type: "postgres",
    host: url.hostname,
    port: Number(url.port),
    database: url.pathname.slice(1),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    metadataSchema: "lake",
  },
  dataPath: requireEnv("BUDGET_DATA_DIR"),
})

const datasets = Array.from({ length: DATASETS }, (_, index) =>
  defineDataset(`budget.rows${index}`, { schema: [col("id", "string")] })
)

if (!process.env.SIXB_BRANCH) {
  await migrateStorage(production)
  for (const dataset of datasets) await productionLake.createDataset(dataset)
}

if (process.env.BUDGET_STEP === "branch") {
  const login = await requireBranches(production.branches).create(COPY)
  await requireBranches(productionLake.branches).create(COPY, login)
  await Promise.all([productionLake.close(), production.close()])
  console.log(JSON.stringify(login))
  process.exit(0)
}

const { storage, lake } = process.env.SIXB_BRANCH
  ? await openOnTheBranch()
  : { storage: production, lake: productionLake }

// One at a time: each start claims the run it queued, and a claim takes the oldest ready run.
const runs: ProjectionRunClaim[] = []
for (let index = 0; index < RUNS; index++) runs.push(await startRun(`run-${index}`))

const watch = storage.wakeups.watch({
  projectId: PROJECT,
  topics: ["projection"],
  onReady: () => {},
})

const until = Date.now() + LOAD_MS
const going = () => Date.now() < until
console.log("ready")

await Promise.all([
  ...Array.from({ length: TRANSACTIONS }, () => repeat(holdATransaction)),
  repeat(() => lockARunRow(runs[0])),
  ...runs.map((run) => repeat(() => renew(run))),
  ...datasets.map((dataset) => repeat(() => writeAndRead(dataset))),
])

watch.stop()
await Promise.all([lake.close(), storage.close()])
if (process.env.SIXB_BRANCH) await Promise.all([productionLake.close(), production.close()])

/** As `createSixb` opens a branch's providers, then waits for the test to start the load. */
async function openOnTheBranch(): Promise<{ storage: PostgresStorage; lake: DuckLakeStorage }> {
  const copy = requireEnv("SIXB_BRANCH_COPY")
  const login = JSON.parse(requireEnv("BUDGET_BRANCH_LOGIN")) as BranchLogin
  const opened = {
    storage: await requireBranches(production.branches).open(copy, login),
    lake: await requireBranches(productionLake.branches).open(copy, login),
  }
  console.log("opened")

  for await (const _ of console) break
  return opened
}

function requireBranches<T>(branches: Branches<T> | undefined): Branches<T> {
  if (!branches) throw new Error("[Test] Production's providers hold branches.")
  return branches
}

async function repeat(work: () => Promise<void>): Promise<void> {
  while (going()) await work()
}

async function holdATransaction(): Promise<void> {
  await storage.transaction(async (tx) => {
    await tx.projectionRuns?.claimNext({ projectId: PROJECT })
    await Bun.sleep(50)
  })
}

/** A transaction that updates a run's row, as its own work may: its renewals wait meanwhile. */
async function lockARunRow(claim: ProjectionRunClaim | undefined): Promise<void> {
  if (!claim) return
  await storage.transaction(async (tx) => {
    await tx.projectionRuns?.renew({
      projectId: PROJECT,
      id: claim.run.id,
      executionToken: claim.execution.executionToken,
    })
    await Bun.sleep(1_500)
  })
}

async function renew(claim: ProjectionRunClaim): Promise<void> {
  // One whose row is locked gives up after its lock timeout, and is tried again.
  await storage.projectionRuns
    .renew({ projectId: PROJECT, id: claim.run.id, executionToken: claim.execution.executionToken })
    .catch(() => undefined)
  await Bun.sleep(20)
}

async function writeAndRead(dataset: (typeof datasets)[number]): Promise<void> {
  const write = await lake.beginWrite({ dataset, mode: "snapshot" })
  await write.writeRows(Array.from({ length: 500 }, (_, index) => ({ id: `row-${index}` })))
  await write.commit()

  for await (const _ of lake.readRows({ datasetId: dataset.id, limit: 100 })) {
    // Read to the end, as a page of rows is.
  }
}

function startRun(id: string): Promise<ProjectionRunClaim> {
  return startTestProjectionRun(storage, {
    projectId: PROJECT,
    id,
    identity: {
      projectionId: `devices-${id}`,
      projectionKind: "object",
      protocol: "replacement",
      datasetVersion: {
        datasetId: "devices",
        versionId: "version-1",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      ontologyRevision: "ontology-1",
      projectionRevision: "projection-1",
      ownershipHash: "ownership-1",
    },
    target: { objectTypeId: "Device" },
  })
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`[Test] ${name} is not set.`)
  return value
}
