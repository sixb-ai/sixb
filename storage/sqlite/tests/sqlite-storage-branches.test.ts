import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runStorageBranchesContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"
import { SQLITE_BRANCH_EMPTIED_TABLES, SQLITE_BRANCH_KEPT_TABLES } from "../src/branches"
import { freshSqliteDatabase } from "../src/migrations"

const directories = new WeakMap<SqliteStorage, string>()

async function fileStorage(): Promise<SqliteStorage> {
  const directory = await mkdtemp(join(tmpdir(), "sixb-sqlite-branches-"))
  const storage = new SqliteStorage({ path: directory })
  for (const migrator of storage.migrators) await migrator.migrate()
  directories.set(storage, directory)
  return storage
}

async function disposeFileStorage(storage: SqliteStorage): Promise<void> {
  storage.close()
  const directory = directories.get(storage)
  if (directory) await rm(directory, { recursive: true, force: true })
}

runStorageBranchesContractSuite("SqliteStorage branches, on files", {
  createStorage: fileStorage,
  cleanup: disposeFileStorage,
})

runStorageBranchesContractSuite("SqliteStorage branches, in memory", {
  createStorage: async () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
})

describe("SqliteStorage branches", () => {
  test("every table is either kept by a branch or emptied, on purpose", () => {
    const db = freshSqliteDatabase()
    try {
      const tables = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name)
      const classified = new Set<string>([
        ...SQLITE_BRANCH_KEPT_TABLES,
        ...SQLITE_BRANCH_EMPTIED_TABLES,
      ])

      // A table a migration adds: decide whether a branch keeps it (its data) or starts without
      // it (sessions, credentials, conversations, run history, pending work), in `../src/branches`.
      expect(tables.filter((table) => !classified.has(table))).toEqual([])
    } finally {
      db.close()
    }
  })

  test("a branch is a directory of its own, and dropping it deletes its files", async () => {
    const storage = await fileStorage()
    try {
      await storage.branches!.create("feature/churn")
      const branch = await storage.branches!.open("feature/churn")
      await branch.ping()

      const root = join(directories.get(storage)!, "branches")
      const [directory] = await readdir(root)
      expect(directory).toMatch(/^feature_churn-[0-9a-f]{12}$/)
      expect(await readdir(join(root, directory!))).toEqual(
        expect.arrayContaining(["branch.json", "storage.sqlite", "storage.sqlite-wal"])
      )

      await storage.branches!.drop("feature/churn")
      expect(existsSync(join(root, directory!))).toBe(false)
    } finally {
      await disposeFileStorage(storage)
    }
  })

  test("a copy that stopped before its marker is ignored, refused, and replaced by create", async () => {
    const storage = await fileStorage()
    try {
      await storage.branches!.create("feature/churn")
      const root = join(directories.get(storage)!, "branches")
      const [directory] = await readdir(root)
      await storage.branches!.drop("feature/churn")

      // What a process that stopped during `create` leaves: the copy, without its marker.
      await mkdir(join(root, directory!), { recursive: true })
      await writeFile(join(root, directory!, "storage.sqlite"), "half a copy")

      expect(await storage.branches!.list()).toEqual([])
      expect(await storage.branches!.open("feature/churn").catch((error) => error)).toBeInstanceOf(
        Error
      )

      await storage.branches!.create("feature/churn")
      const branch = await storage.branches!.open("feature/churn")
      await branch.ping()
      expect(await storage.branches!.list()).toEqual(["feature/churn"])
    } finally {
      await disposeFileStorage(storage)
    }
  })

  test("a copy holding rows that point nowhere fails, and leaves nothing", async () => {
    const storage = await fileStorage()
    try {
      // Each copied commit names the copy's execution, since executions stay behind: a commit
      // naming one the copy does not hold is refused the same way.
      const file = join(directories.get(storage)!, "storage.sqlite")
      const db = new Database(file)
      try {
        db.run("PRAGMA foreign_keys = OFF")
        db.run(
          "INSERT INTO ontology_source_roots (id, version_id, project_id, root_key, staging_ordinal) VALUES (1, 404, 'p', 'k', 0)"
        )
      } finally {
        db.close()
      }

      const refused = await storage.branches!.create("feature/churn").catch((error) => error)
      expect(String(refused)).toContain("ontology_source_roots")
      expect(await readdir(join(directories.get(storage)!, "branches"))).toEqual([])
    } finally {
      await disposeFileStorage(storage)
    }
  })
})
