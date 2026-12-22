import { createHash } from "node:crypto"
import {
  type EffectiveObjectSnapshot,
  type OntologyObjectRef,
  objectRefKey,
} from "@sixb/core/internal/materialization"
import {
  type LockMaterializationInput,
  type MaterializationObjectState,
  type MaterializationPlanHeader,
  type MaterializationTypeLocks,
  StorageTransactionError,
  type UniqueValueRef,
} from "@sixb/core/storage"
import type { SQLClient } from "../pg-client"
import {
  type AdvisoryLockMode,
  lockAdvisoryKeyModes,
  ontologyLockKey,
  pipelined,
} from "../transactions"
import { originColumns } from "./shared"

// What an ontology commit holds until its transaction ends (README.md, "Concurrent commits").
// Each statement of a READ COMMITTED transaction sees what committed before it, so an object
// locked before it is read stays as read. Every lock belongs to the transaction: a failure
// releases it with the rollback, and no connection goes back to the pool holding one.

/**
 * What a commit does to an object it locks, weakest first, and the lock its `objects` row takes.
 * A link's target only has to exist: `KEY SHARE` lets others update it, and holds back its delete.
 */
const ROW_LOCKS = {
  exists: { rank: 0, sql: "KEY SHARE" },
  read: { rank: 1, sql: "SHARE" },
  write: { rank: 2, sql: "NO KEY UPDATE" },
  delete: { rank: 3, sql: "UPDATE" },
} as const

type ObjectLockMode = keyof typeof ROW_LOCKS

/** Strongest first. */
const MODES = ["delete", "write", "read", "exists"] as const satisfies readonly ObjectLockMode[]

/**
 * How many locks stand for what does not exist: the absent objects of a type, the free values of a
 * unique property. Few, so that a commit relying on thousands of absences does not fill the lock
 * table.
 */
const ABSENCE_LOCKS = 16

/**
 * Of a type's absence locks, the one the next transaction takes to create its objects. Turns from a
 * random start, so that the transactions of one process take different ones.
 */
let nextCreatingLock = Math.floor(Math.random() * ABSENCE_LOCKS)

/**
 * What a commit does with an object that has no row, weakest first: it relies on the absence, ends
 * it, or relies on it and may end it.
 */
const ABSENCES = ["relies", "creates", "mayCreate"] as const

type Absence = (typeof ABSENCES)[number]

interface WantedObject {
  readonly ref: OntologyObjectRef
  readonly mode: ObjectLockMode
  /**
   * How the commit holds its absence from the start: it expects it missing, creates it, or may
   * create it. Unset, it relies on the absence only once no row is found.
   */
  readonly absence?: Absence
}

type ObjectsByMode = {
  readonly [Mode in ObjectLockMode]?: readonly OntologyObjectRef[] | undefined
}

type ObjectsByAbsence = {
  readonly [Kind in Absence]?: readonly OntologyObjectRef[]
}

/** The locks of one transaction's commits: each taken once, and again only when it is too weak. */
export class PgCommitLocks {
  private readonly objects = new Map<string, ObjectLockMode>()
  private readonly keys = new Map<string, AdvisoryLockMode>()
  /** Objects this commit may create, absent when it locked them: see `assertStillAbsent`. */
  private readonly toCreate = new Set<string>()
  /** Absent objects whose edits' row this commit holds: see `lockHidden`. */
  private readonly hidden = new Set<string>()
  /** Of each type's absence locks, the one this transaction takes to create objects. */
  private readonly creatingLock = takeCreatingLock()

  constructor(private readonly sql: SQLClient) {}

  /** Everything a commit names before it reads, in one round trip when every object exists. */
  async lockCommit(input: LockMaterializationInput): Promise<void> {
    const { header, objects = {}, freeValues = [] } = input
    const projectId = header.commit.projectId
    const { creates = [], mayCreate = [] } = objects

    await this.acquire(
      projectId,
      wantedObjects(
        {
          exists: objects.exists,
          read: expectedObjects(header),
          write: [...(objects.writes ?? []), ...creates, ...mayCreate],
          delete: objects.deletes,
        },
        { relies: expectedMissingObjects(header), creates, mayCreate }
      ),
      new Map([
        ...identityKeys(header).map((key) => [key, "exclusive"] as const),
        ...typeKeys(projectId, input.types).map(
          (key) => [key, input.alone ? "exclusive" : "shared"] as const
        ),
        ...freeValues.map((value) => [uniqueValueKey(projectId, value), "exclusive"] as const),
      ])
    )
  }

  /** What the header names, for a session opened without `lockCommit`. */
  async lockHeader(header: MaterializationPlanHeader): Promise<void> {
    await this.acquire(
      header.commit.projectId,
      wantedObjects({ read: expectedObjects(header) }, { relies: expectedMissingObjects(header) }),
      new Map(identityKeys(header).map((key) => [key, "exclusive"]))
    )
  }

  /**
   * Objects a commit comes to read later, such as the other ends of a deleted object's links. One it
   * was to create, and reads again for its existence alone, is one it leaves absent: from then on
   * it relies on the absence.
   */
  async lockObjects(
    projectId: string,
    objects: Pick<ObjectsByMode, "exists" | "write">
  ): Promise<void> {
    const wanted = wantedObjects(objects)
    const leftAbsent = wanted.filter(
      ({ ref, mode }) => mode === "exists" && this.toCreate.has(objectRefKey(ref))
    )
    await this.acquire(projectId, wanted, new Map(relyingKeys(projectId, leftAbsent)))
  }

  /**
   * An object this commit would create had no row to lock. If another commit created it since, this
   * one reads it without holding it, and has to start again.
   */
  assertStillAbsent(effective: EffectiveObjectSnapshot | null): void {
    if (!effective || !this.toCreate.has(objectRefKey(effective.ref))) return

    throw new StorageTransactionError(
      `[SixbPg] Object '${effective.ref.objectTypeId}:${effective.ref.primaryId}' was created by another commit while this one was creating it.`,
      { code: "serialization_failure" }
    )
  }

  /**
   * Two commits that may create one object share its absence, and meet at the primary key. Where an
   * edit hides the object, one of them may create nothing: a chunk writes what its source asserts
   * and leaves the object deleted. They then meet at the edits' row, which stands for the object.
   * Returns whether it locked one: what was read before may have changed since.
   */
  async lockHidden(
    projectId: string,
    states: readonly MaterializationObjectState[]
  ): Promise<boolean> {
    const hidden = states
      .filter(({ effective, override }) => !effective && override)
      .map(({ ref }) => ref)
      .filter((ref) => this.toCreate.has(objectRefKey(ref)) && !this.hidden.has(objectRefKey(ref)))
    if (hidden.length === 0) return false

    await this.lockOverrideRows(projectId, hidden)
    for (const ref of hidden) this.hidden.add(objectRefKey(ref))
    return true
  }

  /**
   * Advisory keys first, all in one sorted statement, then the rows. An absent object has no row:
   * its type's absence locks stand for it.
   *
   * - Who creates one takes one of them exclusively, which leaves other creators the rest: two
   *   creators meet at the primary key, where the second finds its write overtaken.
   * - Who relies on one being absent holds them all shared, which keeps out every creator of the
   *   type but no other commit relying on an absence, then looks again for a row committed before
   *   it had them.
   * - Who may create one does both, so it also keeps out the commits that rely on an absence:
   *   another of its kind, or one that writes a link to an object it finds missing.
   */
  private async acquire(
    projectId: string,
    requested: readonly WantedObject[],
    keys: ReadonlyMap<string, AdvisoryLockMode>
  ): Promise<void> {
    const wanted = requested.filter(({ ref, mode }) => {
      const held = this.objects.get(objectRefKey(ref))
      return held === undefined || ROW_LOCKS[held].rank < ROW_LOCKS[mode].rank
    })
    const creates = wanted.filter(({ absence }) => absence === "creates")
    const relies = wanted.filter(({ absence }) => absence === "relies")
    const mayCreate = wanted.filter(({ absence }) => absence === "mayCreate")
    // The creating lock is one of those relied on, and comes last: held both ways, it is taken once,
    // exclusively.
    const absenceKeys = new Map([
      ...relyingKeys(projectId, [...relies, ...mayCreate]),
      ...this.creatingKeys(projectId, [...creates, ...mayCreate]),
    ])

    const { found } = await pipelined({
      keys: this.lockKeys(new Map([...absenceKeys, ...keys])),
      found: this.lockRows(projectId, wanted),
    })

    const absent = wanted.filter(({ ref }) => !found.has(objectRefKey(ref)))
    for (const { ref } of absent.filter(({ absence }) => absence === "creates")) {
      this.toCreate.add(objectRefKey(ref))
    }

    const missing = absent.filter(({ absence }) => absence === undefined)
    if (missing.length > 0) {
      await pipelined({
        keys: this.lockKeys(new Map(relyingKeys(projectId, missing))),
        rows: this.lockRows(projectId, missing),
      })
    }

    for (const { ref, mode } of wanted) this.objects.set(objectRefKey(ref), mode)
  }

  /** One absence lock of each type it may create objects of, exclusively. */
  private creatingKeys(
    projectId: string,
    objects: readonly WantedObject[]
  ): [string, AdvisoryLockMode][] {
    return typesOf(objects).map((objectTypeId) => [
      absentObjectKey(projectId, objectTypeId, this.creatingLock),
      "exclusive",
    ])
  }

  private async lockKeys(modes: ReadonlyMap<string, AdvisoryLockMode>): Promise<void> {
    const fresh = new Map(
      [...modes].filter(([key, mode]) => {
        const held = this.keys.get(key)
        return held !== "exclusive" && held !== mode
      })
    )

    await lockAdvisoryKeyModes(this.sql, fresh)
    for (const [key, mode] of fresh) this.keys.set(key, mode)
  }

  /**
   * Locks by type, then primary id, whatever the modes: two commits that each read what the other
   * writes then meet at the first object instead of deadlocking. Neighbours of one mode share a
   * statement. Returns the objects found.
   *
   * `= ANY` on the primary key keeps the plan on its index whatever the statistics say: a join
   * planned just after a large write scanned the table for every object.
   */
  private async lockRows(
    projectId: string,
    objects: readonly WantedObject[]
  ): Promise<ReadonlySet<string>> {
    const statements = lockRuns(objects).map(async ({ objectTypeId, mode, primaryIds }) => {
      const rows = await this.sql<{ readonly primary_id: string }[]>`
        SELECT primary_id FROM objects
        WHERE project_id = ${projectId}
          AND object_type_id = ${objectTypeId}
          AND primary_id = ANY(${primaryIds}::text[])
        ORDER BY primary_id COLLATE "C"
        FOR ${this.sql.unsafe(ROW_LOCKS[mode].sql)}
      `
      return rows.map((row) => objectRefKey({ objectTypeId, primaryId: row.primary_id }))
    })

    const found = await pipelined(Object.fromEntries(statements.entries()))
    return new Set(Object.values(found).flat())
  }

  private async lockOverrideRows(
    projectId: string,
    refs: readonly OntologyObjectRef[]
  ): Promise<void> {
    const wanted = refs.map((ref): WantedObject => ({ ref, mode: "write" }))
    const statements = lockRuns(wanted).map(
      ({ objectTypeId, primaryIds }) => this.sql`
        SELECT FROM ontology_object_overrides
        WHERE project_id = ${projectId}
          AND object_type_id = ${objectTypeId}
          AND primary_id = ANY(${primaryIds}::text[])
        ORDER BY primary_id COLLATE "C"
        FOR NO KEY UPDATE
      `
    )
    await pipelined(Object.fromEntries(statements.entries()))
  }
}

interface LockRun {
  readonly objectTypeId: string
  readonly mode: ObjectLockMode
  readonly primaryIds: string[]
}

/** Waits for the commits in progress on these types, and keeps others out until the transaction ends. */
export async function lockTypesAlone(
  sql: SQLClient,
  projectId: string,
  objectTypeIds: readonly string[]
): Promise<void> {
  const keys = typeKeys(projectId, { objects: objectTypeIds, links: objectTypeIds })
  await lockAdvisoryKeyModes(sql, new Map(keys.map((key) => [key, "exclusive"])))
}

/** The objects in lock order, cut where the type or the mode changes. */
function lockRuns(objects: readonly WantedObject[]): LockRun[] {
  const ordered = [...objects].sort(
    (left, right) =>
      compareText(left.ref.objectTypeId, right.ref.objectTypeId) ||
      compareText(left.ref.primaryId, right.ref.primaryId)
  )

  const runs: LockRun[] = []
  for (const { ref, mode } of ordered) {
    const run = runs.at(-1)
    if (run?.objectTypeId === ref.objectTypeId && run.mode === mode) {
      run.primaryIds.push(ref.primaryId)
    } else {
      runs.push({ objectTypeId: ref.objectTypeId, mode, primaryIds: [ref.primaryId] })
    }
  }
  return runs
}

/** The order of a run's rows, `COLLATE "C"`, so that the runs follow it too. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Each object once, in the strongest of the modes it is asked in. */
function wantedObjects(objects: ObjectsByMode, absent: ObjectsByAbsence = {}): WantedObject[] {
  const absences = strongestAbsences(absent)

  const wanted = new Map<string, WantedObject>()
  for (const mode of MODES) {
    for (const ref of objects[mode] ?? []) {
      const key = objectRefKey(ref)
      const absence = absences.get(key)
      if (!wanted.has(key)) wanted.set(key, { ref, mode, ...(absence ? { absence } : {}) })
    }
  }
  return [...wanted.values()]
}

/**
 * What a commit does with each absence, the strongest of what it asks. A get-or-create commit
 * expects missing the object it creates: relying on that absence would hold it shared only, and two
 * such commits, each expecting `a` and `b` missing and creating one of them, would both commit. As
 * its creator, each holds one absence lock exclusively, which the other's shared locks wait for.
 */
function strongestAbsences(absent: ObjectsByAbsence): ReadonlyMap<string, Absence> {
  const absences = new Map<string, Absence>()
  for (const absence of ABSENCES) {
    for (const ref of absent[absence] ?? []) absences.set(objectRefKey(ref), absence)
  }
  return absences
}

/** The objects whose state a commit's expectations rest on; a link belongs to its source. */
function expectedObjects({ expected }: MaterializationPlanHeader): OntologyObjectRef[] {
  return [
    ...expected.objects.map(({ ref }) => ref),
    ...expected.links.map(({ ref }) => ref.source),
    ...expected.linkScopes.map(({ source }) => source),
    ...expected.points.map(({ series }) => series.object),
  ]
}

function expectedMissingObjects({ expected }: MaterializationPlanHeader): OntologyObjectRef[] {
  return expected.objects.filter((expectation) => !expectation.exists).map(({ ref }) => ref)
}

/** What no row stands for yet: the commit itself, and the source a projection replaces. */
function identityKeys({ commit, expected }: MaterializationPlanHeader): string[] {
  const origin = originColumns(commit.origin)
  return [
    ontologyLockKey("commit-id", commit.projectId, commit.id),
    ontologyLockKey("commit-idempotency", commit.projectId, commit.idempotencyKey),
    ...(origin.runId === null
      ? []
      : [
          ontologyLockKey(
            "commit-origin",
            commit.projectId,
            origin.kind,
            origin.runId,
            origin.batchOrdinal === null ? "" : String(origin.batchOrdinal)
          ),
        ]),
    ...expected.sources.map(({ source }) =>
      ontologyLockKey("source", commit.projectId, source.projectionId)
    ),
  ]
}

function typeKeys(projectId: string, types: MaterializationTypeLocks): string[] {
  return [
    ...types.objects.map((typeId) => ontologyLockKey("type-objects", projectId, typeId)),
    ...types.links.map((typeId) => ontologyLockKey("type-links", projectId, typeId)),
  ]
}

function takeCreatingLock(): number {
  const lock = nextCreatingLock
  nextCreatingLock = (nextCreatingLock + 1) % ABSENCE_LOCKS
  return lock
}

function absentObjectKey(projectId: string, objectTypeId: string, lock: number): string {
  return ontologyLockKey("absent-objects", projectId, objectTypeId, String(lock))
}

/** Every absence lock of each type, shared, as a commit relying on an absence holds them. */
function relyingKeys(
  projectId: string,
  objects: readonly WantedObject[]
): [string, AdvisoryLockMode][] {
  return typesOf(objects).flatMap((objectTypeId) =>
    Array.from({ length: ABSENCE_LOCKS }, (_, lock): [string, AdvisoryLockMode] => [
      absentObjectKey(projectId, objectTypeId, lock),
      "shared",
    ])
  )
}

function typesOf(objects: readonly WantedObject[]): string[] {
  return [...new Set(objects.map(({ ref }) => ref.objectTypeId))]
}

/** Held shared by who gives the value to an object, exclusively by who expects it free. */
export function uniqueValueKey(projectId: string, value: UniqueValueRef): string {
  const { objectTypeId, propertyId, valueKey } = value
  return ontologyLockKey(
    "unique-values",
    projectId,
    objectTypeId,
    propertyId,
    absenceBucket(valueKey)
  )
}

function absenceBucket(id: string): string {
  const [hash] = createHash("sha256").update(id).digest()
  return String(hash! % ABSENCE_LOCKS)
}
