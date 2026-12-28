import { afterEach, beforeEach, expect, test } from "bun:test"
import { defineObjectType, link, OntologyRegistry, prop, type Storage } from "@sixb/core"
import type { MaterializationPlanHeader } from "@sixb/core/storage"
import { createMaterializerTestFixture, pauseBefore } from "@sixb/core/testing"
import { PostgresStorage } from "../src"
import { PgCommitLocks } from "../src/ontology-storage/locks"
import { claimPgUniqueValues } from "../src/ontology-storage/unique-values"
import { createPgClient, type SQL, type SQLClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage, type TestStorage, waitForLockWait } from "./helpers"

// How PostgreSQL holds commits that overlap (README, "Concurrent commits"). What they end as is
// every provider's, and the shared suite of `pg-concurrent-commits.e2e.ts` covers it.

const PROJECT = "commit-locks"

const Device = defineObjectType({
  id: "LockedDevice",
  name: "Device",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
  links: [link.self("peers", { cardinality: "many" })],
})

const ontology = new OntologyRegistry({ sources: [Device] })

let test_: TestStorage
let storage: PostgresStorage
let sql: SQL

beforeEach(async () => {
  test_ = await createTestStorage()
  storage = test_.storage
  sql = createPgClient({
    connectionString: test_.connectionString,
    schemaName: test_.schemaName,
    max: 2,
  })
})

afterEach(async () => {
  await sql.end()
  await disposeTestStorage(storage)
})

// Removal proof: make `takeCreatingLock` return 0; the second commit then waits to create `d`.
test("commits edits of different objects of a type while one is still open", async () => {
  await writer(storage, "seed").commit([create("a"), create("b")])
  const paused = pauseBefore(storage, "finalize")
  const open = writer(paused.storage, "open").commit([rename("a", "open"), create("c")])
  await paused.reached

  // Each ends although the first holds its transaction: nothing of a type is locked as a whole.
  await writer(storage, "beside").commit([rename("b", "beside"), create("d"), linkTo("b", "d")])

  paused.release()
  await expect(open).resolves.toMatchObject({ created: true })
  expect(await names()).toEqual({ a: "open", b: "beside", c: null, d: null })
})

// Each relies on a device that does not exist. Removal proof: in `relyingKeys`, take the locks
// exclusively; the second commit then waits.
test("commits beside another one that relies on an absent object of its type", async () => {
  await writer(storage, "seed").commit([create("a"), create("b")])
  const relying = (target: Storage, primaryId: string, absent: string) =>
    writer(target, primaryId).materializer.edits.commit({
      mode: "atomic",
      source: { kind: "runtime", requestId: primaryId },
      operations: [rename(primaryId, "relying")],
      expectedObjects: [{ ref: deviceRef(absent), exists: false }],
      expectedLinks: [],
      expectedLinkScopes: [],
    })
  const paused = pauseBefore(storage, "finalize")
  const open = relying(paused.storage, "a", "ghost-a")
  await paused.reached

  await relying(storage, "b", "ghost-b")

  paused.release()
  await expect(open).resolves.toMatchObject({ created: true })
  expect(await names()).toEqual({ a: "relying", b: "relying" })
})

// Removal proof: in `ROW_LOCKS`, give `exists` the lock of `write`; the second commit then waits.
test("links to an object, and renames it, while another commit links to it", async () => {
  await writer(storage, "seed").commit([create("a"), create("b"), create("target")])
  const paused = pauseBefore(storage, "finalize")
  const open = writer(paused.storage, "open").commit([linkTo("a", "target")])
  await paused.reached

  await writer(storage, "beside").commit([linkTo("b", "target")])
  await writer(storage, "rename").commit([rename("target", "shared")])

  paused.release()
  await expect(open).resolves.toMatchObject({ created: true })
  expect(await sql`SELECT 1 FROM links`).toHaveLength(2)
})

// Orders are linked to a customer the upsert finds there: their links do not change. Removal proof:
// in `followedObjects`, take every upserted object for one that appears.
test("upserts an existing object beside an edit of one linked to it", async () => {
  await writer(storage, "seed").commit([create("order"), create("customer")])
  await writer(storage, "link").commit([linkTo("order", "customer")])
  const paused = pauseBefore(storage, "finalize")
  const open = writer(paused.storage, "open").commit([rename("order", "open")])
  await paused.reached

  await writer(storage, "upsert").commit([create("customer", "object.upsert")])

  paused.release()
  await expect(open).resolves.toMatchObject({ created: true })
  expect(await names()).toEqual({ customer: null, order: "open" })
})

// Each reads what the other writes, and another transaction holds both objects until each waits for
// its first one. Removal proof: in `lockRuns`, sort by mode before the rest; each then holds the
// object it writes and waits for the other's.
test("never deadlocks two commits that read each other's object", async () => {
  await writer(storage, "seed").commit([create("a"), create("b")])
  const expectedObjects = await revisions(["a", "b"])

  await withShortWaits("deadlock_timeout", async (impatient) => {
    let retries = 0
    const reading = (name: string, primaryId: string) =>
      outcome(
        writer(impatient, name, {
          onSerializationRetry: () => {
            retries += 1
          },
        }).materializer.edits.commit({
          mode: "atomic",
          source: { kind: "runtime", requestId: name },
          operations: [rename(primaryId, name)],
          expectedObjects,
          expectedLinks: [],
          expectedLinkScopes: [],
        })
      )

    const holding = await hold((tx) => tx`SELECT 1 FROM objects FOR UPDATE`)
    const first = reading("first", "a")
    const second = reading("second", "b")
    await waitForLockWait(test_.connectionString, Promise.all([first, second]), 2)
    await holding.release()

    // Whichever comes second finds what it read changed, and its author decides again.
    const outcomes = [await first, await second]
    expect(outcomes.filter((result) => result === "committed")).toHaveLength(1)
    expect(outcomes.map(String).join()).toContain("Expected object")
    expect(retries).toBe(0)
  })
})

// The first makes `d` again, whose link comes from `a`: it holds `c` and comes to want `a`. The other
// deletes `a` and comes to want `c`. Removal proof: take 40P01 out of
// `RETRYABLE_TRANSACTION_CONFLICT_CODES`.
test("runs again a commit PostgreSQL ended to break a deadlock", async () => {
  await writer(storage, "seed").commit(["a", "b", "c", "d"].map((id) => create(id)))
  await writer(storage, "link").commit([linkTo("a", "d")])
  await writer(storage, "delete").commit([remove("d")])

  await withShortWaits("deadlock_timeout", async (impatient) => {
    let retries = 0
    const onSerializationRetry = () => {
      retries += 1
    }
    const locked = pauseBefore(impatient, "begin")
    const creating = writer(locked.storage, "creating", { onSerializationRetry }).commit([
      create("d"),
      linkTo("c", "b"),
    ])
    await locked.reached

    const deleting = writer(impatient, "deleting", { onSerializationRetry }).commit([
      remove("a"),
      rename("c", "y"),
    ])
    await waitForLockWait(test_.connectionString, deleting)
    locked.release()

    await expect(creating).resolves.toMatchObject({ created: true })
    await expect(deleting).resolves.toMatchObject({ created: true })
    expect(retries).toBe(1)
    expect(await names()).toEqual({ b: null, c: "y", d: null })
    expect(await sql`SELECT 1 FROM links WHERE source_id = 'c'`).toHaveLength(1)
    expect(await sql`SELECT 1 FROM links`).toHaveLength(1)
  })
})

// The delete leaves the source of the link unlocked, so the link itself has to hold it back: the
// commit would go on, for what it reads next, from an expectation that no longer holds. Removal
// proof: drop `FOR KEY SHARE` from `effectiveLinkLastCommits`, or from `readEffectiveLinkScopes`.
test.each(["link", "scope"] as const)(
  "holds the %s a commit expects from the delete of its target",
  async (expects) => {
    await writer(storage, "seed").commit([create("a"), create("b")])
    await writer(storage, "link").commit([linkTo("a", "b")])
    const ref = { source: deviceRef("a"), linkId: "peers", target: deviceRef("b") }
    const scope = { source: ref.source, linkId: ref.linkId }
    const { links, linkScopes } = await storage.ontology.materializations.readState({
      projectId: PROJECT,
      objects: [],
      links: [ref],
      linkScopes: [scope],
    })
    const { lastCommitId } = links[0]!.effective!
    const { fingerprint } = linkScopes[0]!

    const paused = pauseBefore(storage, "finalize")
    const expecting = writer(paused.storage, "expecting").materializer.edits.commit({
      mode: "atomic",
      source: { kind: "runtime", requestId: "expecting" },
      operations: [rename("a", "expecting")],
      expectedObjects: [],
      expectedLinks: expects === "link" ? [{ ref, exists: true, lastCommitId }] : [],
      expectedLinkScopes: expects === "scope" ? [{ ...scope, fingerprint }] : [],
    })
    await paused.reached

    let deleted = false
    const deleting = writer(storage, "deleting")
      .commit([remove("b")])
      .then(() => {
        deleted = true
      })
    await waitForLockWait(test_.connectionString, deleting)
    expect(deleted).toBe(false)

    paused.release()
    await expect(expecting).resolves.toMatchObject({ created: true })
    await deleting
    expect(await names()).toEqual({ a: "expecting" })
    expect(await sql`SELECT 1 FROM links`).toHaveLength(0)
  }
)

// The first commit finds no `a` to lock, then another creates it: unlocked, `a` could go while the
// first commit links it. Removal proof: drop `assertStillAbsent` from `streamState`, and the delete
// leaves a link of an object that is gone.
test("starts a commit again when an object it would create appeared", async () => {
  await writer(storage, "seed").commit([create("b")])
  let retries = 0
  const locked = pauseBefore(storage, "begin")
  const written = pauseBefore(locked.storage, "finalize")
  const linking = writer(written.storage, "linking", {
    onSerializationRetry: () => {
      retries += 1
    },
  }).commit([create("a", "object.upsert"), linkTo("a", "b")])

  await locked.reached
  await writer(storage, "creating").commit([create("a")])
  locked.release()
  await written.reached

  const deleting = writer(storage, "deleting").commit([remove("a")])
  await waitForLockWait(test_.connectionString, deleting)
  written.release()

  await expect(linking).resolves.toMatchObject({ created: true })
  await expect(deleting).resolves.toMatchObject({ created: true })
  expect(retries).toBe(1)
  expect(await sql`SELECT 1 FROM links`).toHaveLength(0)
})

// Removal proof: make `lockAdvisoryKeyModes` take session locks (`pg_advisory_lock`); the pool's
// only connection then keeps those it took before the one that failed.
test("leaves no lock on the connection of a commit whose lock statement failed", async () => {
  await writer(storage, "seed").commit([create("a")])

  await withShortWaits("lock_timeout", async (impatient) => {
    const holding = await hold((tx) => tx`SELECT 1 FROM objects FOR UPDATE`)
    const refused = await outcome(writer(impatient, "refused").commit([rename("a", "refused")]))
    expect(refused).toMatchObject({ code: "55P03" })

    expect(await advisoryLocks()).toBe(0)
    await holding.release()

    await writer(impatient, "after").commit([rename("a", "after")])
    expect(await names()).toEqual({ a: "after" })
  })
})

// A lock per absent object would fill PostgreSQL's lock table. Removal proof: in `creatingKeys`,
// make one key per created object rather than per type.
test("creates many objects under few locks", async () => {
  const paused = pauseBefore(storage, "finalize")
  const creating = writer(paused.storage, "many").commit(
    Array.from({ length: 1_000 }, (_, index) => create(`device-${index}`))
  )
  await paused.reached

  expect(await advisoryLocks()).toBeLessThan(25)

  paused.release()
  await expect(creating).resolves.toMatchObject({ created: true })
})

// Removal proof: in `assertNoOtherHolder`, return when a candidate has no holder; the claim is then
// reported as held while nothing stores it.
test("never loses a unique value its holder gives up while it is claimed", async () => {
  const values = sql`
    SELECT 'Person' AS object_type_id, 'email' AS property_id, 'a@example.com' AS value_key
  `
  const claim = (client: SQLClient, primaryId: string) =>
    claimPgUniqueValues(
      client,
      PROJECT,
      sql`SELECT *, ${primaryId} AS primary_id FROM (${values}) AS claimed`,
      {
        requirePrepared: false,
      }
    )
  await claim(sql, "holder")

  // The value goes between the claim's insert, which found it held, and the query naming who holds it.
  let statements = 0
  const releasing = new Proxy(sql, {
    apply(target, self, args) {
      const query = Reflect.apply(target as never, self, args) as PromiseLike<unknown>
      const text = (args[0] as readonly string[]).join("")
      if (!text.includes("LEFT JOIN LATERAL")) return query

      statements += 1
      return sql`DELETE FROM object_unique_values`.then(() => query)
    },
  })
  const lost = await claim(releasing, "claimant").catch((error: unknown) => error)

  expect(statements).toBe(1)
  expect(lost).toMatchObject({ code: "serialization_failure" })
})

// The last attempt of a commit takes its types exclusively, and waits for them while an ordinary
// commit of those types holds them shared. That one then comes to an object that does not exist.
// Removal proof: in `lockAdvisoryKeyModes`, sort the keys by name alone; the last attempt takes its
// absence lock before its types, the ordinary commit waits for that lock, and PostgreSQL ends the
// last attempt to break the deadlock (40P01).
test("lets a commit come to an absent object while a creator's last attempt waits for its types", async () => {
  await writer(storage, "seed").commit([create("a")])
  const types = { objects: [Device.id], links: [Device.id] }
  const ordinary = await openTransaction()
  const last = await openTransaction()

  try {
    await ordinary.locks.lockCommit({
      header: commitHeader("ordinary"),
      types,
      alone: false,
      objects: { writes: [deviceRef("a")] },
    })

    const lastLocked = last.locks
      .lockCommit({
        header: commitHeader("last"),
        types,
        alone: true,
        objects: { creates: [deviceRef("new")] },
      })
      .then(
        () => "locked",
        (error: unknown) => error
      )
    await waitForLockWait(test_.connectionString, lastLocked)

    // A link's target, say, found once the commit reads.
    await ordinary.locks.lockObjects(PROJECT, { exists: [deviceRef("ghost")] })
    await ordinary.end()

    expect(await lastLocked).toBe("locked")
  } finally {
    await ordinary.end()
    await last.end()
  }
})

/** How many advisory locks any session of this test's database holds. */
async function advisoryLocks(): Promise<number> {
  const [held] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM pg_locks
    WHERE locktype = 'advisory'
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
  `
  return held!.count
}

interface WriterOptions {
  readonly onSerializationRetry?: () => void
}

function writer(target: Storage, name: string, options: WriterOptions = {}) {
  return createMaterializerTestFixture({
    projectId: PROJECT,
    ontology,
    storage: target,
    name,
    dependencies: options,
  })
}

function outcome(commit: Promise<unknown>): Promise<unknown> {
  return commit.then(
    () => "committed",
    (error: unknown) => error
  )
}

/** A storage of its own, whose server ends a wait of this kind at once. */
async function withShortWaits(
  setting: "deadlock_timeout" | "lock_timeout",
  run: (impatient: PostgresStorage) => Promise<void>
): Promise<void> {
  const url = new URL(test_.connectionString)
  await sql.unsafe(`ALTER DATABASE "${url.pathname.slice(1)}" SET ${setting} = '50ms'`)
  const impatient = new PostgresStorage({
    connectionString: test_.connectionString,
    schemaName: test_.schemaName,
    max: setting === "lock_timeout" ? 1 : 4,
  })
  try {
    await run(impatient)
  } finally {
    await impatient.close()
  }
}

/** Runs `lock` in a transaction left open until `release`. */
async function hold(lock: (tx: SQLClient) => PromiseLike<unknown>) {
  const connection = await sql.reserve()
  await connection`BEGIN`
  await lock(connection)
  return {
    async release() {
      await connection`COMMIT`
      connection.release()
    },
  }
}

/** A READ COMMITTED transaction left open until `end`, and the locks of the commit it runs. */
async function openTransaction() {
  const connection = await sql.reserve()
  await connection`BEGIN ISOLATION LEVEL READ COMMITTED`
  let open = true

  return {
    locks: new PgCommitLocks(connection),
    async end() {
      if (!open) return
      open = false
      await connection`ROLLBACK`
      connection.release()
    },
  }
}

/** A commit's identity, as core hands it to the locks; it expects nothing. */
function commitHeader(id: string): MaterializationPlanHeader {
  return {
    commit: {
      projectId: PROJECT,
      id,
      idempotencyKey: id,
      requestHash: id,
      executionId: "commit-locks-execution",
      origin: { kind: "runtime", requestId: id },
      ontologyRevision: "commit-locks-revision",
      committedAt: "2026-01-01T00:00:00.000Z",
      intent: { kind: "edit", mode: "atomic", operationCount: 1 },
    },
    expected: { sources: [], objects: [], links: [], linkScopes: [], points: [] },
  }
}

const deviceRef = (primaryId: string) => ({ objectTypeId: Device.id, primaryId })

function create(primaryId: string, kind: "object.create" | "object.upsert" = "object.create") {
  return {
    id: `create-${primaryId}`,
    kind,
    ref: deviceRef(primaryId),
    properties: { id: primaryId },
  }
}

function rename(primaryId: string, name: string) {
  return {
    id: `rename-${primaryId}`,
    kind: "object.patch" as const,
    ref: deviceRef(primaryId),
    set: { name },
    unset: [],
    reset: [],
  }
}

function remove(primaryId: string) {
  return { id: `delete-${primaryId}`, kind: "object.delete" as const, ref: deviceRef(primaryId) }
}

function linkTo(sourceId: string, targetId: string) {
  return {
    id: `link-${sourceId}-${targetId}`,
    kind: "link.upsert" as const,
    ref: { source: deviceRef(sourceId), linkId: "peers", target: deviceRef(targetId) },
  }
}

/** The objects as an author read them now. */
async function revisions(primaryIds: readonly string[]) {
  const rows = await Promise.all(
    primaryIds.map((primaryId) =>
      storage.objects.getByPrimaryId({ projectId: PROJECT, ...deviceRef(primaryId) })
    )
  )
  return rows.map((row) => ({
    ref: deviceRef(row!.primaryId),
    exists: true as const,
    version: row!.version,
    lastCommitId: row!.lastCommitId,
  }))
}

async function names(): Promise<Record<string, string | null>> {
  const rows = await sql<{ primary_id: string; name: string | null }[]>`
    SELECT primary_id, properties->>'name' AS name FROM objects ORDER BY primary_id
  `
  return Object.fromEntries(rows.map((row) => [row.primary_id, row.name]))
}
