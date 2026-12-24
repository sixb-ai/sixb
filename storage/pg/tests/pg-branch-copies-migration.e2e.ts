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
      requestedBy: { type: "user", id: "usr_ada" },
      lastUsedAt: new Date(CREATED),
      revision: 1,
    })

    // The branch's own row keeps the rest, at the revision its worker knows.
    expect(await branches.get({ projectId: "p", name: "on-a-computer" })).toMatchObject({
      namespace: "on-a-computer",
      // Stored as an id alone, from when only people had branches.
      createdBy: { type: "user", id: "usr_ada" },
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

// Removal proofs: drop the `error` and a copy nobody can open reads as on its way for good; drop the
// WHERE and one being deleted says it failed.
test("branch copy logins migration has each copy made again, except one on its way out", async () => {
  const { steps } = postgresStorageMigrations
  const migration = steps.findIndex((step) => step.id === "159-branch-copy-logins")
  expect(migration).toBeGreaterThan(-1)

  const created = await createTestStorage({ migrateThrough: migration })
  const sql = createPgClient({
    connectionString: created.connectionString,
    schemaName: created.schemaName,
    max: 1,
  })
  try {
    const branches = new PgHostedBranchStorage(sql)
    const at = new Date(CREATED)
    const add = async (branch: string, changes: Record<string, unknown>) => {
      await sql`
        INSERT INTO hosted_branches (project_id, name, revision, record)
        VALUES ('p', ${branch}, 1, ${JSON.stringify(before(branch))}::text::jsonb)
      `
      await branches.createCopy({
        projectId: "p",
        name: `${branch}@1f0c9a3e`,
        branch,
        holder: { kind: "preview" },
        requestedBy: { type: "user", id: "usr_ada" },
        wanted: "kept",
        attempt: null,
        takenAt: null,
        login: null,
        error: null,
        runtime: null,
        createdAt: at,
        lastUsedAt: at,
        ...changes,
      })
    }
    await add("copied", { takenAt: new Date(TAKEN) })
    await add("failed", { error: "The lake could not be copied." })
    await add("leaving", { wanted: "deleted", takenAt: new Date(TAKEN) })

    await steps[migration]!.up({
      exec: async (text: string) => {
        await sql.unsafe(text)
      },
    })

    const copies = await branches.listCopies({ projectId: "p" })
    expect(
      copies.map(({ branch, takenAt, error, login }) => ({ branch, takenAt, error, login }))
    ).toEqual([
      {
        branch: "copied",
        takenAt: null,
        error: expect.stringContaining("ask for it again"),
        login: null,
      },
      { branch: "failed", takenAt: null, error: "The lake could not be copied.", login: null },
      { branch: "leaving", takenAt: new Date(TAKEN), error: null, login: null },
    ])
  } finally {
    await sql.end()
    await disposeTestStorage(created.storage)
  }
})

// Removal proofs: drop the first UPDATE from 160 and a branch being deleted keeps its copies, which
// nothing drops any more; drop a key from the second and the row keeps what nothing reads.
test("branches without sandboxes migration keeps what a branch still says", async () => {
  const { steps } = postgresStorageMigrations
  const migration = steps.findIndex((step) => step.id === "160-branches-without-sandboxes")
  expect(migration).toBeGreaterThan(-1)

  const created = await createTestStorage({ migrateThrough: migration })
  const sql = createPgClient({
    connectionString: created.connectionString,
    schemaName: created.schemaName,
    max: 1,
  })
  try {
    const { data, copyRequestedAt, copyError, attachment, ...stored } = before("feature")
    const deployment = {
      commit: "9f2c1ab",
      deployedAt: TAKEN,
      deployedBy: { type: "serviceAccount", id: "svc_ci" },
    }
    const branches = new PgHostedBranchStorage(sql)
    const at = new Date(CREATED)

    for (const [name, wanted] of [
      ["kept", "running"],
      ["leaving", "deleted"],
    ] as const) {
      const record = { ...stored, namespace: name, wanted, deployment, remoteCommit: "9f2c1ab" }
      await sql`
        INSERT INTO hosted_branches (project_id, name, revision, record)
        VALUES ('p', ${name}, 7, ${JSON.stringify(record)}::text::jsonb)
      `
      await branches.createCopy({
        projectId: "p",
        name: `${name}@1f0c9a3e`,
        branch: name,
        holder: { kind: "preview" },
        requestedBy: { type: "user", id: "usr_ada" },
        wanted: "kept",
        attempt: null,
        takenAt: new Date(TAKEN),
        login: null,
        error: null,
        runtime: null,
        createdAt: at,
        lastUsedAt: at,
      })
    }

    await steps[migration]!.up({
      exec: async (text: string) => {
        await sql.unsafe(text)
      },
    })

    const copies = await branches.listCopies({ projectId: "p" })
    expect(copies.map(({ branch, wanted }) => ({ branch, wanted }))).toEqual([
      { branch: "kept", wanted: "kept" },
      { branch: "leaving", wanted: "deleted" },
    ])

    const [row] = await sql<{ readonly record: unknown; readonly revision: number }[]>`
      SELECT record, revision FROM hosted_branches WHERE name = 'kept'
    `
    expect(row).toEqual({
      revision: 8,
      record: {
        namespace: "kept",
        createdBy: "usr_ada",
        key: "k".repeat(43),
        remoteCommit: "9f2c1ab",
        deployment,
        createdAt: CREATED,
        updatedAt: CREATED,
      },
    })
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
