import { createSixbError } from "@sixb/core/internal/errors"
import type { SQL } from "./pg-client"

/**
 * What may keep an operation on a pool connection.
 *
 * - `short`: nothing: a read of objects by id, a claim, a run's admission, a turn's writes to its
 *   conversation, a one-statement write.
 * - `write`: the locks others hold: a transaction that writes.
 * - `scan`: the rows it reads: a search, a list, a history.
 * - `aggregate`: the same, for a count, a facet or a summary, which cost the database more CPU.
 */
export type PgWork = "short" | "write" | "scan" | "aggregate"

/** A read that may last. */
export type PgScan = "scan" | "aggregate"

type LastingWork = "write" | PgScan

/** What each work counts in: an aggregate is a scan too, and all of it shares the pool's places. */
const COUNTS_IN = {
  write: ["places", "write"],
  scan: ["places", "scan"],
  aggregate: ["places", "scan", "aggregate"],
} as const

type Counts = Record<"places" | LastingWork, number>

interface Waiting {
  readonly work: LastingWork
  readonly admit: () => void
}

/**
 * Keeps a pool answering whatever some of its work waits for. Work that may last takes a place
 * first, and there is one place fewer than connections: the last one is for short work. Writes and
 * scans each leave the other one of these places. Every count is one at least.
 *
 * Places go in arrival order to the work that has one: a write that waits for another write lets a
 * scan pass.
 *
 * Nothing may wait for a place while it holds one: an operation gives a place back before it takes
 * another, and what it calls meanwhile runs on its connection.
 */
export class PgAdmission {
  readonly #limits: Readonly<Counts>
  readonly #active: Counts = { places: 0, write: 0, scan: 0, aggregate: 0 }
  readonly #waiting = new Set<Waiting>()

  constructor(input: { readonly connections: number; readonly aggregates?: number }) {
    this.#limits = {
      places: Math.max(1, input.connections - 1),
      write: pgWritesAtOnce(input.connections),
      scan: Math.max(1, input.connections - 2),
      aggregate: input.aggregates ?? 1,
    }
  }

  /** A place for `work`, and the way to give it back. Fails past `timeoutMs`. */
  async enter(work: LastingWork, timeoutMs: number): Promise<() => void> {
    if (this.#hasPlace(work)) this.#take(work)
    else await this.#wait(work, timeoutMs)

    return () => this.#leave(work)
  }

  #hasPlace(work: LastingWork): boolean {
    return COUNTS_IN[work].every((count) => this.#active[count] < this.#limits[count])
  }

  #take(work: LastingWork): void {
    for (const count of COUNTS_IN[work]) this.#active[count] += 1
  }

  #wait(work: LastingWork, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiting: Waiting = {
        work,
        admit: () => {
          clearTimeout(timer)
          resolve()
        },
      }

      const timer = setTimeout(() => {
        this.#waiting.delete(waiting)
        reject(this.#gaveUp(work, timeoutMs))
      }, timeoutMs)

      this.#waiting.add(waiting)
    })
  }

  #leave(work: LastingWork): void {
    for (const count of COUNTS_IN[work]) this.#active[count] -= 1

    for (const waiting of this.#waiting) {
      if (!this.#hasPlace(waiting.work)) continue

      this.#waiting.delete(waiting)
      this.#take(waiting.work)
      waiting.admit()
    }
  }

  #gaveUp(work: LastingWork, timeoutMs: number): Error {
    const { what, more } = LIMITED[work]

    return createSixbError(
      "storage.unavailable",
      `[SixbPg] Gave up after waiting ${timeoutMs / 1000} s for a database connection: this ` +
        `process runs at most ${this.#limits[work]} of its ${what} at once, and ` +
        `${this.#limits.places} operations that may last. Those before this one are still ` +
        `running: they are slow, or wait for a lock (see pg_stat_activity). ${more}.`
    )
  }
}

const MORE_CONNECTIONS =
  "SIXB_DB_CONNECTIONS gives the process more, or PostgresStorage's max on a branch"

/** How the error of a wait that lasted too long names each work, and what lets more of it run. */
const LIMITED: Readonly<Record<LastingWork, { readonly what: string; readonly more: string }>> = {
  write: { what: "transactions", more: MORE_CONNECTIONS },
  scan: { what: "searches and lists", more: MORE_CONNECTIONS },
  aggregate: {
    what: "counts and summaries",
    more: "PostgresStorage's maxConcurrentAggregates allows more",
  },
}

/** Transactions a pool of `connections` runs at once: a job that runs several side by side fits. */
export function pgWritesAtOnce(connections: number): number {
  return Math.max(1, connections - 2)
}

const admissions = new WeakMap<object, PgAdmission>()

/**
 * Keeps one connection of a pool for short work. The storage's own pool does; a pool that does one
 * kind of work, a branch copy's lanes or lease renewals, uses all of its connections.
 */
export function limitLastingWork(
  sql: SQL,
  limits: { readonly connections: number; readonly aggregates?: number }
): void {
  admissions.set(sql, new PgAdmission(limits))
}

/** Waits until `sql` may give `work` a connection, and returns what to call once it is done. */
export async function admitPgWork(sql: SQL, work: PgWork, timeoutMs: number): Promise<() => void> {
  const admission = admissions.get(sql)
  if (work === "short" || !admission) return () => {}

  return admission.enter(work, timeoutMs)
}
