import { type DuckDBConnection, type DuckDBInstance, StatementType } from "@duckdb/node-api"

/** One statement of a `setupSql` entry that sets something for its connection alone. */
export interface SessionStatement {
  readonly sql: string
  /** Its place in the entry, which may hold several statements. */
  readonly index: number
}

/**
 * Runs the project's `setupSql` once, and returns what to run again on every connection opened
 * after: the statements that set something for their connection alone.
 *
 * Secrets, attached databases and macros belong to the DuckDB instance, so every connection sees
 * them, and most could not be created twice. `SET`, `USE` and `SET VARIABLE` mostly belong to the
 * connection: `SET TimeZone` or `SET s3_region` on one leaves the others as they were.
 *
 * It runs on a connection of its own, closed at the end, so that a `TEMP` object is missing from
 * every connection rather than from all but one.
 */
export async function runSetupSql(
  instance: DuckDBInstance,
  statements: readonly string[]
): Promise<readonly SessionStatement[]> {
  const connection = await instance.connect()
  const observer = await instance.connect()
  const session: SessionStatement[] = []

  try {
    for (const sql of statements) {
      if (sql.trim() === "") continue

      const { count } = await connection.extractStatements(sql)

      for (let index = 0; index < count; index++) {
        const statement = { sql, index }
        const before = await readSettings(observer)
        const type = await runStatement(connection, statement)

        // A setting of the whole instance, such as `preserve_insertion_order`, reached every
        // connection already. Setting it again later would undo what the provider set since.
        const changedInstance = hasChanged(before, await readSettings(observer))
        if (SETTING_STATEMENTS.has(type) && !changedInstance) {
          session.push(statement)
        }
      }
    }
  } finally {
    connection.closeSync()
    observer.closeSync()
  }

  return session
}

export async function runSessionStatements(
  connection: DuckDBConnection,
  statements: readonly SessionStatement[]
): Promise<void> {
  for (const statement of statements) {
    await runStatement(connection, statement)
  }
}

/** DuckDB parses `USE`, `RESET`, `SET VARIABLE` and most `PRAGMA`s as `SET`. */
const SETTING_STATEMENTS: ReadonlySet<StatementType> = new Set([
  StatementType.SET,
  StatementType.PRAGMA,
])

async function runStatement(
  connection: DuckDBConnection,
  { sql, index }: SessionStatement
): Promise<StatementType> {
  const extracted = await connection.extractStatements(sql)
  const prepared = await extracted.prepare(index)

  try {
    await prepared.run()
    return prepared.statementType
  } finally {
    prepared.destroySync()
  }
}

type Settings = ReadonlyMap<string, string>

/** Every setting as `connection`, which sets none itself, sees it. */
async function readSettings(connection: DuckDBConnection): Promise<Settings> {
  const reader = await connection.runAndReadAll(
    "SELECT name, coalesce(value, '') FROM duckdb_settings()"
  )

  return new Map(reader.getRows().map(([name, value]) => [String(name), String(value)]))
}

/** A setting that only `after` has came with an extension the statement loaded: no change. */
function hasChanged(before: Settings, after: Settings): boolean {
  return [...before].some(([name, value]) => after.get(name) !== value)
}
