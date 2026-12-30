import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { runStorageBranchesContractSuite } from "@sixb/core/testing"
import { PostgresStorage } from "../src"
import { branchRoleName, branchSchemaName } from "../src/branches/names"
import {
  PG_BRANCH_COPIED_TABLES,
  PG_BRANCH_EMPTY_TABLES,
  PG_BRANCH_SYNC_RUNS,
} from "../src/branches/tables"
import { quoteIdent } from "../src/migrations"
import { ensureObjectPartition, objectPartitionName } from "../src/objects/partitions"
import { identifier } from "../src/objects/sql-text"
import { createPgClient, type ReservedSQL, type SQL } from "../src/pg-client"
import { getPostgresStorageTestingAdapter } from "../src/testing"
import { lockAdvisoryKeys, withReservedPgConnection } from "../src/transactions"
import { createTestStorage, disposeTestStorage, serverVersion } from "./helpers"

const TIMEOUT_MS = 60_000

/** Drops the storage's branches first: their roles belong to the cluster, not the database. */
async function dispose(storage: PostgresStorage): Promise<void> {
  const sql = sqlOf(storage)
  const schemas = await sql<{ name: string }[]>`
    SELECT nspname AS name FROM pg_namespace WHERE starts_with(nspname, 'sixb_test_branch_')`
  const [{ database }] = await sql<{ database: string }[]>`SELECT current_database() AS database`
  for (const { name } of schemas) {
    await sql.unsafe(`DROP SCHEMA ${quoteIdent(name)} CASCADE`)
    await sql.unsafe(`DROP ROLE IF EXISTS ${quoteIdent(branchRoleName(database, name))}`)
  }
  await disposeTestStorage(storage)
}

function sqlOf(storage: PostgresStorage): SQL {
  return getPostgresStorageTestingAdapter(storage).sql
}

/**
 * What `ensureObjectPartition` does for a type with rows, in the caller's transaction: the type's
 * rows leave the default partition for a partition of their own.
 */
async function moveIntoPartition(tx: ReservedSQL, objectTypeId: string): Promise<void> {
  const partition = `sixb_test.${objectPartitionName(objectTypeId)}`
  const columns = await tx<{ name: string }[]>`
    SELECT attname AS name FROM pg_attribute
    WHERE attrelid = 'sixb_test.objects'::regclass AND attnum > 0 AND NOT attisdropped
      AND attgenerated = ''
  `
  const list = columns.map((column) => quoteIdent(column.name)).join(", ")

  await tx.unsafe(
    `CREATE TABLE ${partition} (LIKE sixb_test.objects INCLUDING DEFAULTS INCLUDING GENERATED INCLUDING CONSTRAINTS INCLUDING STORAGE)`
  )
  await tx.unsafe(
    `INSERT INTO ${partition} (${list}) SELECT ${list} FROM sixb_test.objects_default WHERE object_type_id = $1`,
    [objectTypeId]
  )
  await tx.unsafe("DELETE FROM sixb_test.objects_default WHERE object_type_id = $1", [objectTypeId])
  await tx.unsafe(
    `ALTER TABLE sixb_test.objects ATTACH PARTITION ${partition} FOR VALUES IN (${quoteLiteral(objectTypeId)})`
  )
}

/** Resolves once a session waits for a lock on `relation`, or once `competing` settles. */
async function waitForLockOn(
  connectionString: string,
  relation: string,
  competing: Promise<unknown>
): Promise<void> {
  let settled = false
  competing.then(
    () => (settled = true),
    () => (settled = true)
  )

  const sql = createPgClient({ connectionString, schemaName: "public", max: 1 })
  try {
    for (const deadline = Date.now() + 10_000; !settled; await Bun.sleep(5)) {
      const [row] = await sql<{ waiting: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE NOT granted AND relation = to_regclass(${relation})
        ) AS waiting
      `
      if (row?.waiting) return
      if (Date.now() > deadline) throw new Error(`No session waited on ${relation} within 10s.`)
    }
  } finally {
    await sql.end()
  }
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/** Creates the branch, then opens it as its runtime does: with its own login alone. */
async function createAndOpen(storage: PostgresStorage, name: string): Promise<PostgresStorage> {
  const login = await storage.branches!.create(name)
  return storage.branches!.open(name, login)
}

async function errorOf(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => undefined,
    (error: unknown) => error
  )
}

runStorageBranchesContractSuite("PostgresStorage branches", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: dispose,
  timeoutMs: TIMEOUT_MS,
})

describe("PostgresStorage branches", () => {
  test("every table is copied or left behind, on purpose", async () => {
    const { storage } = await createTestStorage()
    try {
      const tables = await sqlOf(storage)<{ name: string }[]>`
        SELECT c.relname AS name FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'sixb_test' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      `
      const classified = new Set([
        ...PG_BRANCH_COPIED_TABLES.map((table) => table.name),
        PG_BRANCH_SYNC_RUNS.name,
        ...PG_BRANCH_EMPTY_TABLES,
      ])

      // A table a migration adds: decide whether a branch copies it (its data) or starts without
      // it (sessions, credentials, conversations, run history, pending work), in
      // `src/branches/tables.ts`.
      expect(tables.map((table) => table.name).filter((name) => !classified.has(name))).toEqual([])
    } finally {
      await dispose(storage)
    }
  })

  // The process that opens a branch holds its login and the database's address, nothing of
  // production's. Red checks: in `open`, read the branch's state or the server's version through
  // `this.#host.sql`, and the opening fails; drop `username` from `createPgClient`, and so do the
  // branch's own connections.
  test(
    "a branch opens with its login alone, which reaches nothing once the branch is dropped",
    async () => {
      const { storage, connectionString } = await createTestStorage()
      const url = new URL(connectionString)
      url.username = "nobody"
      url.password = "wrong"
      const project = new PostgresStorage({
        connectionString: url.toString(),
        schemaName: "sixb_test",
      })
      try {
        const login = await storage.branches!.create("feature/churn")
        const branch = await project.branches!.open("feature/churn", login)
        await branch.auth.users.create({ projectId: "p", id: "u1", email: "u1@example.com" })
        expect(await branch.auth.users.getById({ projectId: "p", id: "u1" })).toMatchObject({
          email: "u1@example.com",
        })
        expect(await storage.auth.users.getById({ projectId: "p", id: "u1" })).toBeNull()

        expect(String(await errorOf(() => project.branches!.open("feature/churn")))).toContain(
          "opens with the login its creation returned"
        )

        // Every connection it holds is ended, and none opens again.
        await storage.branches!.drop("feature/churn")
        expect(await errorOf(() => branch.ping())).toBeInstanceOf(Error)
        expect(
          String(await errorOf(() => project.branches!.open("feature/churn", login)))
        ).toContain("its copy was made again or deleted since")
      } finally {
        await project.close()
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    "a branch's sessions are its role's: production's schema refuses them, whatever they name",
    async () => {
      const { storage } = await createTestStorage()
      try {
        const branch = await createAndOpen(storage, "feature/churn")
        const sql = sqlOf(branch)

        const schema = branchSchemaName("sixb_test", "feature/churn")
        const [session] = await sql<
          {
            role: string
            path: string
            statement: string
            idle: string
            transaction: string | null
          }[]
        >`
          SELECT current_user AS role, current_setting('search_path') AS path,
            current_setting('statement_timeout') AS statement,
            current_setting('idle_in_transaction_session_timeout') AS idle,
            current_setting('transaction_timeout', true) AS transaction
        `
        expect(session).toEqual({
          role: expect.stringMatching(/^sixb_branch_[0-9a-f]{32}$/),
          path: schema,
          statement: "15min",
          idle: "1min",
          transaction: (await serverVersion(sql)) >= 17 ? "30min" : null,
        })

        // A statement naming production's tables, as a forgotten qualification would. With the
        // options' own user in `createPgClient`, the session is production's login and reads it.
        for (const statement of [
          "SELECT count(*) FROM sixb_test.objects",
          "INSERT INTO sixb_test.auth_users (project_id, id, email, created_at, updated_at) VALUES ('p', 'u', 'u@example.com', now(), now())",
          "DELETE FROM sixb_test.executions",
        ]) {
          const refused = await errorOf(() => sql.unsafe(statement))
          expect(refused).toMatchObject({ code: "42501" })
        }

        // A search path pointing at production's schema reaches nothing there either: without
        // usage on it, its tables are not even found.
        const pointed = await errorOf(() =>
          sql.begin(async (tx) => {
            await tx.unsafe("SET LOCAL search_path TO sixb_test")
            await tx.unsafe("SELECT count(*) FROM objects")
          })
        )
        expect(pointed).toMatchObject({ code: "42P01" })

        // There is no other role to come back to.
        const [reset] = await sql.begin(async (tx) => {
          await tx.unsafe("RESET ROLE")
          return tx<{ role: string }[]>`SELECT current_user AS role`
        })
        expect(reset?.role).toBe(session!.role)
      } finally {
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    "a branch's tables belong to its role, which runs this storage's migrations on it",
    async () => {
      const { storage } = await createTestStorage()
      try {
        // The role cannot create schemas in the database: with an unconditional
        // `CREATE SCHEMA IF NOT EXISTS` in the migrator, the copy's migrations fail.
        const branch = await createAndOpen(storage, "feature/churn")
        for (const migrator of branch.migrators) await migrator.migrate()
        for (const migrator of branch.migrators) {
          expect(await migrator.status()).toMatchObject({ state: "current" })
        }

        const schema = branchSchemaName("sixb_test", "feature/churn")
        const owners = await sqlOf(storage)<{ owner: string }[]>`
          SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname = ${schema}
        `
        const [current] = await sqlOf(branch)<{ role: string }[]>`SELECT current_user AS role`
        expect([...owners]).toEqual([{ owner: current?.role ?? "" }])
      } finally {
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    "a branch takes its advisory locks apart from production's, whose keys stay the same",
    async () => {
      const { storage } = await createTestStorage()
      try {
        const branch = await createAndOpen(storage, "feature/churn")
        const key = "auth:sessions:project:usr_alice"

        const holder = await sqlOf(storage).reserve()
        const rival = await sqlOf(storage).reserve()
        const onBranch = await sqlOf(branch).reserve()
        try {
          await holder.unsafe("BEGIN")
          await lockAdvisoryKeys(holder, [key])

          // Production's key is the one every earlier version takes.
          const hash = createHash("sha256").update(key).digest()
          const [held] = await holder<{ classid: string; objid: string }[]>`
            SELECT classid::text, objid::text FROM pg_locks
            WHERE locktype = 'advisory' AND pid = pg_backend_pid()
          `
          expect(held).toEqual({
            classid: String(hash.readUInt32BE(0)),
            objid: String(hash.readUInt32BE(4)),
          })

          // Another production session waits for it.
          await rival.unsafe("BEGIN")
          await rival.unsafe("SET LOCAL lock_timeout = '100ms'")
          expect(await errorOf(() => lockAdvisoryKeys(rival, [key]))).toMatchObject({
            code: "55P03",
          })
          await rival.unsafe("ROLLBACK")

          // The branch takes the same key at once. Without the scope in `lockAdvisoryKeys`, it
          // waits like the rival above and fails the same way.
          await onBranch.unsafe("BEGIN")
          await onBranch.unsafe("SET LOCAL lock_timeout = '100ms'")
          await lockAdvisoryKeys(onBranch, [key])
          await onBranch.unsafe("COMMIT")
        } finally {
          await holder.unsafe("ROLLBACK").catch(() => undefined)
          holder.release()
          rival.release()
          onBranch.release()
        }
      } finally {
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    "a create that stopped leaves its schema loading: list leaves it out, open refuses it, create starts again",
    async () => {
      const { storage } = await createTestStorage()
      try {
        const login = await storage.branches!.create("feature/churn")
        const schema = branchSchemaName("sixb_test", "feature/churn")
        await sqlOf(storage).unsafe(
          `COMMENT ON SCHEMA ${quoteIdent(schema)} IS '{"branch":"feature/churn","state":"loading"}'`
        )

        expect(await storage.branches!.list()).toEqual([])
        const refused = await errorOf(() => storage.branches!.open("feature/churn", login))
        expect(String(refused)).toContain("being created")

        const branch = await createAndOpen(storage, "feature/churn")
        expect(await storage.branches!.list()).toEqual(["feature/churn"])
        await branch.ping()
      } finally {
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    "a copy that fails leaves no schema and no role",
    async () => {
      const { storage } = await createTestStorage()
      try {
        // A vector whose commit production lost: the branch's foreign key refuses it. Without the
        // drop in `create`'s failure path, the schema and its role stay behind.
        const sql = sqlOf(storage)
        await sql.unsafe(
          "ALTER TABLE sixb_test.object_vectors DROP CONSTRAINT object_vectors_project_id_last_commit_id_fkey"
        )
        await sql.unsafe(`
          INSERT INTO sixb_test.objects (project_id, object_type_id, primary_id, properties, created_at, updated_at, version, last_commit_id)
          VALUES ('p', 'T', 'o1', '{}', now(), now(), 1, 'lost')`)
        await sql.unsafe(`
          INSERT INTO sixb_test.object_vectors (project_id, object_type_id, primary_id, profile, configuration, source, source_fingerprint, embedding, last_commit_id)
          VALUES ('p', 'T', 'o1', 'names', 'c', '{name}', 'f', '{1,0}', 'lost')`)

        const failed = await errorOf(() => storage.branches!.create("feature/churn"))
        expect(failed).toBeInstanceOf(Error)

        const schema = branchSchemaName("sixb_test", "feature/churn")
        const [{ database }] = await sql<{ database: string }[]>`
          SELECT current_database() AS database`
        const [left] = await sql<{ schemas: number; roles: number }[]>`
          SELECT (SELECT count(*)::int FROM pg_namespace WHERE nspname = ${schema}) AS schemas,
            (SELECT count(*)::int FROM pg_roles WHERE rolname = ${branchRoleName(database, schema)}) AS roles
        `
        expect(left).toEqual({ schemas: 0, roles: 0 })
        expect(await storage.branches!.list()).toEqual([])
      } finally {
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    "drop ends a branch session that holds a lock in its schema",
    async () => {
      const { storage, connectionString } = await createTestStorage()
      let session: SQL | undefined
      try {
        const login = await storage.branches!.create("feature/churn")
        const schema = branchSchemaName("sixb_test", "feature/churn")

        // A branch runtime of another process, in the middle of a transaction. Without
        // `#endLogin` in `drop`, its connection is still there after it.
        session = createPgClient({
          connectionString,
          schemaName: schema,
          max: 1,
          branch: { login: login!, lockScope: schema },
        })
        const reserved = await session.reserve()
        await reserved.unsafe("BEGIN")
        await reserved.unsafe("LOCK TABLE objects IN ACCESS SHARE MODE")

        await storage.branches!.drop("feature/churn")
        expect(await storage.branches!.list()).toEqual([])

        const [left] = await sqlOf(storage)<{ sessions: number }[]>`
          SELECT count(*)::int AS sessions FROM pg_stat_activity WHERE usename = ${login!.user}
        `
        expect(left).toEqual({ sessions: 0 })
      } finally {
        await session?.end({ timeout: 1 }).catch(() => undefined)
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  // Red check: drop the lock timeout from `sizes`: the list of branches waits for the migration.
  test(
    "sizes says what each branch adds to the database, and waits for no lock",
    async () => {
      const { storage } = await createTestStorage()
      const migration = await sqlOf(storage).reserve()
      try {
        const [first, second] = ["feature/churn", "feature/invoices"]
        await storage.branches!.create(first!)
        await storage.branches!.create(second!)
        const schema = branchSchemaName("sixb_test", second!)
        await migration.unsafe(
          `CREATE TABLE ${schema}.filler AS SELECT repeat(md5(i::text), 32) AS text FROM generate_series(1, 2000) AS i`
        )

        const sizes = await storage.branches!.sizes!([first!, second!, "feature/none"])
        expect([...sizes.keys()].sort()).toEqual([first!, second!])
        expect(sizes.get(second!)! - sizes.get(first!)!).toBeGreaterThan(2_000_000)

        await migration.unsafe(`BEGIN; LOCK TABLE ${schema}.objects IN ACCESS EXCLUSIVE MODE`)
        expect((await storage.branches!.sizes!([first!, second!])).size).toBe(0)
        await migration.unsafe("ROLLBACK")
      } finally {
        migration.release()
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  // `pg_dump` reads every schema of the database under one transaction: a copy that expired during
  // the night's backup once ended it, and one that waits in line for its tables makes a parallel dump
  // give up. Red check: drop `#isRead` from `#dropSchemaAndRole`: the backup finds the drop waiting.
  test(
    "drop waits for another time while a backup reads the branch, and ends what writes there",
    async () => {
      const { storage } = await createTestStorage()
      const backup = await sqlOf(storage).reserve()
      const writer = await sqlOf(storage).reserve()
      try {
        await storage.branches!.create("feature/churn")
        const objects = `${branchSchemaName("sixb_test", "feature/churn")}.objects`
        await backup.unsafe(`BEGIN; LOCK TABLE ${objects} IN ACCESS SHARE MODE`)
        await writer.unsafe(`BEGIN; LOCK TABLE ${objects} IN ROW EXCLUSIVE MODE`)

        let dropping = true
        const refused = errorOf(() => storage.branches!.drop("feature/churn")).finally(() => {
          dropping = false
        })
        while (dropping) {
          const [waiting] = await backup<{ drops: number }[]>`
            SELECT count(*)::int AS drops FROM pg_locks
            WHERE NOT granted AND relation = to_regclass(${objects})`
          expect(waiting?.drops).toBe(0)
          await Bun.sleep(50)
        }
        expect(String(await refused)).toContain("another session still reads it, such as a backup")

        await backup.unsafe("COMMIT")
        await storage.branches!.drop("feature/churn")
        expect(await storage.branches!.list()).toEqual([])
        expect(await errorOf(() => writer`SELECT 1`)).toBeInstanceOf(Error)
      } finally {
        backup.release()
        writer.release()
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  // A copy that fills production's disk fails, and dropping its schema then writes to a catalog that has
  // no room either. The trigger refuses as the disk did until the copy's largest table is gone. Red
  // check: drop `#makeRoom` from `#dropSchemaAndRole`: the copy keeps the disk full.
  test(
    "drop gives a full disk its room back, the largest table first",
    async () => {
      const { storage } = await createTestStorage()
      const sql = sqlOf(storage)
      try {
        await storage.branches!.create("feature/churn")
        const schema = branchSchemaName("sixb_test", "feature/churn")
        await sql.unsafe(
          `CREATE TABLE ${schema}.largest AS SELECT repeat(md5(i::text), 32) AS text FROM generate_series(1, 20000) AS i`
        )
        await sql.unsafe(`
          CREATE FUNCTION public.no_room() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF to_regclass('${schema}.largest') IS NOT NULL THEN
              RAISE EXCEPTION 'No space left on device' USING ERRCODE = 'disk_full';
            END IF;
          END $$;
          CREATE EVENT TRIGGER no_room ON ddl_command_start WHEN TAG IN ('DROP SCHEMA')
            EXECUTE FUNCTION public.no_room();`)

        await storage.branches!.drop("feature/churn")
        expect(await storage.branches!.list()).toEqual([])
      } finally {
        await sql.unsafe("DROP EVENT TRIGGER IF EXISTS no_room")
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  // A server that keeps its databases apart takes CONNECT from every login. Red check: drop
  // `#letConnect`: the copy fails, its login refused. The database's name is its owner's choice: with
  // `quoteIdent` there instead of `identifier`, a hyphen fails the copy too.
  test(
    "a branch's login connects to a database only some may connect to",
    async () => {
      const { storage } = await createTestStorage({ database: `sixb-test-${crypto.randomUUID()}` })
      const sql = sqlOf(storage)
      const [{ database }] = await sql<{ database: string }[]>`
        SELECT current_database() AS database`
      try {
        await sql.unsafe(`REVOKE CONNECT ON DATABASE ${identifier(database)} FROM PUBLIC`)
        const login = await storage.branches!.create("feature/churn")
        const branch = await storage.branches!.open("feature/churn", login!)
        await branch.close()

        // Its right to connect goes with it: a role that still holds one could not be dropped.
        await storage.branches!.drop("feature/churn")
        const roles = await sql`SELECT 1 FROM pg_roles WHERE rolname = ${login!.user}`
        expect(roles).toHaveLength(0)
      } finally {
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  // Red checks: drop the `catch` in `#sessionOn`, or `CONNECTION LIMIT` from the role.
  test(
    "a login is for one copy, not the next of that name, and holds a share of the connections",
    async () => {
      const { storage } = await createTestStorage()
      const branches = storage.branches!
      try {
        const first = await branches.create("feature/churn")
        const [role] = await sqlOf(storage)<{ limit: number }[]>`
          SELECT rolconnlimit AS limit FROM pg_roles WHERE rolname = ${first!.user}`
        expect(role?.limit).toBe(40)

        await branches.drop("feature/churn")
        await branches.create("feature/churn")
        const again = await errorOf(() => branches.open("feature/churn", first!))
        expect(String(again)).toContain("its copy was made again or deleted since")
        // The server's own words: a refusal may also be its `pg_hba.conf`'s.
        expect(String(again)).toContain("password authentication failed")
      } finally {
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  // What `public` allows in a database made before PostgreSQL 15. Red check: drop
  // `#assertNoOpenSchema` from `create`.
  test(
    "a database where any login may create functions takes no branch",
    async () => {
      const { storage } = await createTestStorage()
      const sql = sqlOf(storage)
      const open = `open-${crypto.randomUUID()}`
      try {
        await sql.unsafe(
          `CREATE SCHEMA ${identifier(open)}; GRANT CREATE ON SCHEMA ${identifier(open)} TO PUBLIC`
        )

        const refused = await errorOf(() => storage.branches!.create("feature/churn"))
        expect(String(refused)).toContain(`REVOKE CREATE ON SCHEMA "${open}" FROM PUBLIC`)
      } finally {
        await sql.unsafe(`DROP SCHEMA IF EXISTS ${identifier(open)}`)
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    "production's login needs CREATEROLE, and with it alone creates, opens and drops a branch",
    async () => {
      const { storage, connectionString } = await createTestStorage()
      const sql = sqlOf(storage)
      const login = `sixb-login-${crypto.randomUUID()}`
      const role = identifier(login)
      const [{ database }] = await sql<
        { database: string }[]
      >`SELECT current_database() AS database`
      await sql.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'login'`)
      await sql.unsafe(`GRANT CREATE ON DATABASE ${quoteIdent(database)} TO ${role}`)

      const url = new URL(connectionString)
      url.username = login
      url.password = "login"
      const production = new PostgresStorage({
        connectionString: url.toString(),
        schemaName: "app",
        max: 4,
      })
      try {
        for (const migrator of production.migrators) await migrator.migrate()

        const refused = await errorOf(() => production.branches!.create("feature/churn"))
        expect(String(refused)).toContain(`ALTER ROLE "${login}" CREATEROLE`)
        await sql.unsafe(`ALTER ROLE ${role} CREATEROLE`)

        await production.auth.users.create({ projectId: "p", id: "u1", email: "u1@example.com" })
        const branch = await createAndOpen(production, "feature/churn")
        expect(await branch.auth.users.getById({ projectId: "p", id: "u1" })).toMatchObject({
          email: "u1@example.com",
        })
        expect(
          await errorOf(() => sqlOf(branch).unsafe("SELECT count(*) FROM app.auth_users"))
        ).toMatchObject({ code: "42501" })

        await production.branches!.drop("feature/churn")
        expect(await production.branches!.list()).toEqual([])
      } finally {
        await production.close()
        await sql.unsafe("DROP SCHEMA IF EXISTS app CASCADE")
        await sql.unsafe(`DROP OWNED BY ${role}`)
        await sql.unsafe(`DROP ROLE ${role}`)
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    "objects production moves into a partition of their own reach the branch once, before, during or after the snapshot",
    async () => {
      const { storage, connectionString } = await createTestStorage()
      const sql = sqlOf(storage)
      const mover = await sql.reserve()
      const gate = await sql.reserve()
      try {
        for (const [type, id] of [
          ["Early", "e1"],
          ["Moved", "m1"],
          ["Moved", "m2"],
          ["Late", "l1"],
        ] as const) {
          await sql.unsafe(
            `INSERT INTO sixb_test.objects (project_id, object_type_id, primary_id, properties, created_at, updated_at, version, last_commit_id)
             VALUES ('p', $1, $2, '{}', now(), now(), 1, 'c')`,
            [type, id]
          )
        }

        // Before the copy: Early gets its partition.
        await withReservedPgConnection(sql, (connection) =>
          ensureObjectPartition(connection, "sixb_test", "Early")
        )

        // Before the snapshot: the copy waits for the lock of Moved's move, which commits once it
        // waits. Listing the partitions before `pg_export_snapshot()`, as `copyUnits` once did on
        // `asLogin` before the branch was prepared, misses Moved's partition, which the snapshot
        // then holds: m1 and m2 never reach the branch.
        await mover.unsafe("BEGIN")
        await mover.unsafe("LOCK TABLE sixb_test.objects_default IN ACCESS EXCLUSIVE MODE")

        // After the snapshot: the copy waits for the commits, read first in the snapshot, while
        // Late's rows move. The snapshot still sees them in the default partition.
        await gate.unsafe("BEGIN")
        await gate.unsafe("LOCK TABLE sixb_test.ontology_commits IN ACCESS EXCLUSIVE MODE")

        const created = storage.branches!.create("feature/churn")
        await waitForLockOn(connectionString, "sixb_test.objects_default", created)
        await moveIntoPartition(mover, "Moved")
        await mover.unsafe("COMMIT")

        await waitForLockOn(connectionString, "sixb_test.ontology_commits", created)
        await mover.unsafe("BEGIN")
        await moveIntoPartition(mover, "Late")
        await mover.unsafe("COMMIT")
        await gate.unsafe("ROLLBACK")
        const branch = await storage.branches!.open("feature/churn", await created)
        const objects = await sqlOf(branch)<{ type: string; id: string }[]>`
          SELECT object_type_id AS type, primary_id AS id FROM objects ORDER BY primary_id
        `
        expect([...objects]).toEqual([
          { type: "Early", id: "e1" },
          { type: "Late", id: "l1" },
          { type: "Moved", id: "m1" },
          { type: "Moved", id: "m2" },
        ])
      } finally {
        await mover.unsafe("ROLLBACK").catch(() => undefined)
        await gate.unsafe("ROLLBACK").catch(() => undefined)
        mover.release()
        gate.release()
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  // The branches worker copies two at once, on a pool that a connection budget may make this small.
  // Reproduce: hold the create's lock on a connection of `this.#host.sql`; both creates then hold
  // one, wait for another, and nothing moves until the test's timeout.
  test(
    "two branches created at once leave the smallest pool to the process's other work",
    async () => {
      const { storage } = await createTestStorage({ max: 2 })
      try {
        const names = ["feature/churn", "feature/invoices"]
        let created = false
        const creates = Promise.all(names.map((name) => storage.branches!.create(name))).then(
          () => (created = true)
        )

        let transactions = 0
        while (!created) {
          await Promise.race([storage.transaction((tx) => tx.ping()), creates])
          transactions += 1
        }
        await creates

        expect(await storage.branches!.list()).toEqual(names)
        expect(transactions).toBeGreaterThan(1)
      } finally {
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    "a copy whose tables take long apart finishes: a lane with nothing left commits instead of waiting idle",
    async () => {
      const { storage, connectionString } = await createTestStorage()
      const sql = sqlOf(storage)
      const login = `sixb_login_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
      const [{ database }] = await sql<
        { database: string }[]
      >`SELECT current_database() AS database`
      await sql.unsafe(`CREATE ROLE ${login} LOGIN CREATEROLE PASSWORD 'login'`)
      await sql.unsafe(`GRANT CREATE ON DATABASE ${quoteIdent(database)} TO ${login}`)

      // The login ends transactions idle for 2 s, where the copy's own bound is a minute: the
      // copy keeps the shorter one, so a lane idle for longer than that is seen here in seconds.
      await sql.unsafe(`ALTER ROLE ${login} SET idle_in_transaction_session_timeout = '2s'`)

      const url = new URL(connectionString)
      url.username = login
      url.password = "login"
      const production = new PostgresStorage({
        connectionString: url.toString(),
        schemaName: "app",
        max: 4,
      })
      try {
        for (const migrator of production.migrators) await migrator.migrate()
        await production.auth.users.create({ projectId: "p", id: "u1", email: "u1@example.com" })

        // Reading one table takes 4 s; every other one, a moment. With the lanes committing
        // together once the last unit is copied (the `COMMIT` after `Promise.all` in `copyRows`),
        // the lanes done first sit idle past 2 s, the server ends them, and the create fails.
        await sql.unsafe("ALTER TABLE app.auth_users ENABLE ROW LEVEL SECURITY")
        await sql.unsafe("ALTER TABLE app.auth_users FORCE ROW LEVEL SECURITY")
        await sql.unsafe(
          "CREATE POLICY slow ON app.auth_users USING ((SELECT true FROM pg_sleep(4)))"
        )

        const branch = await createAndOpen(production, "feature/churn")
        expect(await branch.auth.users.getById({ projectId: "p", id: "u1" })).toMatchObject({
          email: "u1@example.com",
        })
      } finally {
        await production.branches!.drop("feature/churn")
        await production.close()
        await sql.unsafe("DROP SCHEMA IF EXISTS app CASCADE")
        await sql.unsafe(`DROP OWNED BY ${login}`)
        await sql.unsafe(`DROP ROLE ${login}`)
        await dispose(storage)
      }
    },
    TIMEOUT_MS
  )
})
