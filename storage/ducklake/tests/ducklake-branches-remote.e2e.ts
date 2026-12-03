import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { col, defineDataset } from "@sixb/core"
import { runLakeBranchesContractSuite } from "@sixb/core/testing"
import type { DuckLakeStorageOptions } from "../src"
import { ageLake, type BranchingDuckLake, branchingLake, listLakeFiles } from "./branch-files"
import { collectRows } from "./test-utils"

// A PostgreSQL catalog branches into a schema beside main's, in the same database. Files stay
// where main keeps them, on a local path or on S3, and a branch's own go beside main's data path.

const roots = new WeakMap<BranchingDuckLake, string>()

async function createLake(data: "local" | "s3"): Promise<BranchingDuckLake> {
  const rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-branches-remote-"))
  const lake = branchingLake(postgresOptions(rootDir, data))
  roots.set(lake, rootDir)
  return lake
}

async function closeLake(lake: BranchingDuckLake): Promise<void> {
  await lake.close()
  const rootDir = roots.get(lake)
  if (rootDir !== undefined) await rm(rootDir, { recursive: true, force: true })
}

for (const data of ["local", "s3"] as const) {
  runLakeBranchesContractSuite(`DuckLakeStorage postgres catalog, ${data} files, branches`, {
    createStorage: () => createLake(data),
    teardown: closeLake,
    listMainFiles: (lake) => listLakeFiles(lake),
    listBranchFiles: (lake, name) => listLakeFiles(lake, name),
    age: ageLake,
  })
}

const people = defineDataset("branches.remote.people", {
  schema: [col("id", "string"), col("name", "string")],
  primaryKey: "id",
})

describe("DuckLakeStorage postgres catalog, branches", () => {
  // Rows a PostgreSQL catalog keeps inlined are encoded (strings as bytea): the copy carries them
  // as they are, and the branch decodes them as main does.
  test("a branch reads rows main kept in its catalog", async () => {
    const main = await createLake("local")
    try {
      await main.createDataset(people)
      const write = await main.beginWrite({ dataset: people, mode: "snapshot" })
      await write.writeRows([{ id: "p-1", name: "Zoë, with ünïcode" }])
      await write.commit()

      await main.branches.create("feature/inlined")
      const branch = await main.branches.open("feature/inlined")
      try {
        expect(await collectRows(branch.readRows({ datasetId: people.id }))).toEqual([
          { id: "p-1", name: "Zoë, with ünïcode" },
        ])
      } finally {
        await branch.close()
      }
    } finally {
      await closeLake(main)
    }
  })

  test("a name whose schema would pass PostgreSQL's 63 bytes still names one branch", async () => {
    const main = await createLake("local")
    try {
      await main.createDataset(people)
      const long = `feature/${"a-very-long-branch-name-".repeat(6)}`

      await main.branches.create(long)
      await main.branches.create(`${long}-2`)

      expect(await main.branches.list()).toEqual([long, `${long}-2`])
      const branch = await main.branches.open(long)
      await branch.close()
      await main.branches.drop(long)
      expect(await main.branches.list()).toEqual([`${long}-2`])
    } finally {
      await closeLake(main)
    }
  })
})

function postgresOptions(rootDir: string, data: "local" | "s3"): DuckLakeStorageOptions {
  const id = randomUUID().replaceAll("-", "_").slice(0, 12)
  const bucket = process.env.SIXB_DUCKLAKE_S3_BUCKET ?? "sixb-ducklake"

  return {
    catalog: {
      type: "postgres",
      host: process.env.SIXB_DUCKLAKE_POSTGRES_HOST ?? "127.0.0.1",
      port: Number(process.env.SIXB_DUCKLAKE_POSTGRES_PORT ?? "54331"),
      database: process.env.SIXB_DUCKLAKE_POSTGRES_DATABASE ?? "postgres",
      user: process.env.SIXB_DUCKLAKE_POSTGRES_USER ?? "postgres",
      password: process.env.SIXB_DUCKLAKE_POSTGRES_PASSWORD ?? "test",
      metadataSchema: `lake_${id}`,
    },
    ...(data === "local"
      ? { dataPath: join(rootDir, "data") }
      : {
          dataPath: `s3://${bucket}/branches-${id}/`,
          secrets: [
            {
              type: "s3",
              keyId: process.env.SIXB_DUCKLAKE_S3_KEY_ID ?? "sixb",
              secret: process.env.SIXB_DUCKLAKE_S3_SECRET ?? "sixb-secret",
              region: "us-east-1",
              endpoint: process.env.SIXB_DUCKLAKE_S3_ENDPOINT ?? "127.0.0.1:19000",
              urlStyle: "path",
              useSsl: false,
              scope: `s3://${bucket}`,
            },
          ],
        }),
  }
}
