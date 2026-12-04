import type { Database, SQLQueryBindings } from "bun:sqlite"
import { expect, test } from "bun:test"
import { freshSqliteDatabase } from "../src/migrations"
import { SqliteObjectStorage } from "../src/objects/storage"

// Regression proof: restore the `? IS NULL OR …` cursor. Each page then starts at the first row of
// the object type, so walking an object type page by page is quadratic in its rows.
for (const analyzed of [false, true]) {
  test(`SQLite object pages seek to their cursor (statistics: ${analyzed})`, async () => {
    const db = freshSqliteDatabase()
    try {
      db.run(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM ids WHERE i < 100)
        INSERT INTO objects (
          project_id, object_type_id, primary_id, properties, created_at, updated_at, version,
          last_commit_id
        )
        SELECT 'project', 'Device', printf('d-%03d', i), '{}', 'c', 'u', 1, 'commit' FROM ids`)
      if (analyzed) db.run("ANALYZE")
      const plan: string[] = []
      const connection = {
        db: observePlans(db, plan),
        ownsConnection: false,
      }
      const objects = new SqliteObjectStorage({ connection })

      const firstObjects = await objects.listByPrimaryIdPage({
        projectId: "project",
        objectTypeId: "Device",
        limit: 60,
      })
      const nextObjects = await objects.listByPrimaryIdPage({
        projectId: "project",
        objectTypeId: "Device",
        afterPrimaryId: firstObjects.nextPrimaryId,
        limit: 60,
      })

      expect(firstObjects.objects.length + nextObjects.objects.length).toBe(100)
      expect(nextObjects.nextPrimaryId).toBeUndefined()
      expect(plan.filter((detail) => detail.includes("TEMP B-TREE"))).toEqual([])
      expect(plan).toContain(
        "SEARCH objects USING INDEX sqlite_autoindex_objects_1 (project_id=? AND object_type_id=? AND primary_id>?)"
      )
    } finally {
      db.close()
    }
  })
}

function observePlans(db: Database, plans: string[]): Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === "query")
        return (sql: string) => {
          const statement = target.query(sql)
          return new Proxy(statement, {
            get(query, method) {
              if (method === "all")
                return (...bindings: SQLQueryBindings[]) => {
                  plans.push(
                    ...target
                      .query<{ detail: string }, SQLQueryBindings[]>(`EXPLAIN QUERY PLAN ${sql}`)
                      .all(...bindings)
                      .map((row) => row.detail)
                  )
                  return query.all(...bindings)
                }
              return Reflect.get(query, method, query)
            },
          })
        }
      return Reflect.get(target, property, target)
    },
  })
}
