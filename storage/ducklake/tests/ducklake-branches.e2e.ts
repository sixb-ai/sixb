import { describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { col, defineDataset } from "@sixb/core"
import { runLakeBranchesContractSuite } from "@sixb/core/testing"
import { duckLakeMetadataTableName } from "../src/internal/sql"
import {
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
})

const people = defineDataset("branches.people", {
  schema: [col("id", "string"), col("name", "string")],
  primaryKey: "id",
})

const notes = defineDataset("branches.notes", { schema: [col("id", "string")] })

describe("DuckLakeStorage branches, duckdb catalog", () => {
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
