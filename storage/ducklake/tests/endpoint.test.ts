import { afterEach, describe, expect, test } from "bun:test"
import { DuckLakeStorage, type DuckLakeStorageOptions } from "../src"

// A branch's sandbox reaches production's lake only where it said it connects: its PostgreSQL
// catalog and its object store. Guard check: set `endpoints` to `[]` in
// `DuckLakeStorage`'s constructor, and the lake lists nowhere.

test("says where its catalog and its object stores are", async () => {
  const lake = new DuckLakeStorage({
    catalog: { type: "postgres", host: "catalog.shop.internal", database: "lake", port: 6543 },
    dataPath: "s3://lake/data",
    secrets: [
      { type: "s3", name: "aws", endpoint: "s3.eu-west-3.amazonaws.com" },
      // MinIO over plain HTTP is reached over TCP, by host and port.
      { type: "s3", name: "minio", endpoint: "minio.shop.internal:9000", useSsl: false },
    ],
  })

  try {
    expect(lake.endpoints).toEqual([
      { name: "DuckLake catalog", url: "catalog.shop.internal:6543" },
      { name: "DuckLake files", url: "https://s3.eu-west-3.amazonaws.com" },
      { name: "DuckLake files", url: "minio.shop.internal:9000" },
    ])
  } finally {
    await lake.close()
  }
})

// Most lakes on S3 name no endpoint: DuckDB then reaches AWS at the bucket's own host, which a
// branch could not reach until the lake said so. Guard check: drop the `awsDataPathEndpoint` call
// from `duckLakeEndpoints` (`ducklake-storage.ts`).
describe("an s3:// data path at AWS", () => {
  const lakes: DuckLakeStorage[] = []

  afterEach(async () => {
    await Promise.all(lakes.splice(0).map((lake) => lake.close()))
  })

  const filesOf = (secrets: DuckLakeStorageOptions["secrets"]) => {
    const lake = new DuckLakeStorage({
      catalog: { type: "duckdb", path: ":memory:" },
      dataPath: "s3://shop-lake/data/",
      secrets,
    })
    lakes.push(lake)
    return lake.endpoints.map((endpoint) => endpoint.url)
  }

  test("says the bucket's host in the region of the secret that applies to it", () => {
    expect(
      filesOf([
        { type: "s3", name: "other", region: "us-west-2", scope: "s3://other-bucket" },
        { type: "s3", name: "lake", region: "eu-west-3", scope: "s3://shop-lake" },
      ])
    ).toEqual(["https://shop-lake.s3.eu-west-3.amazonaws.com"])
  })

  test("follows DuckDB's defaults: us-east-1, and the regional host in path style", () => {
    expect(filesOf([{ type: "s3", name: "lake" }])).toEqual([
      "https://shop-lake.s3.us-east-1.amazonaws.com",
    ])
    expect(filesOf([{ type: "s3", name: "lake", region: "eu-west-3", urlStyle: "path" }])).toEqual([
      "https://s3.eu-west-3.amazonaws.com",
    ])
  })

  test("says nothing it cannot know: a credential chain's region", () => {
    expect(filesOf([{ type: "s3", name: "lake", provider: "credential_chain" }])).toEqual([])
  })
})
