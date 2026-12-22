import { describe, expect, test } from "bun:test"
import {
  defineStorageMigrations,
  describeMigrationHistory,
  type MigrationRecord,
} from "@sixb/core/storage"
import { askReadiness } from "../src/server/readiness"

/** What a release says of a database a later one migrated: `askReadiness` reads its words. */
const ahead = describeMigrationHistory({
  migrations: defineStorageMigrations({ adapterId: "TestStorage", steps: [] }),
  rows: [
    { adapterId: "TestStorage", version: 1, id: "1-later", status: "applied" } as MigrationRecord,
  ],
})

const ANSWERS = [
  [200, { status: "ready" }, { status: "ready" }],
  [503, { reason: ahead.reason }, { status: "outdated" }],
  [
    503,
    { reason: "Storage is unreachable." },
    { status: "unready", reason: "Storage is unreachable." },
  ],
  [502, "Bad gateway", { status: "unready", reason: null }],
] as const

describe("askReadiness", () => {
  for (const [code, body, readiness] of ANSWERS) {
    test(`reads ${JSON.stringify(body).slice(0, 60)} as ${readiness.status}`, async () => {
      using server = Bun.serve({ port: 0, fetch: () => Response.json(body, { status: code }) })

      expect(await askReadiness(`${server.url}ready`)).toEqual(readiness)
    })
  }

  test("reads silence as not ready, for no reason it knows", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response() })
    const url = `${server.url}ready`
    await server.stop(true)

    expect(await askReadiness(url)).toEqual({ status: "unready", reason: null })
  })
})
