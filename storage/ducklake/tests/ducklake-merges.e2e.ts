import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { change, col, defineDataset } from "@sixb/core"
import type { DuckLakeStorage, DuckLakeStorageOptions } from "../src"
import type {
  DuckDbExclusiveRuntime,
  DuckDbQueryRuntime,
  DuckDbRuntime,
} from "../src/internal/duckdb-runtime"
import { encodeDatasetTableName } from "../src/internal/names"
import { duckLakeMetadataTableName, qualifiedTableName } from "../src/internal/sql"
import { collectRows, createLocalDuckLakeStorage, localDuckLakeOptions } from "./test-utils"

interface DuckLakeStorageInternals {
  readonly connections: {
    runtime(): Promise<DuckDbRuntime>
    withAttachedRuntime<T>(run: (runtime: DuckDbQueryRuntime) => Promise<T>): Promise<T>
  }
}

describe.each(["duckdb", "sqlite"] as const)("DuckLakeStorage %s keyed merges", (catalog) => {
  let rootDir: string
  let options: DuckLakeStorageOptions
  let storage: DuckLakeStorage

  const invoices = defineDataset("raw.erp.merge_invoices", {
    schema: [
      col("id", "string"),
      col("status", "string"),
      col("note", "string", { nullable: true }),
    ],
    primaryKey: "id",
  })

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-merges-"))
    options = localDuckLakeOptions(rootDir, catalog)
    storage = createLocalDuckLakeStorage(rootDir, catalog)
    await storage.createDataset(invoices)
  })

  afterEach(async () => {
    await storage.close()
    await rm(rootDir, { recursive: true, force: true })
  })

  test("commits one snapshot and reopens complete merge version metadata", async () => {
    const snapshotsAfterCreate = await snapshotCount(storage, options)

    const initialNoOp = await storage.beginMerge({ dataset: invoices })
    expect(await initialNoOp.commit()).toEqual({ outcome: "unchanged", version: null })
    expect(await snapshotCount(storage, options)).toBe(snapshotsAfterCreate)

    const seed = await storage.beginWrite({ dataset: invoices, mode: "snapshot" })
    await seed.writeRows([
      { id: "inv_1", status: "open", note: null },
      { id: "inv_2", status: "open", note: null },
    ])
    const seedVersion = await seed.commit()
    const snapshotsAfterSeed = await snapshotCount(storage, options)

    const merge = await storage.beginMerge({
      dataset: invoices,
      producer: { kind: "sync", id: "sync-invoices", runId: "run_1" },
      inputs: [{ datasetId: "raw.erp.invoice_changes", versionId: "cursor_1" }],
    })
    await merge.writeChanges([
      change.upsert({ id: "inv_1", status: "paid", note: "settled" }),
      change.delete({ id: "inv_2" }),
      change.upsert({ id: "inv_3", status: "open", note: null }),
    ])
    const runtime = await internals(storage).connections.runtime()
    const { result, statements } = await captureExclusiveSql(runtime, () =>
      merge.commit({ commitMessage: "apply invoice changes" })
    )

    expect(result.outcome).toBe("created")
    if (result.outcome !== "created") {
      throw new Error("Expected DuckLake merge to create a version")
    }
    expect(result.version).toMatchObject({
      mode: "merge",
      parentVersionId: seedVersion.versionId,
      rowCount: 2,
      producer: { kind: "sync", id: "sync-invoices", runId: "run_1" },
      inputs: [{ datasetId: "raw.erp.invoice_changes", versionId: "cursor_1" }],
    })
    expect(await snapshotCount(storage, options)).toBe(snapshotsAfterSeed + 1)
    expect(await latestCommitMessage(storage, options)).toBe("apply invoice changes")
    // Each key is staged once, so the staged changes are final and read where they are staged.
    // Red check: always copy the final changes; the window that keeps each key's last runs.
    expect(statements.filter((sql) => sql.includes("row_number() OVER"))).toHaveLength(0)
    expect(statements.filter((sql) => sql.includes("CREATE TEMP VIEW"))).toHaveLength(1)
    expect(statements.some((sql) => sql.includes("max_key_count"))).toBe(false)
    expect(await openStagingSessions(storage)).toBe(0)
    await expect(
      collectRows(storage.readRows({ datasetId: invoices.id, versionId: seedVersion.versionId }))
    ).resolves.toEqual([
      { id: "inv_1", status: "open", note: null },
      { id: "inv_2", status: "open", note: null },
    ])

    const noOp = await storage.beginMerge({ dataset: invoices })
    await noOp.writeChanges([
      change.upsert({ id: "inv_1", status: "paid", note: "settled" }),
      change.delete({ id: "missing" }),
    ])
    expect(await noOp.commit()).toMatchObject({
      outcome: "unchanged",
      version: { versionId: result.version.versionId },
    })
    expect(await snapshotCount(storage, options)).toBe(snapshotsAfterSeed + 1)

    await storage.close()
    storage = createLocalDuckLakeStorage(rootDir, catalog)

    await expect(storage.getLatestVersion(invoices.id)).resolves.toMatchObject({
      versionId: result.version.versionId,
      mode: "merge",
      parentVersionId: seedVersion.versionId,
      rowCount: 2,
      producer: { kind: "sync", id: "sync-invoices", runId: "run_1" },
      inputs: [{ datasetId: "raw.erp.invoice_changes", versionId: "cursor_1" }],
    })
    await expect(collectRows(storage.readRows({ datasetId: invoices.id }))).resolves.toEqual([
      { id: "inv_1", status: "paid", note: "settled" },
      { id: "inv_3", status: "open", note: null },
    ])
  })

  // Red check: drop the insert's ORDER BY, or order it by the staged sequence instead of the first
  // one; a key staged twice then goes in last. Or compare rows with `<>` instead of IS DISTINCT
  // FROM in datasetRowDifferenceSql; the notes set from or to null then stay as they were.
  for (const repeated of [false, true]) {
    test(`inserts every changed row, in the order keys were first staged${repeated ? ", a key staged twice" : ""}`, async () => {
      const lines = defineDataset("raw.erp.merge_lines", {
        schema: [
          col("invoiceId", "string"),
          col("lineId", "string"),
          col("note", "string", { nullable: true }),
        ],
        primaryKey: ["invoiceId", "lineId"],
      })
      const line = (invoiceId: string, lineId: string, note: string | null) => ({
        invoiceId,
        lineId,
        note,
      })
      const seeded = Array.from({ length: 8 }, (_, index) =>
        line("a", String(index), index % 2 === 0 ? null : "kept")
      )
      const added = (from: number) =>
        Array.from({ length: 500 }, (_, index) => line("b", String(from + index), null))

      await storage.createDataset(lines)
      const empty = await storage.beginMerge({ dataset: lines })
      await empty.writeChanges([])
      expect(await empty.commit()).toEqual({ outcome: "unchanged", version: null })

      const seed = await storage.beginMerge({ dataset: lines })
      await seed.writeChanges(seeded.map((row) => change.upsert(row)))
      await seed.commit()

      // Past a staging batch of 1,000 changes.
      const merge = await storage.beginMerge({ dataset: lines })
      await merge.writeChanges([
        change.upsert(line("a", "5", "first")),
        ...added(0).map((row) => change.upsert(row)),
        change.upsert(line("a", "1", null)),
        change.upsert(line("a", "2", "set")),
        change.upsert(line("a", "3", "kept")),
        change.delete({ invoiceId: "a", lineId: "4" }),
        // Keys whose columns joined would be the same.
        change.upsert(line("a", "10", "new")),
        change.upsert(line("a1", "0", "new")),
        ...added(500).map((row) => change.upsert(row)),
        ...(repeated ? [change.upsert(line("a", "5", "last"))] : []),
      ])
      const result = await merge.commit()

      // Rows left as they were keep their place; the others go in after them, by first staging.
      const expected = [
        ...[0, 3, 6, 7].map((index) => seeded[index]),
        line("a", "5", repeated ? "last" : "first"),
        ...added(0),
        line("a", "1", null),
        line("a", "2", "set"),
        line("a", "10", "new"),
        line("a1", "0", "new"),
        ...added(500),
      ]
      expect(result).toMatchObject({ outcome: "created", version: { rowCount: expected.length } })
      expect(await collectRows(storage.readRows({ datasetId: lines.id }))).toEqual(expected)
    })
  }

  // Regression proof: read dataset tables through duckdb_tables() in
  // ducklake-current-dataset-definitions.ts, or read the definition in its own lease in
  // beginMerge or commitMerge. The merge then loads DuckLake's catalog for each definition read,
  // or attaches a DuckDB-file catalog four times.
  test("a merge reads its definition from catalog rows and attaches the catalog twice", async () => {
    const seed = await storage.beginMerge({ dataset: invoices })
    await seed.writeChanges([change.upsert({ id: "inv_1", status: "open", note: null })])
    await seed.commit()

    const statements = await recordStatements(storage)
    try {
      const merge = await storage.beginMerge({ dataset: invoices })
      await merge.writeChanges([change.upsert({ id: "inv_1", status: "paid", note: null })])
      expect((await merge.commit()).outcome).toBe("created")
    } finally {
      statements.stop()
    }

    expect(statements.sql.filter((sql) => /\bduckdb_tables\s*\(/i.test(sql))).toEqual([])
    // A SQLite catalog stays attached between reads, and attaches once.
    expect(statements.sql.filter((sql) => /^\s*ATTACH\b/i.test(sql)).length).toBeLessThanOrEqual(2)
  })

  test("rejects a corrupted duplicate baseline and cleans the staging table", async () => {
    const seed = await storage.beginWrite({ dataset: invoices, mode: "snapshot" })
    await seed.writeRows([{ id: "inv_1", status: "open", note: null }])
    await seed.commit()

    const table = qualifiedTableName(options, encodeDatasetTableName(invoices.id))
    await internals(storage).connections.withAttachedRuntime((runtime) =>
      runtime.run(`INSERT INTO ${table} VALUES ('inv_1', 'paid', NULL)`)
    )
    const versionsBeforeMerge = await storage.listVersions(invoices.id)

    const merge = await storage.beginMerge({ dataset: invoices })
    await merge.writeChanges([change.delete({ id: "inv_1" })])
    await expect(merge.commit()).rejects.toThrow("current baseline contains duplicate primary key")

    expect(await storage.listVersions(invoices.id)).toEqual(versionsBeforeMerge)
    await expect(collectRows(storage.readRows({ datasetId: invoices.id }))).resolves.toEqual([
      { id: "inv_1", status: "open", note: null },
      { id: "inv_1", status: "paid", note: null },
    ])
    expect(await openStagingSessions(storage)).toBe(0)
  })

  test("rolls back deletes when the matching insert fails", async () => {
    // Regression guard: the injected insert failure happens after merge deletes have run. Without
    // the shared transaction, inv_1 would disappear even though commit rejects.
    const seed = await storage.beginWrite({ dataset: invoices, mode: "snapshot" })
    await seed.writeRows([
      { id: "inv_1", status: "open", note: null },
      { id: "inv_2", status: "open", note: null },
    ])
    const seedVersion = await seed.commit()

    const merge = await storage.beginMerge({ dataset: invoices })
    await merge.writeChanges([
      change.upsert({ id: "inv_1", status: "paid", note: null }),
      change.upsert({ id: "inv_3", status: "open", note: null }),
    ])

    const runtime = await internals(storage).connections.runtime()
    const table = qualifiedTableName(options, encodeDatasetTableName(invoices.id))
    const insertError = new Error("simulated merge insert failure")
    const restoreRuntime = failNextInsert(runtime, table, insertError)
    try {
      await expect(merge.commit()).rejects.toBe(insertError)
    } finally {
      restoreRuntime()
    }

    expect(await storage.getLatestVersion(invoices.id)).toMatchObject({
      versionId: seedVersion.versionId,
    })
    expect(await storage.listVersions(invoices.id)).toHaveLength(1)
    await expect(collectRows(storage.readRows({ datasetId: invoices.id }))).resolves.toEqual([
      { id: "inv_1", status: "open", note: null },
      { id: "inv_2", status: "open", note: null },
    ])
    expect(await openStagingSessions(storage)).toBe(0)
  })

  test("preserves ordering across staging batches and writeChanges calls", async () => {
    const merge = await storage.beginMerge({ dataset: invoices })

    async function* changes() {
      for (let index = 0; index < 1_001; index += 1) {
        yield change.upsert({ id: `inv_${index}`, status: "open", note: null })
      }
    }

    await merge.writeChanges(changes())
    await merge.writeChanges([
      change.upsert({ id: "inv_0", status: "paid", note: null }),
      change.delete({ id: "inv_1000" }),
    ])
    const result = await merge.commit()

    expect(result).toMatchObject({ outcome: "created", version: { rowCount: 1_000 } })
    const rows = await collectRows(storage.readRows({ datasetId: invoices.id }))
    expect(rows).toHaveLength(1_000)
    expect(rows[0]).toEqual({ id: "inv_0", status: "paid", note: null })
    expect(rows.at(-1)).toEqual({ id: "inv_999", status: "open", note: null })
  })

  test("rolls back source revisions and tombstones when row insertion fails", async () => {
    // Regression proof: commit source state outside the row transaction; the later v2/v4
    // upserts will be incorrectly ignored after the injected insert failure.
    const dataset = defineDataset("source.atomic", {
      schema: [col("id", "string"), col("revision", "int64"), col("name", "string")],
      primaryKey: "id",
      sequenceBy: "revision",
    })
    await storage.createDataset(dataset)
    const seed = await storage.beginMerge({ dataset })
    await seed.writeChanges([change.upsert({ id: "42", revision: 1, name: "Sam" })])
    await seed.commit()
    const failed = await storage.beginMerge({ dataset })
    await failed.writeChanges([
      change.upsert({ id: "42", revision: 3, name: "Ada" }),
      change.delete({ id: "gone" }, { sequence: 5 }),
    ])
    const runtime = await internals(storage).connections.runtime()
    const failure = new Error("source row insert failed")
    const restore = failNextInsert(
      runtime,
      qualifiedTableName(options, encodeDatasetTableName(dataset.id)),
      failure
    )
    try {
      await expect(failed.commit()).rejects.toBe(failure)
    } finally {
      restore()
    }
    const next = await storage.beginMerge({ dataset })
    await next.writeChanges([
      change.upsert({ id: "42", revision: 2, name: "Lin" }),
      change.upsert({ id: "gone", revision: 4, name: "Gone" }),
    ])
    await next.commit()
    expect(await collectRows(storage.readRows({ datasetId: dataset.id }))).toEqual([
      { id: "42", revision: "2", name: "Lin" },
      { id: "gone", revision: "4", name: "Gone" },
    ])
  })

  test("bounds source metadata batches and rolls back conflicts across batches", async () => {
    // Regression proof: remove LIMIT 1000 from the staged metadata query. The result bound fails.
    const dataset = defineDataset("source.batches", {
      schema: [col("id", "string"), col("revision", "int64"), col("name", "string")],
      primaryKey: "id",
      sequenceBy: "revision",
    })
    await storage.createDataset(dataset)
    const changes = Array.from({ length: 2001 }, (_, index) =>
      change.upsert({ id: String(index), revision: 1, name: "original" })
    )
    const failed = await storage.beginMerge({ dataset })
    await failed.writeChanges(changes)
    await failed.writeChanges([change.upsert({ id: "0", revision: 1, name: "conflict" })])
    await expect(failed.commit()).rejects.toThrow("conflicting content")
    expect(await storage.getLatestVersion(dataset.id)).toBeNull()
    expect(await openStagingSessions(storage)).toBe(0)

    const merge = await storage.beginMerge({ dataset })
    await merge.writeChanges(changes)
    await merge.writeChanges([
      change.upsert({ id: "0", revision: 2, name: "newer" }),
      change.upsert({ id: "0", revision: 0, name: "stale" }),
      change.delete({ id: "2000" }, { sequence: 2 }),
    ])
    const runtime = await internals(storage).connections.runtime()
    const captured = await captureExclusiveSql(runtime, () => merge.commit())
    expect(captured.maxQueryRows).toBeGreaterThan(0)
    expect(captured.maxQueryRows).toBeLessThanOrEqual(1000)
    expect(captured.result).toMatchObject({ outcome: "created", version: { rowCount: 2000 } })
    const rows = await collectRows(storage.readRows({ datasetId: dataset.id }))
    expect(rows.find((row) => row.id === "0")?.name).toBe("newer")
    expect(rows.some((row) => row.id === "2000")).toBe(false)
    expect(await openStagingSessions(storage)).toBe(0)
  })
})

function internals(storage: DuckLakeStorage): DuckLakeStorageInternals {
  return storage as unknown as DuckLakeStorageInternals
}

async function snapshotCount(
  storage: DuckLakeStorage,
  options: DuckLakeStorageOptions
): Promise<number> {
  return internals(storage).connections.withAttachedRuntime(async (runtime) => {
    const snapshots = duckLakeMetadataTableName(options, "ducklake_snapshot")
    const [row] = await runtime.query(`SELECT count(*) AS snapshot_count FROM ${snapshots}`)
    return Number(row?.snapshot_count ?? 0)
  })
}

async function latestCommitMessage(
  storage: DuckLakeStorage,
  options: DuckLakeStorageOptions
): Promise<string | null> {
  return internals(storage).connections.withAttachedRuntime(async (runtime) => {
    const snapshotChanges = duckLakeMetadataTableName(options, "ducklake_snapshot_changes")
    const [row] = await runtime.query(`
      SELECT commit_message
      FROM ${snapshotChanges}
      ORDER BY snapshot_id DESC
      LIMIT 1
    `)
    return typeof row?.commit_message === "string" ? row.commit_message : null
  })
}

/**
 * Sessions left open: a merge stages its changes in a temp table on a session of its own, and
 * closing the session drops the table with its connection.
 */
async function openStagingSessions(storage: DuckLakeStorage): Promise<number> {
  const runtime = await internals(storage).connections.runtime()
  return (runtime as unknown as { readonly sessions: ReadonlySet<unknown> }).sessions.size
}

function failNextInsert(runtime: DuckDbRuntime, targetTable: string, error: Error): () => void {
  const originalWithExclusive = runtime.withExclusive.bind(runtime)
  let failed = false

  runtime.withExclusive = (useRuntime, session) =>
    originalWithExclusive(
      (exclusiveRuntime) =>
        useRuntime(
          wrapExclusiveRuntime(exclusiveRuntime, async (sql, values) => {
            if (!failed && sql.includes(`INSERT INTO ${targetTable}`)) {
              failed = true
              throw error
            }
            await exclusiveRuntime.run(sql, values)
          })
        ),
      session
    )

  return () => {
    runtime.withExclusive = originalWithExclusive
  }
}

function wrapExclusiveRuntime(
  runtime: DuckDbExclusiveRuntime,
  run: DuckDbExclusiveRuntime["run"]
): DuckDbExclusiveRuntime {
  return {
    run,
    runStatements: (statements) => runtime.runStatements(statements),
    query: (sql, values) => runtime.query(sql, values),
    withAppender: (tableName, useAppender) => runtime.withAppender(tableName, useAppender),
    discard: () => runtime.discard(),
    interruptedBy: (signal) => runtime.interruptedBy(signal),
  }
}

async function captureExclusiveSql<T>(
  runtime: DuckDbRuntime,
  run: () => Promise<T>
): Promise<{
  readonly result: T
  readonly statements: readonly string[]
  readonly maxQueryRows: number
}> {
  const originalWithExclusive = runtime.withExclusive.bind(runtime)
  const statements: string[] = []
  let maxQueryRows = 0

  runtime.withExclusive = (useRuntime, session) =>
    originalWithExclusive(
      (exclusiveRuntime) =>
        useRuntime({
          run: async (sql, values) => {
            statements.push(sql)
            await exclusiveRuntime.run(sql, values)
          },
          runStatements: async (sqlStatements) => {
            statements.push(...sqlStatements)
            await exclusiveRuntime.runStatements(sqlStatements)
          },
          query: async (sql, values) => {
            statements.push(sql)
            const rows = await exclusiveRuntime.query(sql, values)
            maxQueryRows = Math.max(maxQueryRows, rows.length)
            return rows
          },
          withAppender: (tableName, useAppender) =>
            exclusiveRuntime.withAppender(tableName, useAppender),
          discard: () => exclusiveRuntime.discard(),
          interruptedBy: (signal) => exclusiveRuntime.interruptedBy(signal),
        }),
      session
    )

  try {
    const result = await run()
    return { result, statements, maxQueryRows }
  } finally {
    runtime.withExclusive = originalWithExclusive
  }
}

/** Every statement the provider's runtime runs, exclusive sections included, until stopped. */
async function recordStatements(storage: DuckLakeStorage) {
  const runtime = await (storage as unknown as DuckLakeStorageInternals).connections.runtime()
  const sql: string[] = []
  const original = {
    run: runtime.run,
    runStatements: runtime.runStatements,
    query: runtime.query,
    withExclusive: runtime.withExclusive,
  }

  runtime.run = (statement, values) => {
    sql.push(statement)
    return original.run.call(runtime, statement, values)
  }
  runtime.runStatements = (statements) => {
    sql.push(...statements)
    return original.runStatements.call(runtime, statements)
  }
  runtime.query = (statement, values) => {
    sql.push(statement)
    return original.query.call(runtime, statement, values)
  }
  const withExclusive = original.withExclusive.bind(runtime)
  runtime.withExclusive = (use, session) =>
    withExclusive(
      (exclusive) =>
        use({
          run: (statement, values) => {
            sql.push(statement)
            return exclusive.run(statement, values)
          },
          runStatements: (statements) => {
            sql.push(...statements)
            return exclusive.runStatements(statements)
          },
          query: (statement, values) => {
            sql.push(statement)
            return exclusive.query(statement, values)
          },
          withAppender: exclusive.withAppender.bind(exclusive),
          discard: () => exclusive.discard(),
          interruptedBy: (signal) => exclusive.interruptedBy(signal),
        }),
      session
    )

  return {
    sql,
    stop: () => Object.assign(runtime, original),
  }
}
