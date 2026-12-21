import { describe, expect, test } from "bun:test"
import { availableParallelism } from "node:os"
import { readConnectionBudget } from "@sixb/core/internal/machine"
import type { DuckLakeCatalogOptions } from "../src"
import { defaultDuckDbLimits, resolveMaxConcurrentOperations } from "../src/internal/lake-limits"

const postgres = { type: "postgres", host: "127.0.0.1", database: "lake" } as const

/** What the cores of the machine running the tests allow. */
const byCores = (operations: number) => Math.min(availableParallelism(), operations)

describe("DuckDB's limits", () => {
  test("give a thread to each 256 MiB of the memory limit, up to the cores", () => {
    // Red check: take every core in defaultDuckDbLimits; eight threads in 1 GiB then fail four
    // aggregations side by side with "Out of Memory Error", now and then.
    const threads = (memory_limit: string) => Number(defaultDuckDbLimits({ memory_limit }).threads)

    expect(threads("100MB")).toBe(1)
    expect(threads("512MiB")).toBe(byCores(2))
    expect(threads("1TB")).toBe(availableParallelism())
  })
})

describe("lake operations at once", () => {
  test("only a PostgreSQL catalog runs several, whatever the option says", () => {
    // Red check: drop the catalog check from resolveMaxConcurrentOperations. On a SQLite catalog, a
    // write then runs beside an automatic compaction, and now and then one of them fails with
    // "database is locked": loop "sqlite: ages a version" in ducklake-maintenance.e2e.ts.
    const operations = (catalog: DuckLakeCatalogOptions) =>
      resolveMaxConcurrentOperations({ catalog, maxConcurrentOperations: 3 })

    expect(operations(postgres)).toBe(3)
    expect(operations({ type: "sqlite", path: "lake.sqlite" })).toBe(1)
    expect(operations({ type: "duckdb", path: "lake.ducklake" })).toBe(1)
    expect(operations({ type: "quack", host: "localhost", token: "token" })).toBe(1)
    expect(operations({ type: "custom", uri: "sqlite:lake.sqlite" })).toBe(1)
  })

  test("fit in DuckDB's memory limit", () => {
    // Red check: drop byMemory from defaultOperations; a 512 MB limit then runs four operations,
    // which fail with "Out of Memory Error" where one after the other they succeed.
    const operations = (memory_limit: string) =>
      resolveMaxConcurrentOperations({ catalog: postgres, duckdb: { config: { memory_limit } } })

    expect(operations("200MB")).toBe(1)
    expect(operations("512 MiB")).toBe(byCores(2))
    expect(operations("0.75gib")).toBe(byCores(3))
    expect(operations("64GB")).toBe(byCores(4))
  })

  test("fit in the catalog connections the project allows", () => {
    // Red check: drop byCatalog from defaultOperations; a pool of 4 then opens up to 8 connections.
    const operations = (maxConnections: number) =>
      resolveMaxConcurrentOperations({
        catalog: postgres,
        duckdb: { config: { memory_limit: "64GB" } },
        postgresPool: { maxConnections },
      })

    expect(operations(1)).toBe(1)
    expect(operations(3)).toBe(1)
    expect(operations(4)).toBe(byCores(2))
    expect(operations(100)).toBe(byCores(4))
  })

  test("take no more of a PostgreSQL catalog's connections than the process's budget gives", () => {
    // Red check: drop the budget from resolveMaxConcurrentOperations' default; a web server then
    // runs 4 operations, whose 8 catalog connections are more than its whole budget of 6.
    const operations = (env: Record<string, string>, maxConcurrentOperations?: number) =>
      resolveMaxConcurrentOperations(
        {
          catalog: postgres,
          duckdb: { config: { memory_limit: "64GB" } },
          ...(maxConcurrentOperations === undefined ? {} : { maxConcurrentOperations }),
        },
        () => readConnectionBudget(env)
      )

    expect(operations({ SIXB_ROLE: "web" })).toBe(1)
    expect(operations({ SIXB_ROLE: "worker-group" })).toBe(byCores(2))
    expect(operations({ SIXB_DB_CONNECTIONS: "30" })).toBe(byCores(4))

    // The project's own number wins over a role's, but not over the operator's.
    expect(operations({ SIXB_ROLE: "web" }, 3)).toBe(3)
    expect(operations({ SIXB_DB_CONNECTIONS: "14" }, 3)).toBe(3)
    expect(() => operations({ SIXB_DB_CONNECTIONS: "10" }, 3)).toThrow(
      "maxConcurrentOperations: 3 does not fit SIXB_DB_CONNECTIONS=10, which gives the lake 2 operation(s) (4 catalog connections) beside the storage's: 3 hold up to 6. Raise SIXB_DB_CONNECTIONS to 14"
    )
    expect(() => operations({ SIXB_DB_CONNECTIONS: "40" }, 5)).toThrow(
      "A budget gives the lake 4 operations at most"
    )
  })

  test("leave the budget alone on a catalog that is not PostgreSQL", () => {
    const unread = () => {
      throw new Error("The budget was read.")
    }

    expect(
      resolveMaxConcurrentOperations({ catalog: { type: "sqlite", path: "lake.sqlite" } }, unread)
    ).toBe(1)
  })

  test("rejects a limit that is not a positive integer", () => {
    for (const maxConcurrentOperations of [0, 1.5]) {
      expect(() =>
        resolveMaxConcurrentOperations({ catalog: postgres, maxConcurrentOperations })
      ).toThrow("maxConcurrentOperations must be a positive integer")
    }
  })
})
