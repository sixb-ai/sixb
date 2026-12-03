import { expect, test } from "bun:test"
import {
  type BlobStorage,
  type BranchEndpoint,
  InMemoryBlobStorage,
} from "@sixb/core/blob-storage/server"
import type { Broker } from "@sixb/core/broker"
import { InMemoryBroker } from "@sixb/core/broker"
import { providerEndpointsOf } from "@sixb/core/internal/branches"
import type { Queues } from "@sixb/core/queues"
import { InMemoryQueues } from "@sixb/core/queues"
import { namespaceBroker, namespaceQueues } from "../src/branch-mode/transport"

// A branch's sandbox reaches only where production's providers declare they connect, on their own
// `endpoints`. The branch worker reads them back from the host.

test("reads where each of a project's five providers connects, each place once", () => {
  const host = {
    storage: { endpoints: [{ name: "PostgreSQL", url: "DB.shop.internal:5432" }] },
    lakeStorage: { endpoints: [{ name: "Lake files", url: "https://lake.shop.test/bucket" }] },
    blobStorage: { endpoints: [{ name: "Files", url: "https://lake.shop.test/other" }] },
    broker: { endpoints: [{ name: "Redis", url: "10.0.0.8:6379" }] },
    queues: {},
  }

  expect(providerEndpointsOf(host)).toEqual([
    { name: "PostgreSQL", url: "db.shop.internal:5432" },
    { name: "Lake files", url: "https://lake.shop.test" },
    { name: "Redis", url: "10.0.0.8:6379" },
  ])
})

// A `redis://` URL once went into the sandbox's policy as itself, and the sandbox allowed nothing
// for it. Guard check: drop the `if (!address)` refusal from `providerEndpointsOf` (`endpoints.ts`).
test.each([
  "redis://:secret@redis.shop.internal:6379",
  "http://minio.shop.internal:9000",
  "redis.shop.internal",
  "redis.shop.internal:6379/0",
])("refuses a declared %s, naming the provider without repeating it", (url) => {
  const host = { storage: {}, lakeStorage: {}, blobStorage: {}, broker: {}, queues: {} }

  const refused = (() => {
    try {
      providerEndpointsOf({ ...host, broker: { endpoints: [{ name: "Redis", url }] } })
    } catch (error) {
      return error
    }
  })()

  expect(String(refused)).toContain("The project's broker declares an endpoint, 'Redis'")
  expect(String(refused)).not.toContain("redis.shop.internal")
})

// A branch's runtime holds its providers through first-party wrappers: each still says where it
// connects. Guard check: drop `endpoints` from `readThroughBlobStorage` (`blob-storage/branches.ts`),
// or from `namespaceBroker` / `namespaceQueues` (`branch-mode/transport.ts`).
test("a branch's blob storage, broker and queues still declare where they connect", async () => {
  const files: readonly BranchEndpoint[] = [{ name: "Files", url: "https://files.shop.test" }]
  const redis: readonly BranchEndpoint[] = [{ name: "Redis", url: "10.0.0.8:6379" }]

  const blobs: BlobStorage = Object.assign(new InMemoryBlobStorage(), { endpoints: files })
  await blobs.branches?.create("feature/churn")
  const branchBlobs = await blobs.branches?.open("feature/churn")

  const broker: Broker = Object.assign(new InMemoryBroker(), { endpoints: redis })
  const queues: Queues = Object.assign(new InMemoryQueues(), { endpoints: redis })

  expect(branchBlobs?.endpoints).toEqual(files)
  expect(namespaceBroker(broker, "shop--branch").endpoints).toEqual(redis)
  expect(namespaceQueues(queues, "shop", "shop--branch").endpoints).toEqual(redis)
})
