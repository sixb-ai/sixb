import { describe, expect, test } from "bun:test"
import type { DuckDbRuntime } from "../src/internal/duckdb-runtime"
import { deleteFilesUnder, siblingRoot } from "../src/internal/lake-files"

describe("siblingRoot", () => {
  test("sits beside the data path, in the same bucket or container", () => {
    for (const [dataPath, sibling] of [
      ["/var/lake/", "/var/lake-branches/"],
      ["s3://bucket/lake", "s3://bucket/lake-branches/"],
      ["az://container/lake/", "az://container/lake-branches/"],
      [
        "az://account.blob.core.windows.net/container/lake/",
        "az://account.blob.core.windows.net/container/lake-branches/",
      ],
      [
        "abfss://container@account.dfs.core.windows.net/lake/",
        "abfss://container@account.dfs.core.windows.net/lake-branches/",
      ],
      // A bucket may have a dot in its name: only Azure puts an account before the container.
      ["s3://my.bucket/lake/", "s3://my.bucket/lake-branches/"],
    ] as const) {
      expect(siblingRoot(dataPath, "branches")).toBe(sibling)
    }
  })

  test("a bucket's or a container's root has no sibling", () => {
    for (const dataPath of [
      "s3://bucket/",
      "az://container/",
      "azure://account.blob.core.windows.net/container/",
      "abfss://account.dfs.core.windows.net/container/",
      "abfss://container@account.dfs.core.windows.net/",
    ]) {
      expect(() => siblingRoot(dataPath, "branches")).toThrow("Give it a prefix")
    }
  })
})

describe("deleteFilesUnder", () => {
  // DuckDB would list, and DuckLake delete, what the wildcard matches in other directories.
  test("refuses a wildcard in an Azure path before it reaches DuckDB", async () => {
    const runtime = {
      withConnection: () => Promise.reject(new Error("reached DuckDB")),
    } as unknown as DuckDbRuntime

    for (const root of ["az://lake/tenant-*/x/", "az://lake/a?/x/", "abfss://lake/[ab]/x/"]) {
      const refused = await deleteFilesUnder({}, runtime, root).catch((error) => error)
      expect(String(refused)).toContain("cannot contain")
    }
  })

  test("refuses a storage it cannot delete from", async () => {
    const refused = await deleteFilesUnder({}, {} as DuckDbRuntime, "hf://lake/x/").catch(
      (error) => error
    )
    expect(String(refused)).toContain("'hf://lake/x/' is on none of them")
  })
})
