import { expect, test } from "bun:test"
import { AzureBlobStorage } from "../src"

// A branch's sandbox reaches production's files only where the storage said it connects. Guard
// check: set `endpoints` to `[]` in `AzureBlobStorage`'s constructor.

test("says where its account is, Azurite's plain HTTP by host and port", () => {
  const azurite = new AzureBlobStorage({
    container: "files",
    connectionString: [
      "DefaultEndpointsProtocol=http",
      "AccountName=devstoreaccount1",
      `AccountKey=${btoa("fixture-key")}`,
      "BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1",
    ].join(";"),
  })

  expect(azurite.endpoints).toEqual([{ name: "Azure Blob Storage", url: "127.0.0.1:10000" }])
})
