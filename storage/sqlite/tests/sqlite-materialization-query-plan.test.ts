import type { Database, SQLQueryBindings } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import type { OntologyLinkRef, OntologyObjectRef } from "@sixb/core/internal/materialization"
import { freshSqliteDatabase } from "../src/migrations"
import { listSqliteIncidentLinks } from "../src/ontology-storage/incident-links"
import { SqliteMaterializationStateReader } from "../src/ontology-storage/materialization-state"

interface RecordedQuery {
  readonly sql: string
  readonly bindings: readonly SQLQueryBindings[]
}

interface QueryPlanRow {
  readonly detail: string
}

const projectId = "query-plan-project"
const objectRef: OntologyObjectRef = { objectTypeId: "Employee", primaryId: "employee-1" }
const linkRef: OntologyLinkRef = {
  source: objectRef,
  linkId: "timecards",
  target: { objectTypeId: "Timecard", primaryId: "timecard-1" },
}

describe("SQLite materialization query plans", () => {
  // Regression proof: replacing the requested-first CROSS JOINs with reorderable JOINs makes
  // SQLite search the project tables on project_id alone, and these assertions fail.
  test("object state batches drive indexed lookups from the requested objects", () => {
    withRecordedReader(({ db, reader, recorded }) => {
      reader.objectStates([objectRef])

      expectRequestedFirstLookup(
        db,
        findRecorded(recorded, "SELECT objects.* FROM requested"),
        "SEARCH objects",
        ["project_id=?", "object_type_id=?", "primary_id=?"]
      )
      const sourceRead = findRecorded(
        recorded,
        "CROSS JOIN ontology_source_roots AS roots",
        "CROSS JOIN ontology_source_rows AS rows"
      )
      expectRequestedFirstLookup(db, sourceRead, "SEARCH roots", ["project_id=?", "root_key=?"])
      expectRequestedFirstLookup(db, sourceRead, "SEARCH rows", ["root_id=?"])
      expectRequestedFirstLookup(
        db,
        findRecorded(recorded, "CROSS JOIN ontology_object_overrides AS overrides"),
        "SEARCH overrides",
        ["project_id=?", "object_type_id=?", "primary_id=?"]
      )
      expectRequestedFirstLookup(
        db,
        findRecorded(recorded, "ROW_NUMBER() OVER", "CROSS JOIN timeseries"),
        "SEARCH timeseries",
        ["project_id=?", "object_type_id=?", "object_id=?"]
      )
    })
  })

  test("link state batches drive indexed lookups from the requested links", () => {
    withRecordedReader(({ db, reader, recorded }) => {
      reader.linkStates([linkRef])

      expectRequestedFirstLookup(
        db,
        findRecorded(recorded, "SELECT links.* FROM requested"),
        "SEARCH links",
        [
          "project_id=?",
          "source_type_id=?",
          "source_id=?",
          "link_id=?",
          "target_type_id=?",
          "target_id=?",
        ]
      )
      const sourceRead = findRecorded(
        recorded,
        "CROSS JOIN ontology_source_roots AS roots",
        "CROSS JOIN ontology_source_rows AS rows"
      )
      expectRequestedFirstLookup(db, sourceRead, "SEARCH roots", ["project_id=?", "root_key=?"])
      expectRequestedFirstLookup(db, sourceRead, "SEARCH rows", ["root_id=?"])
      expectRequestedFirstLookup(
        db,
        findRecorded(recorded, "CROSS JOIN ontology_link_overrides AS overrides", "'edge'"),
        "SEARCH overrides",
        [
          "project_id=?",
          "source_type_id=?",
          "source_primary_id=?",
          "link_id=?",
          "target_type_id=?",
          "target_primary_id=?",
        ]
      )
    })
  })

  // Regression proof: end migration 141 with `ANALYZE ontology_source_roots`. On a fresh install the
  // statistics describe an empty table, and SQLite then reaches the roots through the project's key
  // index instead of each row's root id.
  test("link slot batches reach roots through each requested row", () => {
    withRecordedReader(({ db, reader, recorded }) => {
      reader.linkSlotStates([{ source: objectRef, linkId: "timecards" }])

      const sourceRead = findRecorded(recorded, "rows.link_id = requested.link_id")
      expectRequestedFirstLookup(db, sourceRead, "SEARCH rows", [
        "source_type_id=?",
        "source_primary_id=?",
        "link_id=?",
      ])
      expectRequestedFirstLookup(db, sourceRead, "SEARCH roots", ["rowid=?"])
    })
  })

  // Regression proof: end any index of migration 141 before the far end of the link. SQLite then reads
  // and sorts every link of the object for each page.
  for (const kind of ["effective", "asserted"] as const) {
    test(`pages of ${kind} links start in an index where the last one stopped`, () => {
      withRecordedReader(({ db, recorded }) => {
        insertSelfLink(db)
        listSqliteIncidentLinks(recordingDatabase(db, recorded), projectId, {
          session: { providerToken: {} },
          kind,
          objects: [objectRef],
          limit: 10,
        })

        const tables = kind === "effective" ? 1 : 3
        const readsOf = (query: RecordedQuery) =>
          queryPlan(db, query).filter((detail) => detail.includes("held"))

        // Which ends have a link at all, then each one's.
        const [linked, ...pages] = recorded
        expect(pages).toHaveLength(2)
        expect(readsOf(linked!)).toHaveLength(2 * tables)
        for (const detail of readsOf(linked!)) {
          expect(detail).toMatch(/SEARCH held .*(source|target)_type_id=\? AND \w+id=\?/)
        }

        for (const [index, side] of ["source", "target"].entries()) {
          const far = side === "source" ? "target" : "source"
          const reads = readsOf(pages[index]!)
          expect(reads).toHaveLength(tables)
          for (const detail of reads) {
            expect(detail).toMatch(
              new RegExp(`${side}_type_id=\\? AND .*\\(link_id,${far}_type_id,\\w+\\)>`)
            )
          }
        }
      })
    })
  }

  test("point and link-scope revision batches use their complete lookup keys", () => {
    withRecordedReader(({ db, reader, recorded }) => {
      reader.exactPoints([
        {
          series: { object: objectRef, propertyId: "workedMinutes" },
          at: "2026-08-06T00:00:00.000Z",
        },
      ])
      reader.linkScopeRevisions([{ source: objectRef, linkId: "timecards" }])

      expectRequestedFirstLookup(
        db,
        findRecorded(recorded, "SELECT timeseries.* FROM requested"),
        "SEARCH timeseries",
        ["project_id=?", "object_type_id=?", "object_id=?", "property_id=?", "at=?"]
      )
      expectRequestedFirstLookup(
        db,
        findRecorded(recorded, "SELECT requested.scope_sort_key, links.*"),
        "SEARCH links",
        ["project_id=?", "source_type_id=?", "source_id=?", "link_id=?"]
      )
    })
  })
})

function withRecordedReader(
  run: (input: {
    readonly db: Database
    readonly reader: SqliteMaterializationStateReader
    readonly recorded: RecordedQuery[]
  }) => void
): void {
  const db = freshSqliteDatabase()
  const recorded: RecordedQuery[] = []
  const reader = new SqliteMaterializationStateReader(recordingDatabase(db, recorded), projectId)
  try {
    run({ db, reader, recorded })
  } finally {
    db.close()
  }
}

/** A link from the object to itself, which something asserts and which exists: both ends have one. */
function insertSelfLink(db: Database): void {
  const { objectTypeId, primaryId } = objectRef
  const ends = [objectTypeId, primaryId, "self", objectTypeId, primaryId]
  db.query(
    `INSERT INTO links (project_id, source_type_id, source_id, link_id, target_type_id, target_id,
       created_at, updated_at, last_commit_id) VALUES (?, ?, ?, ?, ?, ?, '', '', '')`
  ).run(projectId, ...ends)
  db.query(
    `INSERT INTO ontology_link_overrides (project_id, identity_kind, identity_key, source_type_id,
       source_primary_id, link_id, target_type_id, target_primary_id, value, last_commit_id,
       updated_at) VALUES (?, 'edge', json_array(?, ?, ?, ?, ?), ?, ?, ?, ?, ?, ?, '', '')`
  ).run(projectId, ...ends, ...ends, JSON.stringify({ kind: "upsert" }))
}

function recordingDatabase(db: Database, recorded: RecordedQuery[]): Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === "query") {
        return (sql: string) => {
          const statement = target.query(sql)
          return new Proxy(statement, {
            get(statementTarget, statementProperty) {
              if (statementProperty === "all") {
                return (...bindings: SQLQueryBindings[]) => {
                  recorded.push({ sql, bindings })
                  return statementTarget.all(...bindings)
                }
              }
              if (statementProperty === "iterate") {
                return (...bindings: SQLQueryBindings[]) => {
                  recorded.push({ sql, bindings })
                  return statementTarget.iterate(...bindings)
                }
              }
              if (statementProperty === "run") {
                return (...bindings: SQLQueryBindings[]) => {
                  recorded.push({ sql, bindings })
                  return statementTarget.run(...bindings)
                }
              }
              const value = Reflect.get(statementTarget, statementProperty, statementTarget)
              return typeof value === "function" ? value.bind(statementTarget) : value
            },
          })
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

function findRecorded(
  recorded: readonly RecordedQuery[],
  ...fragments: readonly string[]
): RecordedQuery {
  const match = recorded.find(({ sql }) => fragments.every((fragment) => sql.includes(fragment)))
  expect(match).toBeDefined()
  return match!
}

function expectRequestedFirstLookup(
  db: Database,
  query: RecordedQuery,
  searchPrefix: string,
  keyFragments: readonly string[]
): void {
  const plan = queryPlan(db, query)
  const lookupIndex = plan.findIndex((detail) => detail.startsWith(searchPrefix))
  const requestedIndex = plan.findIndex(
    (detail) => detail === "SCAN requested" || detail.startsWith("SCAN json_each")
  )

  expect(requestedIndex).toBeGreaterThanOrEqual(0)
  expect(lookupIndex).toBeGreaterThan(requestedIndex)
  for (const fragment of keyFragments) {
    expect(plan[lookupIndex]).toContain(fragment)
  }
}

function queryPlan(db: Database, query: RecordedQuery): string[] {
  return db
    .query<QueryPlanRow, SQLQueryBindings[]>(`EXPLAIN QUERY PLAN ${query.sql}`)
    .all(...query.bindings)
    .map(({ detail }) => detail)
}
