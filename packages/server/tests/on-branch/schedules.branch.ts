import { describe, expect, test } from "bun:test"
import {
  col,
  defineDataset,
  defineSchedule,
  defineSync,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { createHarness } from "../../../core/tests/connector-connections.fixture"
import { createSixbApi, SixbServer } from "../../src/server"
import { createTestBrowserPolicy, onBranch } from "../helpers"

const { connector: social } = createHarness()
const rawPosts = defineDataset("raw.posts", { schema: [col("id", "string")], primaryKey: "id" })
const nightly = defineSchedule("nightly").cron("0 2 * * *")
const importPosts = defineSync("import-posts", { mode: "merge" })
  .when(nightly)
  .from(social)
  .read(() => [])
  .intoDataset(rawPosts)

describe("schedule routes on a branch", () => {
  test("answer 409 for a schedule that starts a sync of connected accounts", async () => {
    const host = new SixbHost(
      await onBranch({
        id: "test-project",
        ontology: [],
        broker: new InMemoryBroker(),
        storage: new InMemoryStorage(),
        lakeStorage: new InMemoryLakeStorage(),
        blobStorage: new InMemoryBlobStorage(),
        connectors: [social],
        datasets: [rawPosts],
        syncs: [importPosts],
        schedules: [nightly],
      })
    )
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )

    const response = await app.fetch(
      new Request("http://localhost/api/schedules/nightly/runs", { method: "POST" })
    )

    expect(response.status).toBe(409)
    expect(((await response.json()) as { error: string }).error).toContain(
      "schedule 'nightly' starts sync 'import-posts'"
    )
    expect(await host.events.read({ limit: 10 })).toEqual([])
  })
})
