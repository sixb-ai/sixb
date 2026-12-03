import { test as bunTest, describe, expect } from "bun:test"
import { col, defineDataset } from "../datasets"
import { change } from "../datasets/changes"
import type { DatasetDefinition } from "../datasets/types"
import type { LakeMaintenance } from "../lake-storage/maintenance"
import type { LakeMergeSession } from "../lake-storage/merge"
import type { DatasetRow, LakeStorage } from "../lake-storage/types"
import type { Branches } from "../provider-branches"

/** A lake that branches, with the maintenance whose guarantees the suite checks. */
export type BranchingLakeStorage = LakeStorage & {
  readonly branches: Branches<LakeStorage>
  readonly maintenance: LakeMaintenance
}

export interface LakeBranchesContractSuiteOptions<TLake extends BranchingLakeStorage> {
  /** A new, empty lake for every test. */
  readonly createStorage: () => TLake | Promise<TLake>
  readonly teardown?: (lake: TLake) => void | Promise<void>
  /** Every file main keeps, under its own data path, by a name of the runner's. */
  readonly listMainFiles: (lake: TLake) => Promise<readonly string[]>
  /** Every file a branch keeps, under its own data path, by a name of the runner's. */
  readonly listBranchFiles: (lake: TLake, name: string) => Promise<readonly string[]>
  /**
   * Makes everything a lake recorded look `ms` older: its commits, and when it scheduled files
   * for deletion. Called on main and on its branches, so retention runs without a wait.
   */
  readonly age: (lake: LakeStorage, ms: number) => Promise<void>
}

const invoices = defineDataset("contract.branches.invoices", {
  schema: [col("id", "string"), col("customer", "string"), col("amount", "float64")],
  primaryKey: "id",
})
const invoicesWithStatus = defineDataset("contract.branches.invoices", {
  schema: [...invoices.schema.columns, col("status", "string", { nullable: true })],
  primaryKey: "id",
})
const payments = defineDataset("contract.branches.payments", {
  schema: [col("id", "string"), col("invoice", "string"), col("amount", "float64")],
})
const drafts = defineDataset("contract.branches.drafts", { schema: [col("id", "string")] })
const later = defineDataset("contract.branches.later", { schema: [col("id", "string")] })

const HOUR_MS = 60 * 60 * 1000
/** The shortest retention a lake accepts. */
const RETENTION = { keepVersionsForMs: HOUR_MS, deleteFilesAfterMs: HOUR_MS }

const BRANCH = "feature/churn"

/**
 * Enough rows that a lake keeping small writes in its catalog (DuckLake inlines them) writes files.
 * A write of a few rows stays small, so both kinds of history are branched.
 */
const INVOICES = 200
const PAYMENTS = 150

/** Each test writes several versions on real files, then reads them back: seconds on CI. */
const test = (name: string, run: () => Promise<void>) => bunTest(name, run, 60_000)

/**
 * What a lake's branches promise (`Branches`): a branch reads every dataset as main held it at
 * `create`, keeps what it writes to itself and under its own data path, and `drop` deletes it all.
 * Maintenance never takes a file from the other side: a branch deletes only its own files, and
 * main keeps every file a branch still reads.
 */
export function runLakeBranchesContractSuite<TLake extends BranchingLakeStorage>(
  label: string,
  options: LakeBranchesContractSuiteOptions<TLake>
): void {
  const withLake = async (run: (main: TLake) => Promise<void>) => {
    const main = await options.createStorage()
    try {
      await run(main)
    } finally {
      await options.teardown?.(main)
    }
  }

  /** Runs retention until it has nothing left, aging the lake first so that everything is due. */
  const cleanUp = async (lake: LakeStorage & { readonly maintenance?: LakeMaintenance }) => {
    for (let pass = 0; pass < 4; pass++) {
      await options.age(lake, 3 * HOUR_MS)
      await lake.maintenance?.applyRetention(RETENTION)
    }
  }

  describe(label, () => {
    test("a branch reads every dataset as main held it at create, its history included", async () => {
      await withLake(async (main) => {
        await seed(main)
        const atCreate = await describeLake(main)

        await main.branches.create(BRANCH)

        // Main moves on: a new version, and a dataset the branch never sees.
        await snapshot(main, invoices, invoiceRows(INVOICES, 3))
        await main.createDataset(later)
        await append(main, later, [{ id: "after-create" }])

        const branch = await main.branches.open(BRANCH)
        try {
          expect(await describeLake(branch)).toEqual(atCreate)

          // A branch has no `branches`: it is created from main only.
          expect(branch.branches).toBeUndefined()

          // Every version the branch inherited reads as main reads it.
          for (const version of await branch.listVersions(invoices.id)) {
            const read = { datasetId: invoices.id, versionId: version.versionId }
            expect(sorted(await rowsOf(branch.readRows(read)))).toEqual(
              sorted(await rowsOf(main.readRows(read)))
            )
          }
        } finally {
          await branch.close?.()
        }
      })
    })

    test("what a branch writes stays on it, and what main writes stays on main", async () => {
      await withLake(async (main) => {
        await seed(main)
        await main.branches.create(BRANCH)
        const mainBefore = await describeLake(main)

        const branch = await main.branches.open(BRANCH)
        try {
          // Every kind of write: a merge with deletes, a replacement, a schema change, a dataset.
          await mergeChanges(branch, invoices, [
            change.delete({ id: "inv-1" }),
            change.upsert({ id: "inv-new", customer: "branch", amount: 1 }),
          ])
          await snapshot(branch, payments, paymentRows(12, "branch"))
          await branch.createDataset(invoicesWithStatus)
          await mergeChanges(branch, invoicesWithStatus, [
            change.upsert({ id: "inv-2", customer: "branch", amount: 2, status: "paid" }),
          ])
          await branch.createDataset(drafts)
          await append(branch, drafts, [{ id: "draft-1" }])

          expect(await describeLake(main)).toEqual(mainBefore)
          expect(await main.getDataset(drafts.id)).toBeNull()

          // Main writes after the branch: the branch keeps its own rows.
          const branchPayments = sorted(await rowsOf(branch.readRows({ datasetId: payments.id })))
          await append(main, payments, paymentRows(3, "main"))

          expect(sorted(await rowsOf(branch.readRows({ datasetId: payments.id })))).toEqual(
            branchPayments
          )
          expect(
            (await rowsOf(branch.readRows({ datasetId: invoices.id }))).map((row) => row.id)
          ).not.toContain("inv-1")
          expect(
            (await rowsOf(main.readRows({ datasetId: invoices.id }))).map((row) => row.id)
          ).toContain("inv-1")
          expect((await branch.getDataset(invoices.id))?.schema.columns.map((c) => c.name)).toEqual(
            ["id", "customer", "amount", "status"]
          )
          expect((await main.getDataset(invoices.id))?.schema.columns.map((c) => c.name)).toEqual([
            "id",
            "customer",
            "amount",
          ])
        } finally {
          await branch.close?.()
        }
      })
    })

    test("a branch writes its files under its own data path, and drop deletes them", async () => {
      await withLake(async (main) => {
        await seed(main)
        const mainFiles = await options.listMainFiles(main)

        await main.branches.create(BRANCH)
        const branch = await main.branches.open(BRANCH)
        try {
          await snapshot(branch, invoices, invoiceRows(INVOICES, 5))
          await append(branch, payments, paymentRows(PAYMENTS, "branch"))
        } finally {
          await branch.close?.()
        }

        expect(sortedNames(await options.listMainFiles(main))).toEqual(sortedNames(mainFiles))
        expect((await options.listBranchFiles(main, BRANCH)).length).toBeGreaterThan(0)

        await main.branches.drop(BRANCH)

        expect(await main.branches.list()).toEqual([])
        expect(await options.listBranchFiles(main, BRANCH)).toEqual([])
        const reopened = await main.branches.open(BRANCH).catch((error: unknown) => error)
        expect(reopened).toBeInstanceOf(Error)

        // Dropping what is gone does nothing, and main is as it was.
        await main.branches.drop(BRANCH)
        expect(sortedNames(await options.listMainFiles(main))).toEqual(sortedNames(mainFiles))
        expect(await rowsOf(main.readRows({ datasetId: invoices.id }))).toHaveLength(INVOICES)
      })
    })

    test("names: create refuses one in use, open one that is not, and list sorts them", async () => {
      await withLake(async (main) => {
        await seed(main)

        // Names that read alike in an identifier are still two branches.
        await main.branches.create("feature/b")
        await main.branches.create("feature-b")
        await main.branches.create("feature/a")
        expect(await main.branches.list()).toEqual(["feature-b", "feature/a", "feature/b"])

        const taken = await main.branches.create("feature/a").catch((error: unknown) => error)
        expect(taken).toBeInstanceOf(Error)
        expect(String(taken)).toContain("feature/a")

        const missing = await main.branches.open("feature/c").catch((error: unknown) => error)
        expect(missing).toBeInstanceOf(Error)
        expect(String(missing)).toContain("feature/c")

        const branch = await main.branches.open("feature-b")
        try {
          await snapshot(branch, invoices, invoiceRows(2, 9))
        } finally {
          await branch.close?.()
        }
        const other = await main.branches.open("feature/b")
        try {
          expect(await rowsOf(other.readRows({ datasetId: invoices.id }))).toHaveLength(INVOICES)
        } finally {
          await other.close?.()
        }
      })
    })

    // Red check (@sixb/ducklake): in DuckLakeMaintenance.keepFilesItDoesNotOwn, skip the branch's
    // DELETE from its deletion schedule: its retention then deletes main's files.
    test("a branch's maintenance deletes its own files, never main's", async () => {
      await withLake(async (main) => {
        await seed(main)
        const mainVersions = await readEveryVersion(main)
        const mainFiles = await options.listMainFiles(main)
        await main.branches.create(BRANCH)

        // The branch replaces what main's files hold, twice, so both main's files and its own
        // first ones end up read by no version it keeps. A merge deleting most rows of a file
        // gives compaction a file to rewrite.
        const writer = await main.branches.open(BRANCH)
        try {
          await mergeChanges(
            writer,
            invoices,
            Array.from({ length: INVOICES - 10 }, (_, index) =>
              change.delete({ id: `inv-${index}` })
            )
          )
          await snapshot(writer, invoices, invoiceRows(INVOICES, 7))
          await snapshot(writer, payments, paymentRows(PAYMENTS, "first"))
          await snapshot(writer, invoices, invoiceRows(INVOICES, 8))
          await snapshot(writer, payments, paymentRows(PAYMENTS, "second"))
        } finally {
          // Closing waits for compaction the writes started.
          await writer.close?.()
        }
        const branchFiles = await options.listBranchFiles(main, BRANCH)

        const branch = await main.branches.open(BRANCH)
        try {
          await cleanUp(branch)

          // It deleted files of its own: the check below is not vacuous.
          const kept = new Set(await options.listBranchFiles(main, BRANCH))
          expect(branchFiles.some((file) => !kept.has(file))).toBe(true)

          expect(await rowsOf(branch.readRows({ datasetId: invoices.id }))).toHaveLength(INVOICES)
        } finally {
          await branch.close?.()
        }

        const left = new Set(await options.listMainFiles(main))
        expect(mainFiles.filter((file) => !left.has(file))).toEqual([])
        expect(await readEveryVersion(main)).toEqual(mainVersions)
      })
    })

    // Red check (@sixb/ducklake): in DuckLakeMaintenance.keepFilesItDoesNotOwn, skip
    // `branches.holdFiles`: main's retention then deletes the files the branch reads.
    test("main keeps every file a branch still reads, until the branch is dropped", async () => {
      await withLake(async (main) => {
        await seed(main)
        const mainFiles = await options.listMainFiles(main)
        await main.branches.create(BRANCH)

        const branch = await main.branches.open(BRANCH)
        try {
          const branchRead = await readEveryVersion(branch)

          // Main replaces everything the branch reads, so that no version it keeps reads those
          // files any more (a lake may keep a version of another dataset that was current when they
          // were), and lets retention run.
          await mergeChanges(
            main,
            invoices,
            Array.from({ length: INVOICES - 10 }, (_, index) =>
              change.delete({ id: `inv-${index}` })
            )
          )
          await snapshot(main, payments, paymentRows(PAYMENTS, "replaced"))
          await snapshot(main, payments, paymentRows(PAYMENTS, "replaced again"))
          await snapshot(main, invoices, invoiceRows(INVOICES, 4))
          await cleanUp(main)

          const left = new Set(await options.listMainFiles(main))
          expect(mainFiles.filter((file) => !left.has(file))).toEqual([])
          expect(await readEveryVersion(branch)).toEqual(branchRead)
        } finally {
          await branch.close?.()
        }

        // Once the branch is gone, main's retention deletes what only it read.
        await main.branches.drop(BRANCH)
        await cleanUp(main)

        const left = new Set(await options.listMainFiles(main))
        expect(mainFiles.filter((file) => !left.has(file)).length).toBeGreaterThan(0)
        expect(await rowsOf(main.readRows({ datasetId: invoices.id }))).toHaveLength(INVOICES)
      })
    })
  })
}

/**
 * Main's history: a keyed dataset in files, with a merge kept in the catalog and a replacement
 * that deletes rows from a file, and an unkeyed one appended to.
 */
async function seed(lake: LakeStorage): Promise<void> {
  await lake.createDataset(invoices)
  await snapshot(lake, invoices, invoiceRows(INVOICES, 1))
  await mergeChanges(lake, invoices, [
    change.delete({ id: "inv-3" }),
    change.upsert({ id: "inv-1", customer: "acme", amount: 99 }),
  ])
  await snapshot(lake, invoices, invoiceRows(INVOICES, 2))

  await lake.createDataset(payments)
  await append(lake, payments, paymentRows(4, "small"))
  await append(lake, payments, paymentRows(PAYMENTS, "large"))
}

/** Each dataset of the lake with its versions and current rows. */
async function describeLake(lake: LakeStorage) {
  const datasets = [...(await lake.listDatasets())].sort((a, b) => a.id.localeCompare(b.id))

  return Promise.all(
    datasets.map(async (dataset) => ({
      id: dataset.id,
      columns: dataset.schema.columns.map((column) => column.name),
      versions: (await lake.listVersions(dataset.id)).map((version) => version.versionId),
      rows: sorted(await rowsOf(lake.readRows({ datasetId: dataset.id }))),
    }))
  )
}

/** The rows of every version of every dataset the lake holds. */
async function readEveryVersion(lake: LakeStorage) {
  const read: Record<string, DatasetRow[]> = {}
  for (const dataset of await lake.listDatasets()) {
    for (const version of await lake.listVersions(dataset.id)) {
      read[`${dataset.id}@${version.versionId}`] = sorted(
        await rowsOf(lake.readRows({ datasetId: dataset.id, versionId: version.versionId }))
      )
    }
  }
  return read
}

async function snapshot(
  lake: LakeStorage,
  dataset: DatasetDefinition,
  rows: readonly DatasetRow[]
): Promise<void> {
  const write = await lake.beginWrite({ dataset, mode: "snapshot" })
  await write.writeRows(rows)
  await write.commit()
}

async function append(
  lake: LakeStorage,
  dataset: DatasetDefinition,
  rows: readonly DatasetRow[]
): Promise<void> {
  const write = await lake.beginWrite({ dataset, mode: "append" })
  await write.writeRows(rows)
  await write.commit()
}

async function mergeChanges(
  lake: LakeStorage,
  dataset: DatasetDefinition,
  changes: Parameters<LakeMergeSession["writeChanges"]>[0]
): Promise<void> {
  const merge = await lake.beginMerge({ dataset })
  await merge.writeChanges(changes)
  await merge.commit()
}

function invoiceRows(count: number, generation: number): DatasetRow[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `inv-${index}`,
    customer: `customer-${index % 7}`,
    amount: index * 10 + generation,
  }))
}

function paymentRows(count: number, tag: string): DatasetRow[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${tag}-${index}`,
    invoice: `inv-${index}`,
    amount: index,
  }))
}

async function rowsOf(rows: AsyncIterable<DatasetRow>): Promise<DatasetRow[]> {
  const collected: DatasetRow[] = []
  for await (const row of rows) collected.push(row)
  return collected
}

function sorted(rows: readonly DatasetRow[]): DatasetRow[] {
  return [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

function sortedNames(names: readonly string[]): string[] {
  return [...names].sort()
}
