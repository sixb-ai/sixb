import { createHash } from "node:crypto"
import {
  type EffectiveObjectSnapshot,
  type OntologyObjectRef,
  objectRefKey,
} from "@sixb/core/internal/materialization"
import {
  type LockMaterializationInput,
  type MaterializationPlanHeader,
  type MaterializationTypeLocks,
  StorageTransactionError,
  type UniqueValueRef,
} from "@sixb/core/storage"
import type { SQLClient } from "../pg-client"
import { type AdvisoryLockMode, lockAdvisoryKeyModes, pipelined } from "../transactions"
import { ontologyLockKey, originColumns } from "./shared"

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
 * unique property. Few, so that a commit creating thousands of objects does not fill the lock table.
 */
const ABSENCE_LOCKS = 16

interface WantedObject {
  readonly ref: OntologyObjectRef
  readonly mode: ObjectLockMode
  /**
   * How the commit holds its absence from the start: shared when it may create it, exclusive when
   * it expects it missing. Unset, its absence is held only once no row is found.
   */
  readonly absence?: AdvisoryLockMode
}

type ObjectsByMode = {
  readonly [Mode in ObjectLockMode]?: readonly OntologyObjectRef[] | undefined
}

/** The locks of one transaction's commits: each taken once, and again only when it is too weak. */
export class PgCommitLocks {
  private readonly objects = new Map<string, ObjectLockMode>()
  private readonly keys = new Map<string, AdvisoryLockMode>()
  /** Objects this commit may create, absent when it locked them: see `assertStillAbsent`. */
  private readonly toCreate = new Set<string>()

  constructor(private readonly sql: SQLClient) {}

  /** Everything a commit names before it reads, in one round trip when every object exists. */
  async lockCommit(input: LockMaterializationInput): Promise<void> {
    const { header, objects = {}, freeValues = [] } = input
    const projectId = header.commit.projectId
    const { creates = [] } = objects

    await this.acquire(
      projectId,
      wantedObjects(
        {
          exists: objects.exists,
          read: expectedObjects(header),
          write: [...(objects.writes ?? []), ...creates],
          delete: objects.deletes,
        },
        { creates, expectedMissing: expectedMissingObjects(header) }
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
      wantedObjects(
        { read: expectedObjects(header) },
        { expectedMissing: expectedMissingObjects(header) }
      ),
      new Map(identityKeys(header).map((key) => [key, "exclusive"]))
    )
  }

  /** Objects a commit comes to read later, such as the other ends of a deleted object's links. */
  async lockObjects(
    projectId: string,
    objects: Pick<ObjectsByMode, "exists" | "write">
  ): Promise<void> {
    await this.acquire(projectId, wantedObjects(objects), new Map())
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
   * Advisory keys first, all in one sorted statement, then the rows. An absent object has no row:
   * its absence lock stands for it. A commit that may create it holds that lock shared, since two
   * creators meet at the primary key, where the second finds its write overtaken. Any other commit
   * relies on the absence: it takes the lock exclusively, then looks again for a row committed
   * before it had it.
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
    const absenceKeys = new Map<string, AdvisoryLockMode>()
    for (const { ref, absence } of wanted) {
      const key = absentObjectKey(projectId, ref)
      if (absence && absenceKeys.get(key) !== "exclusive") absenceKeys.set(key, absence)
    }

    const { found } = await pipelined({
      keys: this.lockKeys(new Map([...absenceKeys, ...keys])),
      found: this.lockRows(projectId, wanted),
    })

    const absent = wanted.filter(({ ref }) => !found.has(objectRefKey(ref)))
    for (const { ref } of absent.filter(({ absence }) => absence === "shared")) {
      this.toCreate.add(objectRefKey(ref))
    }

    const missing = absent.filter(({ absence }) => absence === undefined)
    if (missing.length > 0) {
      await pipelined({
        keys: this.lockKeys(
          new Map(missing.map(({ ref }) => [absentObjectKey(projectId, ref), "exclusive"]))
        ),
        rows: this.lockRows(projectId, missing),
      })
    }

    for (const { ref, mode } of wanted) this.objects.set(objectRefKey(ref), mode)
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
}

interface LockRun {
  readonly objectTypeId: string
  readonly mode: ObjectLockMode
  readonly primaryIds: string[]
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
function wantedObjects(
  objects: ObjectsByMode,
  absent: {
    readonly creates?: readonly OntologyObjectRef[]
    readonly expectedMissing?: readonly OntologyObjectRef[]
  } = {}
): WantedObject[] {
  const absences = new Map<string, AdvisoryLockMode>([
    ...(absent.creates ?? []).map((ref) => [objectRefKey(ref), "shared"] as const),
    ...(absent.expectedMissing ?? []).map((ref) => [objectRefKey(ref), "exclusive"] as const),
  ])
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

function absentObjectKey(projectId: string, ref: OntologyObjectRef): string {
  return ontologyLockKey(
    "absent-objects",
    projectId,
    ref.objectTypeId,
    absenceBucket(ref.primaryId)
  )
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
