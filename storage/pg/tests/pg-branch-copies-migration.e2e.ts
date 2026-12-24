import { expect, test } from "bun:test"
import { postgresStorageMigrations } from "../src/migrations"
import { PgHostedBranchStorage } from "../src/pg-branch-storage"
import { createPgClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

const CREATED = "2026-12-01T09:00:00.000Z"
const ASKED = "2026-12-01T09:01:00.000Z"
const TAKEN = "2026-12-01T09:02:00.000Z"

// Removal proofs: drop the INSERT from 158 and no branch keeps its copy, whose data production's
// providers then hold for nobody; drop its CASE on `copyRequestedAt` and a copy someone asked to
// take again reads as taken.
test("branch copies migration keeps each branch's copy as its preview's", async () => {
  const { steps } = postgresStorageMigrations
  const migration = steps.findIndex((step) => step.id === "158-hosted-branch-copies")
  expect(migration).toBeGreaterThan(-1)

  const created = await createTestStorage({ migrateThrough: migration })
  const sql = createPgClient({
    connectionString: created.connectionString,
    schemaName: created.schemaName,
    max: 1,
  })
  try {
    const add = (name: string, changes: Record<string, unknown>) => sql`
      INSERT INTO hosted_branches (project_id, name, revision, record)
      VALUES ('p', ${name}, 7, ${JSON.stringify({ ...before(name), ...changes })}::text::jsonb)
    `
    await add("copied", { data: { takenAt: TAKEN } })
    await add("refreshing", { data: { takenAt: ASKED }, copyRequestedAt: TAKEN })
    await add("failed", { copyError: "The lake could not be copied." })
    await add("leaving", { wanted: "deleted", data: { takenAt: TAKEN } })
    await add("on-a-computer", {
      data: { takenAt: TAKEN },
      attachment: { id: "att_1", secretHash: "x", userId: "usr_bo", machine: "bo-laptop" },
    })

    await steps[migration]!.up({
      exec: async (text: string) => {
        await sql.unsafe(text)
      },
    })

    const branches = new PgHostedBranchStorage(sql)
    const copies = await branches.listCopies({ projectId: "p" })
    const seen = copies.map(({ name, branch, wanted, takenAt, error, runtime }) => {
      expect(name).toBe(branch)
      return { name, wanted, takenAt: takenAt?.toISOString() ?? null, error, runtime }
    })
    const kept = { wanted: "kept", takenAt: null, error: null, runtime: null } as const
    expect(seen).toEqual([
      { ...kept, name: "copied", takenAt: TAKEN },
      { ...kept, name: "failed", error: "The lake could not be copied." },
      { ...kept, name: "leaving", wanted: "deleted", takenAt: TAKEN },
      { ...kept, name: "on-a-computer", takenAt: TAKEN },
      { ...kept, name: "refreshing" },
    ])
    expect(copies[0]).toMatchObject({
      holder: { kind: "preview" },
      requestedBy: "usr_ada",
      lastUsedAt: new Date(CREATED),
      revision: 1,
    })

    // The branch's own row keeps the rest, at the revision its worker knows.
    expect(await branches.get({ projectId: "p", name: "on-a-computer" })).toMatchObject({
      namespace: "on-a-computer",
      createdBy: "usr_ada",
      revision: 7,
    })
    const [left] = await sql`
      SELECT count(*)::int AS rows FROM hosted_branches
      WHERE record ?| ARRAY['data', 'copyRequestedAt', 'copyError', 'attachment']
    `
    expect(left).toEqual({ rows: 0 })
  } finally {
    await sql.end()
    await disposeTestStorage(created.storage)
  }
})

/** A branch's record as it was stored when a branch had one copy. */
function before(name: string): Record<string, unknown> {
  return {
    namespace: name,
    wanted: "stopped",
    state: "stopped",
    createdBy: "usr_ada",
    key: "k".repeat(43),
    port: null,
    sandbox: null,
    url: null,
    generation: null,
    commit: null,
    error: null,
    data: null,
    copyRequestedAt: ASKED,
    copyError: null,
    remoteCommit: null,
    remoteError: null,
    attachment: null,
    notices: [],
    owner: null,
    leaseExpiresAt: null,
    createdAt: CREATED,
    updatedAt: CREATED,
    openedAt: CREATED,
    lastSeenAt: CREATED,
  }
}
