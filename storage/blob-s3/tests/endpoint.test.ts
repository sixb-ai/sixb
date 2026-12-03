import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { S3BlobStorage } from "../src"

// A branch's sandbox reaches production's files only where the storage said it connects. Guard
// check: set `endpoints` to `[]` in `S3BlobStorage`'s constructor.

const credentials = { bucket: "files", region: "us-east-1", accessKeyId: "k", secretAccessKey: "s" }

test("says where its endpoint is: an HTTPS origin, or a plain-HTTP store by host and port", () => {
  const r2 = new S3BlobStorage({
    ...credentials,
    endpoint: "https://acct.r2.cloudflarestorage.com/x",
  })
  const minio = new S3BlobStorage({ ...credentials, endpoint: "http://minio.shop.internal:9000" })

  expect(r2.endpoints).toEqual([{ name: "S3 files", url: "https://acct.r2.cloudflarestorage.com" }])
  expect(minio.endpoints).toEqual([{ name: "S3 files", url: "minio.shop.internal:9000" }])
})

// Most projects name no endpoint: the client then reaches AWS at the bucket's own host, which a
// branch could not reach until the storage said so. Guard check: declare `endpoint` only, not
// `this.api.defaultEndpoint`, in `S3BlobStorage`'s constructor.
describe("at AWS, with no endpoint", () => {
  const sdkSettings = [
    "S3_ENDPOINT",
    "AWS_ENDPOINT",
    "AWS_ENDPOINT_URL",
    "AWS_ENDPOINT_URL_S3",
    "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS",
    "AWS_USE_FIPS_ENDPOINT",
    "AWS_USE_DUALSTACK_ENDPOINT",
  ]
  const saved = Object.fromEntries(sdkSettings.map((name) => [name, process.env[name]]))

  beforeEach(() => {
    for (const name of sdkSettings) delete process.env[name]
  })

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  const at = (options: { bucket: string; pathStyle?: boolean }) =>
    new S3BlobStorage({ ...credentials, region: "eu-west-3", ...options }).endpoints

  test("says the bucket's virtual-hosted name in its region", () => {
    expect(at({ bucket: "shop-files" })).toEqual([
      { name: "S3 files", url: "https://shop-files.s3.eu-west-3.amazonaws.com" },
    ])
  })

  test("says the regional host where the SDK uses path style", () => {
    const regional = [{ name: "S3 files", url: "https://s3.eu-west-3.amazonaws.com" }]

    expect(at({ bucket: "shop-files", pathStyle: true })).toEqual(regional)
    expect(at({ bucket: "shop.files" })).toEqual(regional)
  })

  test("follows the SDK's FIPS setting", () => {
    process.env["AWS_USE_FIPS_ENDPOINT"] = "true"

    expect(at({ bucket: "shop-files" })).toEqual([
      { name: "S3 files", url: "https://shop-files.s3-fips.eu-west-3.amazonaws.com" },
    ])
  })
})
