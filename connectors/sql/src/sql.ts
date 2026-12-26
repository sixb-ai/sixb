import { requireInProduction } from "@sixb/core"
import { SQL } from "bun"
import type { SqlClient, SqlConnection, SqlConnector } from "./types"

/**
 * Create a SQL connector backed by Bun.SQL.
 *
 * The connected client is the native Bun SQL client, so PostgreSQL, MySQL,
 * and SQLite all share the same runtime shape.
 */
export function sql(connection: SqlConnection): SqlConnector {
  requireInProduction("SixbSql", settingsOf(connection))

  return {
    type: "sql",
    connect() {
      // Here rather than above: a project loads without the connection.
      for (const [option, value] of Object.entries(settingsOf(connection))) {
        if (!value?.toString().trim()) throw new Error(`[SixbSql] ${option} must not be empty.`)
      }

      if (typeof connection === "string" || connection instanceof URL) {
        return new SQL(connection)
      }

      return new SQL(connection)
    },
    async disconnect(client: SqlClient) {
      await client.close()
    },
  }
}

/** Where the database is: an unset one would have Bun connect to the project's own. */
function settingsOf(connection: SqlConnection): Record<string, string | URL | undefined> {
  if (typeof connection !== "object" || connection instanceof URL) return { connection }
  return "url" in connection ? { url: connection.url } : {}
}
