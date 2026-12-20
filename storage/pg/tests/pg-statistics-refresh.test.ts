import { describe, expect, test } from "bun:test"
import {
  type PgStatisticsTable,
  PgStatisticsTracker,
  PgTableChanges,
} from "../src/ontology-storage/statistics"

const policy = { minimumChanges: 1_000, growth: 1, intervalMs: 5_000, timedOutMs: 600_000 }

/** A table analyzed with `rows` rows, never by autovacuum, that nothing works on now. */
function idle(rows: number, autoanalyzedAt: number | null = null) {
  return { rows, autoanalyzedAt, busy: false }
}

function changes(rows: Partial<Record<PgStatisticsTable, number>>): PgTableChanges {
  const changed = new PgTableChanges()
  for (const [table, count] of Object.entries(rows)) {
    changed.add(table as PgStatisticsTable, count ?? 0)
  }
  return changed
}

describe("PgStatisticsTracker", () => {
  // Guard removal: drop the minimumChanges test from due() and every small commit reads sizes.
  test("leaves a table alone until its changes reach the minimum, across commits", () => {
    const tracker = new PgStatisticsTracker(policy)

    tracker.committed(changes({ links: 600 }))
    expect(tracker.due(0)).toEqual([])

    tracker.committed(changes({ links: 400 }))
    expect(tracker.due(0)).toEqual(["links"])
  })

  test("refreshes a table analyzed empty, or never, once the minimum is reached", () => {
    const tracker = new PgStatisticsTracker(policy)
    tracker.committed(changes({ ontology_source_rows: 1_000, ontology_source_roots: 1_000 }))

    expect(tracker.decide("ontology_source_rows", idle(0), 0)).toBe(true)
    expect(tracker.decide("ontology_source_roots", idle(-1), 0)).toBe(true)
  })

  // Guard removal: compare changes with minimumChanges only, and a large table is analyzed after
  // every thousand rows.
  test("refreshes a table once its changes reach the rows it held when last analyzed", () => {
    const tracker = new PgStatisticsTracker(policy)
    tracker.committed(changes({ links: 1_000 }))

    expect(tracker.decide("links", idle(4_000), 0)).toBe(false)
    expect(tracker.due(0)).toEqual([])

    tracker.committed(changes({ links: 2_999 }))
    expect(tracker.due(0)).toEqual([])

    tracker.committed(changes({ links: 1 }))
    expect(tracker.due(0)).toEqual(["links"])
  })

  test("counts again from zero after a refresh, and waits the interval before the next", () => {
    const tracker = new PgStatisticsTracker(policy)
    tracker.committed(changes({ "object:Device": 1_000 }))
    tracker.refreshed("object:Device", 1_000, 0)
    expect(tracker.due(0)).toEqual([])

    tracker.committed(changes({ "object:Device": 1_000 }))
    expect(tracker.due(4_999)).toEqual([])
    expect(tracker.due(5_000)).toEqual(["object:Device"])
  })

  // Guard removal: empty partitionsRefreshed() and each partition is analyzed again after the
  // ANALYZE of `objects` that covered it.
  test("counts objects of every type for `objects`, whose refresh covers every partition", () => {
    const tracker = new PgStatisticsTracker(policy)
    const changed = new PgTableChanges()
    changed.addObjects(
      new Map([
        ["Device", 1_200],
        ["Site", 300],
      ])
    )
    tracker.committed(changed)
    expect(tracker.due(0).sort()).toEqual(["object:Device", "objects"])
    expect(tracker.decide("objects", idle(1_500), 0)).toBe(true)

    tracker.refreshed("objects", 1_500, 0)
    tracker.partitionsRefreshed(0)
    tracker.committed(changes({ "object:Device": 999, "object:Site": 999 }))
    expect(tracker.due(5_000)).toEqual([])
  })

  // Guard removal: have timedOut() wait intervalMs, and a server too slow to analyze a table tries
  // it again every five seconds.
  test("leaves a table whose ANALYZE ran out of time alone for longer", () => {
    const tracker = new PgStatisticsTracker(policy)
    tracker.committed(changes({ links: 1_000 }))
    tracker.timedOut("links", 0)

    expect(tracker.due(599_999)).toEqual([])
    expect(tracker.due(600_000)).toEqual(["links"])
  })

  // Guard removal: drop the busy test from decide() and the refresh queues behind autovacuum's
  // VACUUM, holding a connection, then analyzes what autovacuum just did.
  test("puts off a table a VACUUM or an ANALYZE works on, until the next look", () => {
    const tracker = new PgStatisticsTracker(policy)
    tracker.committed(changes({ "object:Ticket": 5_000 }))

    expect(tracker.decide("object:Ticket", { rows: 0, autoanalyzedAt: null, busy: true }, 0)).toBe(
      false
    )
    expect(tracker.due(4_999)).toEqual([])
    expect(tracker.due(5_000)).toEqual(["object:Ticket"])
    expect(tracker.decide("object:Ticket", idle(0), 5_000)).toBe(true)
  })

  // Guard removal: drop the autoanalyzedAt comparison from decide() and a table autovacuum
  // analyzed meanwhile is analyzed again.
  test("counts from autovacuum's ANALYZE when it ran since the last look", () => {
    const tracker = new PgStatisticsTracker(policy)
    tracker.committed(changes({ links: 1_000 }))
    expect(tracker.decide("links", idle(4_000, 100), 0)).toBe(false)

    // Autovacuum analyzed it at 3 000 rows, after most of these changes.
    tracker.committed(changes({ links: 3_000 }))
    expect(tracker.due(5_000)).toEqual(["links"])
    expect(tracker.decide("links", idle(3_000, 200), 5_000)).toBe(false)
    expect(tracker.due(10_000)).toEqual([])

    tracker.committed(changes({ links: 3_000 }))
    expect(tracker.due(11_000)).toEqual(["links"])
    expect(tracker.decide("links", idle(3_000, 200), 11_000)).toBe(true)
  })
})
