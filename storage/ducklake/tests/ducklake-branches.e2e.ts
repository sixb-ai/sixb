import { describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { col, defineDataset } from "@sixb/core"
import { runLakeBranchesContractSuite } from "@sixb/core/testing"
import { duckLakeMetadataTableName } from "../src/internal/sql"
import {
  ageLake,
  type BranchingDuckLake,
  branchingLake,
  connectionsOf,
  listLakeFiles,
  optionsOf,
} from "./branch-files"
import { localDuckLakeOptions } from "./test-utils"

const roots = new WeakMap<BranchingDuckLake, string>()

async function createLake(): Promise<BranchingDuckLake> {
  const rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-branches-"))
  const lake = branchingLake(localDuckLakeOptions(rootDir))
  roots.set(lake, rootDir)
  return lake
}

async function closeLake(lake: BranchingDuckLake): Promise<void> {
  await lake.close()
  const rootDir = roots.get(lake)
  if (rootDir !== undefined) await rm(rootDir, { recursive: true, force: true })
}

runLakeBranchesContractSuite("DuckLakeStorage duckdb catalog, branches contract", {
  createStorage: createLake,
  teardown: closeLake,
  listMainFiles: (lake) => listLakeFiles(lake),
  listBranchFiles: (lake, name) => listLakeFiles(lake, name),
  age: ageLake,
})

const people = defineDataset("branches.people", {
  schema: [col("id", "string"), col("name", "string")],
  primaryKey: "id",
})

const notes = defineDataset("branches.notes", { schema: [col("id", "string")] })

const HOUR_MS = 60 * 60 * 1000

describe("DuckLakeStorage branches, duckdb catalog", () => {
  // DuckLake's orphan search deletes every file under a data path that its catalog does not name.
  // Main's never reaches a branch's files, which sit beside its data path, nor one a branch reads,
  // which main's schedule still names.
  // Red check: in DuckLakeMaintenance.keepFilesItDoesNotOwn, skip `branches.holdFiles`: main's
  // retention deletes the files the branch reads, and the branch's read fails.
  test("orphan deletion, on main or a branch, deletes nothing the other reads", async () => {
    const main = await createLake()
    try {
      await writePeople(main, "first", 200)
      await main.branches.create("feature/orphans")

      // Main replaces the files the branch reads; the branch writes files of its own.
      await writePeople(main, "second", 200)
      const branch = await main.branches.open("feature/orphans")
      try {
        await branch.createDataset(notes)
        const write = await branch.beginWrite({ dataset: notes, mode: "snapshot" })
        await write.writeRows(Array.from({ length: 200 }, (_, index) => ({ id: `n-${index}` })))
        await write.commit()
      } finally {
        await branch.close()
      }

      const mainFiles = await listLakeFiles(main)
      const branchFiles = await listLakeFiles(main, "feature/orphans")
      expect(branchFiles.length).toBeGreaterThan(0)
      await backdateFiles(roots.get(main) ?? "", 3 * HOUR_MS)

      const reopened = await main.branches.open("feature/orphans")
      try {
        for (let pass = 0; pass < 3; pass++) {
          for (const lake of [main, reopened]) {
            await ageLake(lake, 3 * HOUR_MS)
            await lake.maintenance.applyRetention({
              keepVersionsForMs: HOUR_MS,
              deleteFilesAfterMs: HOUR_MS,
            })
          }
        }

        const read = await readPeople(reopened)
        expect(read.map((row) => row.name)).toEqual(Array(200).fill("first"))
      } finally {
        await reopened.close()
      }

      const left = new Set(await listLakeFiles(main))
      expect(mainFiles.filter((file) => !left.has(file))).toEqual([])
      expect(await listLakeFiles(main, "feature/orphans")).toEqual(branchFiles)
    } finally {
      await closeLake(main)
    }
  })

  // Red check: in ducklake-branches.ts, skip `assertUnderstood` in DuckDbBranchCatalogs.copy. The
  // branch is then created, carrying the unknown table's paths as they are.
  test("refuses to branch a catalog with a table naming files it does not know", async () => {
    const main = await createLake()
    try {
      await writePeople(main, "first", 3)
      const runtime = await connectionsOf(main).attachedRuntime()
      await runtime.run(
        `CREATE TABLE ${duckLakeMetadataTableName(optionsOf(main), "ducklake_future_file")} (path VARCHAR, path_is_relative BOOLEAN)`
      )

      const refused = await main.branches.create("feature/future").catch((error: unknown) => error)

      expect(String(refused)).toContain("ducklake_future_file")
      expect(await main.branches.list()).toEqual([])
      const rootDir = roots.get(main) ?? ""
      expect((await readdir(rootDir)).filter((entry) => entry.includes(".branch-"))).toEqual([])
    } finally {
      await closeLake(main)
    }
  })

  test("a lake whose catalog is in memory has no branches", () => {
    const lake = branchingLake.bind(null, {
      catalog: { type: "duckdb", path: ":memory:" },
      dataPath: join(tmpdir(), "sixb-ducklake-branches-memory"),
    })
    expect(lake).toThrow()
  })
})

async function writePeople(
  lake: BranchingDuckLake | Awaited<ReturnType<BranchingDuckLake["branches"]["open"]>>,
  name: string,
  count: number
): Promise<void> {
  await lake.createDataset(people)
  const write = await lake.beginWrite({ dataset: people, mode: "snapshot" })
  await write.writeRows(Array.from({ length: count }, (_, index) => ({ id: `p-${index}`, name })))
  await write.commit()
}

async function readPeople(
  lake: Awaited<ReturnType<BranchingDuckLake["branches"]["open"]>>
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []
  for await (const row of lake.readRows({ datasetId: people.id })) rows.push(row)
  return rows
}

/** Makes every file under `root` look `ms` old, as DuckLake's orphan search reads its age. */
async function backdateFiles(root: string, ms: number): Promise<void> {
  const time = new Date(Date.now() - ms)
  const entries = await readdir(root, { recursive: true, withFileTypes: true })

  for (const entry of entries) {
    if (entry.isFile()) await utimes(join(entry.parentPath, entry.name), time, time)
  }
}
