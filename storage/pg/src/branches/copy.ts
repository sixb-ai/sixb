import type { ExecutionStorage } from "@sixb/core/storage"
import { createPostgresMigrator, postgresStorageMigrations, quoteIdent } from "../migrations"
import { ensureObjectPartition } from "../objects/partitions"
import { literal } from "../objects/sql-text"
import type { ReservedSQL, SQL } from "../pg-client"
import { runPgTransactionOn, withReservedPgConnection } from "../transactions"
import {
  PG_BRANCH_COPIED_TABLES,
  PG_BRANCH_SYNC_RUNS,
  type PgBranchCopiedTable,
  type PgBranchReplacement,
  telemetryExecutions,
} from "./tables"

/**
 * Copies production's data into a branch's schema, in five steps:
 *
 * 1. As the branch's role: this storage's migrations, so the schema is production's at this code
 *    version, and the partitions of `objects` production has. Then the copied tables lose their
 *    foreign keys and secondary indexes, which the copy would otherwise maintain row by row.
 * 2. As production's login, which reads production and is a member of the role: one
 *    `INSERT … SELECT` per table and per partition, on parallel lanes that share one
 *    `REPEATABLE READ` snapshot (`pg_export_snapshot`). This is the only time production's
 *    snapshot stays open, and each lane ends its part as soon as it has nothing left to copy.
 *    Each commit names the copy's execution, but a telemetry run's (`tables.ts`).
 * 3. As production's login: identity sequences continue from production's.
 * 4. As the branch's role, on parallel lanes: the indexes again, then the foreign keys, which
 *    check every copied row, then `ANALYZE`.
 * 5. As production's login: where each sync stopped reading, as of then (`copySyncRuns`).
 *
 * Production's own query indexes are not copied: the branch's runtime prepares its own.
 */
export interface PgBranchCopyInput {
  readonly productionSchema: string
  readonly branchSchema: string
  /** The execution the copied commits name. */
  readonly executionId: string
  /** Production's login, on production's database, `lanes` connections. */
  readonly asLogin: SQL
  /** One of `asLogin`'s, held by the caller: the first lane, and what runs before and after it. */
  readonly login: ReservedSQL
  /** The branch's role, on its schema, `lanes` connections. */
  readonly asBranch: SQL
  readonly lanes: number
  /** Production's execution store on a client. */
  readonly executionsOn: (sql: SQL) => ExecutionStorage
}

interface CopyUnit {
  readonly source: string
  readonly target: string
  readonly replace: Readonly<Record<string, PgBranchReplacement>>
  /** A condition on the source's rows. */
  readonly rows: string
  readonly bytes: number
}

/** Memory each index build may sort in, on each lane. */
const INDEX_BUILD_MEMORY = "256MB"

/** How long a lane may sit idle in its transaction before the server ends it. */
const IDLE_IN_TRANSACTION_MILLIS = 60_000

export async function copyIntoBranch(input: PgBranchCopyInput): Promise<void> {
  const production = (table: string) => `${quoteIdent(input.productionSchema)}.${quoteIdent(table)}`
  const branch = (table: string) => `${quoteIdent(input.branchSchema)}.${quoteIdent(table)}`

  await createPostgresMigrator({
    sql: input.asBranch,
    schemaName: input.branchSchema,
    migrations: postgresStorageMigrations,
  }).migrate()

  await createBranchPartitions(input, production)
  const structure = await readStructure(input.asBranch, input.branchSchema)
  await withReservedPgConnection(input.asBranch, async (connection) => {
    for (const foreignKey of structure.foreignKeys) {
      await connection.unsafe(
        `ALTER TABLE ${foreignKey.table} DROP CONSTRAINT ${quoteIdent(foreignKey.name)}`
      )
    }
    for (const index of structure.indexes) await connection.unsafe(`DROP INDEX ${index.name}`)
  })

  await copyRows(input, production, branch)
  await continueSequences(input, production, branch)

  await onLanes(input.asBranch, input.lanes, [
    ...structure.indexes.map((index) => async (connection: ReservedSQL) => {
      await connection.unsafe(`SET maintenance_work_mem = '${INDEX_BUILD_MEMORY}'`)
      await connection.unsafe(index.definition)
    }),
  ])
  // Each foreign key checks its whole table in one pass. Two that share a referenced table wait
  // for each other's lock, so one lane adds them all.
  await withReservedPgConnection(input.asBranch, async (connection) => {
    for (const foreignKey of structure.foreignKeys) {
      await connection.unsafe(
        `ALTER TABLE ${foreignKey.table} ADD CONSTRAINT ${quoteIdent(foreignKey.name)} ${foreignKey.definition}`
      )
    }
  })

  // A partitioned table's own statistics are left out, as autovacuum leaves them out: reads name
  // one type, and plan on its partition.
  const partitions = await partitionsOf(input.asBranch, branch("objects"))
  const analyzed = [
    ...partitions.map((partition) => branch(partition.name)),
    ...PG_BRANCH_COPIED_TABLES.filter((table) => table.name !== "objects").map((table) =>
      branch(table.name)
    ),
  ]
  await onLanes(
    input.asBranch,
    input.lanes,
    analyzed.map((table) => async (connection: ReservedSQL) => {
      await connection.unsafe(`ANALYZE ${table}`)
    })
  )

  await copySyncRuns(input, production, branch)
}

/**
 * Where each sync stopped reading, once everything else is copied. The rest takes minutes on a
 * large database, and the lake is copied next: a sync that ran in production meanwhile would leave
 * its rows in the lake's copy and an older checkpoint here, and the branch would read them again.
 */
async function copySyncRuns(
  input: PgBranchCopyInput,
  production: (table: string) => string,
  branch: (table: string) => string
): Promise<void> {
  const { login } = input
  const unit = tableUnit(PG_BRANCH_SYNC_RUNS, production, branch)
  // A run has an execution to itself.
  const copyExecution = `${literal(`${input.executionId}:`)} || id`

  // Production may hold a long run history: the search takes the time it needs.
  const runs = await runPgTransactionOn(login, async () => {
    await login.unsafe("SET LOCAL statement_timeout = 0")
    return login.unsafe<{ project_id: string; id: string; execution_id: string }[]>(
      `SELECT project_id, id, ${copyExecution} AS execution_id FROM ${unit.source} WHERE ${unit.rows}`
    )
  })
  if (runs.length === 0) return

  await input
    .executionsOn(input.asBranch)
    .createMany(runs.map((run) => branchCopyExecution(run.project_id, run.execution_id)))

  // The runs found, by name: production's syncs go on meanwhile, and one that ended never changes.
  const found = runs.map((run) => `(${literal(run.project_id)}, ${literal(run.id)})`).join(", ")
  await copyUnit(
    login,
    { ...unit, rows: `(project_id, id) IN (${found})` },
    { copyExecution, null: "NULL" }
  )
}

/**
 * The partitions of `objects` production has, created on the branch under the same names before
 * the copy, so the rows the copy inserts into `objects` land in their type's partition. The rows
 * of a partition production adds in the meantime land in the branch's default partition, until the
 * branch's runtime prepares its own.
 */
async function createBranchPartitions(
  input: PgBranchCopyInput,
  production: (table: string) => string
): Promise<void> {
  for (const partition of await partitionsOf(input.login, production("objects"))) {
    const objectTypeId = partitionObjectType(partition.bound)
    if (objectTypeId === null) continue

    await withReservedPgConnection(input.asBranch, (connection) =>
      ensureObjectPartition(connection, input.branchSchema, objectTypeId)
    )
  }
}

/**
 * One unit per copied table, and per partition of `objects` the snapshot holds. They are listed
 * inside the snapshot: production may move a type's rows out of the default partition into a new
 * one on either side of it, and the snapshot sees them in one of the two. Each partition is
 * copied into the branch's `objects`, which routes every row to its type's partition. The largest
 * come first, so lanes end together.
 */
async function copyUnits(
  lane: ReservedSQL,
  production: (table: string) => string,
  branch: (table: string) => string
): Promise<readonly CopyUnit[]> {
  const partitions = await partitionsOf(lane, production("objects"))

  const units: Omit<CopyUnit, "bytes">[] = partitions.map((partition) => ({
    source: production(partition.name),
    target: branch("objects"),
    replace: {},
    rows: "true",
  }))
  for (const table of PG_BRANCH_COPIED_TABLES) {
    if (table.name === "objects") continue
    units.push(tableUnit(table, production, branch))
  }

  const sizes = await lane<{ source: string; bytes: string }[]>`
    SELECT source, pg_relation_size(to_regclass(source)) AS bytes
    FROM unnest(${units.map((unit) => unit.source)}::text[]) AS source
  `
  const bytes = new Map(sizes.map((row) => [row.source, Number(row.bytes)]))
  return units
    .map((unit) => ({ ...unit, bytes: bytes.get(unit.source) ?? 0 }))
    .sort((a, b) => b.bytes - a.bytes)
}

function tableUnit(
  table: PgBranchCopiedTable,
  production: (table: string) => string,
  branch: (table: string) => string
): Omit<CopyUnit, "bytes"> {
  return {
    source: production(table.name),
    target: branch(table.name),
    replace: table.replace ?? {},
    rows: table.rows?.(production) ?? "true",
  }
}

/** The partitions of a partitioned table, as the caller's snapshot sees them. */
function partitionsOf(
  sql: SQL | ReservedSQL,
  parent: string
): Promise<readonly { name: string; bound: string }[]> {
  return sql<{ name: string; bound: string }[]>`
    SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = to_regclass(${parent})
    ORDER BY c.relname
  `
}

/** `FOR VALUES IN ('type')` names the partition's type; `DEFAULT` holds the types without one. */
function partitionObjectType(bound: string): string | null {
  if (bound === "DEFAULT") return null

  const match = /^FOR VALUES IN \('((?:[^']|'')*)'\)$/.exec(bound)
  if (!match) throw new Error(`[SixbPg] Unexpected partition of objects: ${bound}.`)
  return match[1]!.replaceAll("''", "'")
}

interface BranchStructure {
  readonly foreignKeys: readonly { table: string; name: string; definition: string }[]
  readonly indexes: readonly { name: string; definition: string }[]
}

/**
 * The foreign keys and secondary indexes of the copied tables on the branch: what the copy drops
 * and builds again. Primary keys and unique constraints stay, since foreign keys need them. A
 * partitioned table's indexes cover its partitions.
 */
async function readStructure(sql: SQL, schema: string): Promise<BranchStructure> {
  const tables = PG_BRANCH_COPIED_TABLES.map((table) => `${quoteIdent(schema)}.${table.name}`)

  const foreignKeys = await sql<{ table: string; name: string; definition: string }[]>`
    SELECT format('%I.%I', n.nspname, c.relname) AS table, k.conname AS name,
      pg_get_constraintdef(k.oid) AS definition
    FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE k.contype = 'f' AND k.conparentid = 0
      AND k.conrelid = ANY(ARRAY(SELECT to_regclass(t) FROM unnest(${tables}::text[]) AS t))
    ORDER BY 1, 2
  `
  const indexes = await sql<{ name: string; definition: string }[]>`
    SELECT format('%I.%I', n.nspname, ic.relname) AS name, pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = ic.relnamespace
    WHERE i.indrelid = ANY(ARRAY(SELECT to_regclass(t) FROM unnest(${tables}::text[]) AS t))
      AND NOT EXISTS (
        SELECT 1 FROM pg_constraint k
        WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid AND k.contype IN ('p', 'u', 'x')
      )
    ORDER BY 1
  `
  return { foreignKeys, indexes }
}

/**
 * Lane 0 opens the snapshot, exports it and lists the units in it; the other lanes adopt it. Every
 * lane then takes units until none is left, and commits at once: the lanes that adopted the
 * snapshot keep it without lane 0, and a lane waiting for the others would sit idle in its
 * transaction until the server ends it. A failure on one lane stops the others after their
 * current unit and fails the copy, and `create` drops the branch's schema with what the lanes
 * already committed.
 *
 * Statements run as long as they need. A transaction idle for a minute, because this process
 * stopped, ends on the server; a shorter bound the login has already stays.
 */
async function copyRows(
  input: PgBranchCopyInput,
  production: (table: string) => string,
  branch: (table: string) => string
): Promise<void> {
  const lanes = [input.login]
  const open = new Set<ReservedSQL>()

  const begin = async (lane: ReservedSQL, snapshotId?: string) => {
    await lane.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ")
    open.add(lane)
    if (snapshotId !== undefined) await lane.unsafe(`SET TRANSACTION SNAPSHOT '${snapshotId}'`)

    await lane.unsafe("SET LOCAL statement_timeout = 0")
    await lane.unsafe(
      `SELECT set_config('idle_in_transaction_session_timeout', least(nullif(setting::int, 0), ${IDLE_IN_TRANSACTION_MILLIS})::text, true)
       FROM pg_settings WHERE name = 'idle_in_transaction_session_timeout'`
    )
  }

  try {
    while (lanes.length < input.lanes) {
      lanes.push(await input.asLogin.reserve())
    }
    const [first, ...others] = lanes as [ReservedSQL, ...ReservedSQL[]]

    await begin(first)
    const [exported] = await first<{ id: string }[]>`SELECT pg_export_snapshot() AS id`

    // The projects whose commits the snapshot holds, each with the copy's execution.
    const executions = input.executionsOn(input.asBranch)
    const projects = await first.unsafe<{ project_id: string }[]>(
      `SELECT DISTINCT project_id FROM ${quoteIdent(input.productionSchema)}.ontology_commits`
    )
    for (const { project_id: projectId } of projects) {
      await executions.create(branchCopyExecution(projectId, input.executionId))
    }

    // Correlated, for the index: PostgreSQL hashes an `IN` here only while it fits in `work_mem`, and
    // past that reads every telemetry run again for each commit.
    const copyExecution = `CASE
      WHEN EXISTS (
        ${telemetryExecutions(production)}
          AND project_id = copied.project_id AND execution_id = copied.execution_id
      ) THEN execution_id
      ELSE ${literal(input.executionId)}
    END`

    const units = await copyUnits(first, production, branch)

    for (const lane of others) await begin(lane, exported!.id)

    const queue = [...units]
    const settled = await Promise.allSettled(
      lanes.map(async (lane) => {
        try {
          for (let unit = queue.shift(); unit; unit = queue.shift()) {
            await copyUnit(lane, unit, { copyExecution, null: "NULL" })
          }
        } catch (error) {
          queue.length = 0
          throw error
        }

        await lane.unsafe("COMMIT")
        open.delete(lane)
      })
    )
    const failed = settled.find((result) => result.status === "rejected")
    if (failed) throw failed.reason
  } finally {
    for (const lane of open) await lane.unsafe("ROLLBACK").catch(() => undefined)
    for (const lane of lanes.slice(1)) lane.release()
  }
}

/** One `INSERT … SELECT` of the columns both sides hold, generated ones aside. */
async function copyUnit(
  lane: ReservedSQL,
  unit: Omit<CopyUnit, "bytes">,
  replacements: Readonly<Record<PgBranchReplacement, string>>
): Promise<void> {
  const columns = await lane<{ name: string; identity: string }[]>`
    SELECT a.attname AS name, a.attidentity AS identity
    FROM pg_attribute a
    WHERE a.attrelid = to_regclass(${unit.target}) AND a.attnum > 0
      AND NOT a.attisdropped AND a.attgenerated = ''
      AND EXISTS (
        SELECT 1 FROM pg_attribute p
        WHERE p.attrelid = to_regclass(${unit.source}) AND p.attname = a.attname
          AND NOT p.attisdropped AND p.attgenerated = ''
      )
    ORDER BY a.attnum
  `

  const names = columns.map((column) => quoteIdent(column.name))
  const values = columns.map((column) => {
    const replacement = unit.replace[column.name]
    return replacement ? replacements[replacement] : quoteIdent(column.name)
  })
  const overriding = columns.some((column) => column.identity === "a")
    ? "OVERRIDING SYSTEM VALUE"
    : ""

  await lane.unsafe(
    `INSERT INTO ${unit.target} (${names.join(", ")}) ${overriding}
     SELECT ${values.join(", ")} FROM ${unit.source} AS copied WHERE ${unit.rows}`
  )
}

/** A row the branch adds after the copy takes the next value production would have taken. */
async function continueSequences(
  input: PgBranchCopyInput,
  production: (table: string) => string,
  branch: (table: string) => string
): Promise<void> {
  const columns = await input.login<{ table: string; column: string }[]>`
    SELECT c.relname AS table, a.attname AS column
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${input.branchSchema}
      AND c.relname = ANY(${PG_BRANCH_COPIED_TABLES.map((table) => table.name)}::text[])
      AND a.attnum > 0 AND NOT a.attisdropped
      AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL
  `

  for (const { table, column } of columns) {
    const [sequences] = await input.login<{ source: string | null; target: string }[]>`
      SELECT pg_get_serial_sequence(${production(table)}, ${column}) AS source,
        pg_get_serial_sequence(${branch(table)}, ${column}) AS target
    `
    if (!sequences?.source) continue

    // The catalog's own name for production's sequence, quoted as needed.
    await input.login.unsafe(`SELECT setval($1, last_value, is_called) FROM ${sequences.source}`, [
      sequences.target,
    ])
  }
}

/** Runs `tasks` on up to `lanes` connections at once. */
async function onLanes(
  sql: SQL,
  lanes: number,
  tasks: readonly ((connection: ReservedSQL) => Promise<void>)[]
): Promise<void> {
  const queue = [...tasks]
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(lanes, queue.length)) }, () =>
      withReservedPgConnection(sql, async (connection) => {
        for (let task = queue.shift(); task; task = queue.shift()) await task(connection)
      })
    )
  )
}

/**
 * The kernel operation that loads a branch's data, which every copied commit names. The
 * executions that made them are run history, which a branch starts without.
 */
function branchCopyExecution(projectId: string, executionId: string) {
  const operation = { type: "storage.createBranch", copyId: executionId } as const
  return {
    id: executionId,
    projectId,
    executor: { type: "kernel", operation },
    source: { type: "http", requestId: executionId },
    correlationId: executionId,
    authorizationRef: { type: "kernel", operation },
    requesterGroupIds: [],
  } as const
}
