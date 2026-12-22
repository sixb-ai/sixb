import { createSixbError } from "@sixb/core/internal/errors"
import type { SQL } from "./pg-client"

/**
 * How long an operation may keep a pool connection.
 *
 * - `short`: a read of objects by id, a claim, which skips locked rows, a one-statement write.
 * - `long`: a transaction that writes, which waits for row locks, or a read whose filter may scan.
 * - `aggregate`: a count, a facet or a summary: `long`, and fewer at once, for the database's CPU.
 */
export type PgWork = "short" | "long" | "aggregate"

type LastingWork = Exclude<PgWork, "short">

interface Waiting {
  readonly work: LastingWork
  readonly admit: () => void
}

/**
 * Keeps a pool answering short work whatever else runs: work that may last takes a place first, and
 * there is one place fewer than connections (one at least). Places go in arrival order, except that
 * an aggregate waiting for another one lets the rest pass.
 *
 * Nothing may wait for a place while it holds one: an operation takes its place once, around all it
 * does, and what it calls joins its connection.
 */
export class PgAdmission {
  readonly #limits: Readonly<Record<LastingWork, number>>
  readonly #waiting = new Set<Waiting>()
  #active = 0
  #aggregates = 0

  constructor(input: { readonly connections: number; readonly aggregates?: number }) {
    const places = Math.max(1, input.connections - 1)
    this.#limits = { long: places, aggregate: Math.min(places, input.aggregates ?? 1) }
  }

  /** A place for `work`, and the way to give it back. Fails past `timeoutMs`. */
  async enter(work: LastingWork, timeoutMs: number): Promise<() => void> {
    if (this.#hasPlace(work)) this.#take(work)
    else await this.#wait(work, timeoutMs)

    return () => this.#leave(work)
  }

  #hasPlace(work: LastingWork): boolean {
    if (this.#active >= this.#limits.long) return false
    return work === "long" || this.#aggregates < this.#limits.aggregate
  }

  #take(work: LastingWork): void {
    this.#active += 1
    if (work === "aggregate") this.#aggregates += 1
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
    this.#active -= 1
    if (work === "aggregate") this.#aggregates -= 1

    for (const waiting of this.#waiting) {
      if (!this.#hasPlace(waiting.work)) continue

      this.#waiting.delete(waiting)
      this.#take(waiting.work)
      waiting.admit()
    }
  }

  #gaveUp(work: LastingWork, timeoutMs: number): Error {
    const [what, more] =
      work === "long"
        ? ["transactions, searches and counts", "SIXB_DB_CONNECTIONS gives the process more"]
        : ["counts and summaries", "PostgresStorage's maxConcurrentAggregates allows more"]

    return createSixbError(
      "storage.unavailable",
      `[SixbPg] Gave up after waiting ${timeoutMs / 1000} s for a database connection: this ` +
        `process runs at most ${this.#limits[work]} of its ${what} at once, and those before this ` +
        `one are still running. They are slow, or wait for a lock (see pg_stat_activity); ${more}.`
    )
  }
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
