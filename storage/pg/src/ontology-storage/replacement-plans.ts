import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import {
  type EffectiveChangeCounts,
  MaterializationConflictError,
  MaterializationValidationError,
  type OntologyLinkRef,
  type OntologyObjectRef,
  objectRefKey,
} from "@sixb/core/internal/materialization"
import {
  assertNonblank,
  assertPageRows,
  assertPositiveInteger,
  assertReplacementPlanCommit,
  duplicateMaterializationWork,
  invalidCorrelation,
  materializationWorkColumns,
  prepareReplacementIdentities,
  workUniquenessKey,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  MaterializationObjectExistence,
  MaterializationWorkRecord,
  OntologyCommitWrite,
  OntologyReplacementPlanStorage,
  OpenedReplacementPlan,
  OpenReplacementPlanInput,
  PurgeReplacementPlansInput,
  ReplacementPlanRef,
  ReplacementPlanStatePage,
  ReplacementPlanStatus,
  StageReplacementPlanInput,
  StreamReplacementPlanStateInput,
} from "@sixb/core/storage"
import type { SQLClient } from "../pg-client"
import { isLockConflict, isUniqueViolation } from "../storage-errors"
import { isWithinPgTransaction, runPgTransaction } from "../transactions"
import { PgMaterializationStateReader } from "./materialization-state"
import {
  assertProjectionExecution,
  columnKeyExpression,
  jsonTupleExpression,
  type PgOntologySourceRow,
  toIsoString,
} from "./shared"
import { PUBLISHED, replacementSourceRows } from "./source-roots"

export const PG_PLAN_WORK_TABLE = "ontology_replacement_plan_work"
const IDENTITIES = "ontology_replacement_plan_identities"
/** An identity's planning order: its key's UTF-8 bytes, as `objectRefSortKey`/`linkRefSortKey`. */
const SORT_KEY = "encode(convert_to(identity_key, 'UTF8'), 'hex')"

/**
 * Rows a plan writes before its tables are analyzed again: identities when it opens or expands,
 * work once a stream has staged it. Every plan fills and empties the same tables, so their
 * statistics describe the plans that were there when they were last analyzed. Until they describe
 * this one, the planner expects none of its rows and reads its whole work for each key it looks
 * up. Below this many rows, those reads cost less than an ANALYZE.
 */
const ANALYZE_ROWS = 1_000

/** Below this, the plan tables hold little more than their empty pages and are left as they are. */
const RECLAIMABLE_PLAN_BYTES = 1024 * 1024

/** The plan a session applies: its work rows carry the candidate's source version as `work_id`. */
export interface PgReplacementPlan {
  readonly versionId: string
  readonly projectionKind: "object" | "link"
}

interface PlanRow {
  readonly version_id: string
  readonly commit_id: string
  readonly committed_at: Date | string
  readonly replaced_materialization_id: string | null
  readonly replaced_last_commit_id: string | null
}

interface IdentityRow {
  readonly identity_key: string
  readonly sort_key: string
  readonly diff_required: boolean
}

/**
 * The revision of an object identity: its effective row, its override and the latest point of each
 * telemetry property. `type` and `id` are SQL expressions; `$1` is the project id.
 */
function objectRevision(type: string, id: string): string {
  return `jsonb_build_array(
    (SELECT jsonb_build_array(version, last_commit_id) FROM objects
      WHERE project_id = $1 AND object_type_id = ${type} AND primary_id = ${id}),
    (SELECT last_commit_id FROM ontology_object_overrides
      WHERE project_id = $1 AND object_type_id = ${type} AND primary_id = ${id}),
    -- An instant, not its rendering in the session's time zone.
    (SELECT jsonb_agg(
        jsonb_build_array(property_id, extract(epoch FROM at), last_commit_id) ORDER BY property_id
      )
      FROM timeseries_latest
      WHERE project_id = $1 AND object_type_id = ${type} AND object_id = ${id})
  )`
}

/**
 * The revision of a link endpoint, which a link plan reads only for its existence. One this plan
 * decides exists as planned, which follows its whole object revision; any other exists as it is.
 * `$2` is the plan's version id.
 */
function endpointRevision(type: string, id: string): string {
  return `CASE WHEN EXISTS (
      SELECT 1 FROM ${IDENTITIES} AS endpoint
      WHERE endpoint.version_id = $2 AND endpoint.entity_kind = 'object'
        AND endpoint.identity_key = ${jsonTupleExpression([`to_jsonb(${type})::text`, `to_jsonb(${id})::text`])}
    ) THEN ${objectRevision(type, id)}
    ELSE to_jsonb(EXISTS (
      SELECT 1 FROM objects WHERE project_id = $1 AND object_type_id = ${type} AND primary_id = ${id}
    ))
  END`
}

/**
 * The revision of a link identity, from its key column `key`: its effective row, its edge and slot
 * overrides, the live source root asserting it, and the existence of both endpoints. A live root
 * that asserts a link is keyed by the link or by its source object.
 */
function linkRevision(key: string): string {
  const part = (index: number) => `(${key}::jsonb->>${index})`
  return `jsonb_build_array(
    (SELECT last_commit_id FROM links
      WHERE project_id = $1 AND source_type_id = ${part(0)} AND source_id = ${part(1)}
        AND link_id = ${part(2)} AND target_type_id = ${part(3)} AND target_id = ${part(4)}),
    (SELECT last_commit_id FROM ontology_link_overrides
      WHERE project_id = $1 AND identity_kind = 'edge' AND identity_key = ${key}::jsonb),
    (SELECT last_commit_id FROM ontology_link_overrides
      WHERE project_id = $1 AND identity_kind = 'slot'
        AND identity_key = jsonb_build_array(${part(0)}, ${part(1)}, ${part(2)})),
    (SELECT MAX(roots.id) FROM ontology_source_roots AS roots
      JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
        AND versions.status IN ${PUBLISHED}
      WHERE roots.project_id = $1 AND roots.retired_at IS NULL AND NOT roots.deleted
        AND roots.root_key IN (
          '["link",' || substr(${key}, 2),
          ${jsonTupleExpression([`'"object"'`, `to_jsonb(${part(0)})::text`, `to_jsonb(${part(1)})::text`])}
        )
        AND EXISTS (
          SELECT 1 FROM ontology_source_rows AS rows
          WHERE rows.root_id = roots.id AND rows.entity_kind = 'link'
            AND rows.source_type_id = ${part(0)} AND rows.source_primary_id = ${part(1)}
            AND rows.link_id = ${part(2)} AND rows.target_type_id = ${part(3)}
            AND rows.target_primary_id = ${part(4)}
        )),
    ${endpointRevision(part(0), part(1))},
    ${endpointRevision(part(3), part(4))}
  )`
}

/** The revision of the identity rows aliased `identities`, as text. */
function revision(kind: "object" | "link"): string {
  const key = "identities.identity_key"
  return kind === "object"
    ? `${objectRevision(`(${key}::jsonb->>0)`, `(${key}::jsonb->>1)`)}::text`
    : `${linkRevision(key)}::text`
}

/**
 * Adds the objects of `objectTypeId` an edit created and no live root of the source asserts, and
 * returns how many. An object's root is keyed by the object itself.
 */
async function planCreatedObjects(
  sql: SQLClient,
  input: OpenReplacementPlanInput,
  versionId: string,
  objectTypeId: string
): Promise<number> {
  const rootKey = jsonTupleExpression([
    `'"object"'`,
    "to_jsonb(overrides.object_type_id)::text",
    "to_jsonb(overrides.primary_id)::text",
  ])
  const planned = await sql`
    WITH keyed AS (
      SELECT ${sql.unsafe(columnKeyExpression(["object_type_id", "primary_id"]))} AS identity_key
      FROM ontology_object_overrides AS overrides
      WHERE overrides.project_id = ${input.projectId} AND overrides.object_type_id = ${objectTypeId}
        AND overrides.value->>'kind' = 'create'
        AND NOT EXISTS (
          SELECT 1 FROM ontology_source_roots AS live
          JOIN ontology_sources AS versions ON versions.version_id = live.version_id
          WHERE live.project_id = overrides.project_id
            AND live.root_key = ${sql.unsafe(rootKey)}
            AND live.retired_at IS NULL AND NOT live.deleted
            AND versions.source_id = ${input.source.projectionId}
            AND versions.status IN ${sql.unsafe(PUBLISHED)}
        )
    )
    INSERT INTO ${sql(IDENTITIES)} (
      version_id, entity_kind, identity_key, sort_key, diff_required, expand_at, source_key,
      target_key
    )
    SELECT ${versionId}, 'object', identity_key, ${sql.unsafe(SORT_KEY)}, TRUE, NULL, NULL, NULL
    FROM keyed
    ON CONFLICT DO NOTHING
  `
  return planned.count
}

export class PgOntologyReplacementPlanStorage implements OntologyReplacementPlanStorage {
  constructor(private readonly sql: SQLClient) {}

  async open(input: OpenReplacementPlanInput): Promise<OpenedReplacementPlan> {
    const { commit } = input
    assertReplacementPlanCommit(commit)
    return runPgTransaction(this.sql, async (sql) => {
      const candidate = await requireCandidate(sql, input, true)
      const [active] = await sql<
        { readonly materialization_id: string; readonly last_commit_id: string | null }[]
      >`
        SELECT materialization_id, last_commit_id FROM ontology_sources
        WHERE project_id = ${input.projectId} AND source_id = ${input.source.projectionId}
          AND status = 'active'
      `
      const replacedMaterializationId = active?.materialization_id ?? null
      const replacedLastCommitId = active?.last_commit_id ?? null
      const existing = await planRow(sql, candidate.version_id)
      // A plan decides the entities of the source it replaces: once that moved, it starts over.
      if (
        existing?.replaced_materialization_id === replacedMaterializationId &&
        existing.replaced_last_commit_id === replacedLastCommitId
      ) {
        return { committedAt: toIsoString(existing.committed_at) }
      }
      if (existing) await deletePlan(sql, candidate.version_id)
      await sql`
        INSERT INTO ontology_replacement_plans (
          version_id, project_id, commit_id, committed_at, replaced_materialization_id,
          replaced_last_commit_id, watermark
        ) VALUES (
          ${candidate.version_id}, ${input.projectId}, ${commit.id}, ${commit.committedAt},
          ${replacedMaterializationId}, ${replacedLastCommitId}, pg_current_snapshot()
        )
      `
      const rows = replacementSourceRows(sql, {
        projectId: input.projectId,
        sourceId: input.source.projectionId,
        materializationId: input.materializationId,
        incremental: candidate.base_materialization_id !== null,
      })
      // Every entity of the candidate and of the roots it replaces needs a diff.
      const sourceKey = columnKeyExpression(["source_type_id", "source_primary_id"])
      const targetKey = columnKeyExpression(["target_type_id", "target_primary_id"])
      const opened = await sql`
        WITH keyed AS (
          SELECT DISTINCT entity_kind, CASE entity_kind
            WHEN 'object' THEN ${sql.unsafe(columnKeyExpression(["object_type_id", "primary_id"]))}
            ELSE ${sql.unsafe(
              columnKeyExpression([
                "source_type_id",
                "source_primary_id",
                "link_id",
                "target_type_id",
                "target_primary_id",
              ])
            )}
          END AS identity_key,
          CASE entity_kind
            WHEN 'link' THEN ${sql.unsafe(sourceKey)}
          END AS source_key,
          CASE entity_kind
            WHEN 'link' THEN ${sql.unsafe(targetKey)}
          END AS target_key
          FROM (${rows}) AS rows
        )
        INSERT INTO ${sql(IDENTITIES)} (
          version_id, entity_kind, identity_key, sort_key, diff_required, expand_at, source_key,
          target_key
        )
        SELECT ${candidate.version_id}, entity_kind, identity_key,
          ${sql.unsafe(SORT_KEY)}, TRUE, CASE entity_kind WHEN 'link' THEN 0 END, source_key,
          target_key
        FROM keyed
      `
      const created = input.createdObjects
        ? await planCreatedObjects(
            sql,
            input,
            candidate.version_id,
            input.createdObjects.objectTypeId
          )
        : 0
      if (opened.count + created >= ANALYZE_ROWS) await analyzePlans(sql)
      return { committedAt: commit.committedAt }
    })
  }

  async *streamState(
    input: StreamReplacementPlanStateInput
  ): AsyncIterable<ReplacementPlanStatePage> {
    assertPageRows(input.pageRows)
    const versionId = await runPgTransaction(this.sql, async (sql) => {
      const { candidate } = await requirePlan(sql, input)
      if (input.entityKind === "object" && candidate.projection_kind !== "object") {
        throw new MaterializationConflictError(
          "source-materialization",
          "Link projection replacement cannot stream object state."
        )
      }
      if (input.entityKind === "link") {
        if ((await unplannedCount(sql, candidate.version_id, "object")) > 0) {
          throw new MaterializationConflictError(
            "effective-state",
            "Object projection replacement must plan every object before its links."
          )
        }
        const expanded = await expandLinks(sql, candidate.version_id, input.projectId, "pending")
        if (expanded >= ANALYZE_ROWS && !isWithinPgTransaction(this.sql)) await analyzePlans(sql)
      }
      return candidate.version_id
    })
    let after = ""
    let streamed = 0
    while (true) {
      // Each page reads its state and the revision of that state in one snapshot.
      const page = await runPgTransaction(
        this.sql,
        async (sql) => {
          const { candidate } = await requirePlan(sql, input)
          const rows = await sql<IdentityRow[]>`
            SELECT identity_key, sort_key, diff_required FROM ${sql(IDENTITIES)}
            WHERE version_id = ${candidate.version_id} AND entity_kind = ${input.entityKind}
              AND planned_revision IS NULL AND sort_key > ${after}
            ORDER BY sort_key
            LIMIT ${input.pageRows}
          `
          if (rows.length === 0) return null
          after = rows[rows.length - 1]!.sort_key
          streamed += rows.length
          const state = await readPage(sql, input, candidate, rows)
          await sql.unsafe(
            `UPDATE ${IDENTITIES} AS identities
             SET read_revision = ${revision(input.entityKind)}
             WHERE version_id = $2 AND entity_kind = $3 AND identity_key = ANY($4::text[])`,
            [
              input.projectId,
              candidate.version_id,
              input.entityKind,
              rows.map((row) => row.identity_key),
            ]
          )
          return state
        },
        { isolation: "repeatableRead" }
      )
      if (!page) {
        // Every page is staged by now: later lookups and the commit join this work. Never in the
        // commit transaction, where ANALYZE would hold a lock other commits queue behind.
        if (streamed > 0 && !isWithinPgTransaction(this.sql)) {
          await analyzeStagedWork(this.sql, versionId)
        }
        return
      }
      yield page
    }
  }

  async stage(input: StageReplacementPlanInput): Promise<void> {
    await runPgTransaction(this.sql, async (sql) => {
      const { plan, candidate } = await requirePlan(sql, input)
      const identities = prepareReplacementIdentities(input, planCommit(plan))
      const versionId = candidate.version_id
      const existence = identities.map(identityExistence)
      // Only an identity streamed and still to plan has the revision its work is planned from,
      // and holds no work: unplanning one deletes its work and forgets what it read.
      const planned = await sql`
        UPDATE ${sql(IDENTITIES)} AS identities
        SET planned_revision = identities.read_revision,
          classified = planned.classified,
          change = planned.change,
          planned_exists = planned.planned_exists,
          flips = planned.flips,
          -- A planned object may flip its existence: the next link expansion starts from it.
          expand_at = CASE identities.entity_kind
            WHEN 'object' THEN (
              SELECT expansions FROM ontology_replacement_plans WHERE version_id = ${versionId}
            )
            ELSE identities.expand_at
          END
        FROM (
          -- Each key is sought by its index, whatever the plan tables' statistics say: they are
          -- taken before any revision was read, and would have every identity scanned per key.
          SELECT planned.*, target.ctid AS target
          FROM unnest(
            ${identities.map((identity) => identity.kind)}::text[],
            ${identities.map((identity) => identity.key)}::text[],
            ${booleanTexts(identities.map((identity) => identity.classified))}::text[]::boolean[],
            ${identities.map((identity) => identity.change)}::text[],
            ${booleanTexts(existence.map((value) => value.plannedExists))}::text[]::boolean[],
            ${booleanTexts(existence.map((value) => value.flips))}::text[]::boolean[]
          ) AS planned(entity_kind, identity_key, classified, change, planned_exists, flips)
          CROSS JOIN LATERAL (
            SELECT ctid FROM ${sql(IDENTITIES)}
            WHERE version_id = ${versionId} AND entity_kind = planned.entity_kind
              AND identity_key = planned.identity_key COLLATE "C"
              AND read_revision IS NOT NULL AND planned_revision IS NULL
            -- Keeps the planner from flattening the lookup into a join it would reorder.
            OFFSET 0
          ) AS target
        ) AS planned
        WHERE identities.ctid = planned.target
      `
      if (planned.count !== identities.length) {
        throw new MaterializationValidationError(
          `Replacement identity ${await firstUnstreamed(sql, versionId, identities)} is not streamed and still to plan.`
        )
      }
      await copyAppliedWork(sql, versionId, identities)
    })
  }

  async refresh(input: ReplacementPlanRef): Promise<ReplacementPlanStatus> {
    // Already within the commit transaction there: the unplanning and its work go together.
    return runPgTransaction(this.sql, async (sql) => {
      const { candidate } = await requirePlan(sql, input)
      const versionId = candidate.version_id
      const unplanned = await unplanStaleIdentities(sql, versionId, input.projectId)
      if (unplanned > 0) return { fresh: false, unplanned }
      return { fresh: true, counts: await replacementPlanCounts(sql, versionId) }
    })
  }

  async purge(input: PurgeReplacementPlansInput): Promise<number> {
    assertNonblank(input.projectId, "Replacement plan purge project id")
    assertPositiveInteger(input.limit, "Replacement plan purge limit")
    const purged = await this.purgeSpent(input)
    if (purged < input.limit) await giveBackPlanSpace(this.sql)
    return purged
  }

  private purgeSpent(input: PurgeReplacementPlansInput): Promise<number> {
    return runPgTransaction(this.sql, async (sql) => {
      let deleted = 0
      // A plan's row goes last, so a plan whose rows outlast the budget is found again next time.
      while (deleted < input.limit) {
        const [spent] = await sql<{ readonly version_id: string }[]>`
          SELECT plans.version_id FROM ontology_replacement_plans AS plans
          JOIN ontology_sources AS versions USING (version_id)
          WHERE plans.project_id = ${input.projectId} AND versions.status <> 'ready'
          ORDER BY plans.version_id
          LIMIT 1
        `
        if (!spent) break
        for (const [table, column] of [
          [PG_PLAN_WORK_TABLE, "work_id"],
          [IDENTITIES, "version_id"],
        ] as const) {
          const rows = await sql`
            DELETE FROM ${sql(table)} WHERE ctid = ANY(ARRAY(
              SELECT ctid FROM ${sql(table)} WHERE ${sql(column)} = ${spent.version_id}
              LIMIT ${input.limit - deleted}
            ))
          `
          deleted += rows.count
          if (deleted >= input.limit) return deleted
        }
        await sql`DELETE FROM ontology_replacement_plans WHERE version_id = ${spent.version_id}`
        deleted += 1
      }
      return deleted + (await purgeTouches(sql, input.projectId, input.limit - deleted))
    })
  }
}

/**
 * Every plan fills and empties the same two tables, and DELETE leaves them, and above all their
 * indexes, as large as the largest plan ever was. Once no plan is left, TRUNCATE gives that space
 * back to the operating system.
 *
 * The first check takes no lock, so a pass while plans exist costs one index probe. The second
 * runs under a SHARE lock on the plans table, which a session opening or deleting a plan cannot
 * hold beside it, so no plan appears before the TRUNCATE; rows left without a plan belong to no
 * one. A snapshot older than the TRUNCATE sees the tables empty, and only a session reading a
 * plan that is already gone could hold one: its commit fails on the plan anyway. Every lock is
 * taken with NOWAIT, so a session using the tables keeps them and the next pass tries again.
 */
async function giveBackPlanSpace(client: SQLClient): Promise<void> {
  if (isWithinPgTransaction(client)) return
  const [unlocked] = await client<{ readonly planned: boolean; readonly bytes: string }[]>`
    SELECT EXISTS (SELECT 1 FROM ontology_replacement_plans) AS planned,
      (pg_total_relation_size(${PG_PLAN_WORK_TABLE}::regclass)
        + pg_total_relation_size(${IDENTITIES}::regclass))::text AS bytes
  `
  if (unlocked!.planned || Number(unlocked!.bytes) < RECLAIMABLE_PLAN_BYTES) return

  try {
    await runPgTransaction(client, async (sql) => {
      await sql`LOCK TABLE ontology_replacement_plans IN SHARE MODE NOWAIT`
      await sql`
        LOCK TABLE ${sql(PG_PLAN_WORK_TABLE)}, ${sql(IDENTITIES)} IN ACCESS EXCLUSIVE MODE NOWAIT
      `
      const [locked] = await sql<{ readonly planned: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM ontology_replacement_plans) AS planned
      `
      if (!locked!.planned) await sql`TRUNCATE ${sql(PG_PLAN_WORK_TABLE)}, ${sql(IDENTITIES)}`
    })
  } catch (error) {
    // The plans are purged already; the space waits for a pass that can take the locks.
    if (isLockConflict(error)) return
    console.warn(
      `[SixbPg] The replacement plan tables are empty, but giving their space back failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
}

/**
 * Returns to planning every identity whose effective row moved since it was planned, and counts
 * those the plan still has to plan. Nothing is checked when no commit landed since the last time.
 */
async function unplanStaleIdentities(
  sql: SQLClient,
  versionId: string,
  projectId: string
): Promise<number> {
  const pending = await unplannedCount(sql, versionId)
  if (pending > 0 || !(await committedSince(sql, versionId, projectId))) return pending

  const whole = await touchesIncomplete(sql, versionId, projectId)
  // Taken before the revisions are read, so a commit they might miss stays past the watermark.
  const [seen] = await sql<{ readonly snapshot: string }[]>`
    SELECT pg_current_snapshot()::text AS snapshot
  `

  let unplanned = 0
  for (const kind of ["object", "link"] as const) {
    const stale = await sql.unsafe(
      `${whole ? "" : `WITH ${TOUCHED}`}
       UPDATE ${IDENTITIES} AS identities
       SET read_revision = NULL, planned_revision = NULL, classified = FALSE, change = NULL,
         planned_exists = NULL, flips = FALSE
       WHERE identities.version_id = $2 AND identities.entity_kind = '${kind}'
         ${whole ? "" : `AND identities.identity_key = ANY(ARRAY(${touchedIdentities(kind)}))`}
         AND identities.planned_revision IS DISTINCT FROM ${revision(kind)}`,
      [projectId, versionId]
    )
    if (stale.count === 0) continue
    await dropUnplannedWork(sql, versionId, kind)
    unplanned += stale.count
  }
  unplanned += whole
    ? await expandLinks(sql, versionId, projectId, "all")
    : await expandTouched(sql, versionId, projectId)

  await sql`
    UPDATE ontology_replacement_plans SET watermark = ${seen!.snapshot}::pg_snapshot
    WHERE version_id = ${versionId}
  `
  return unplanned
}

/** The fresh, fully planned plan a session applies, with exactly its commit. */
export async function boundReplacementPlan(
  sql: SQLClient,
  header: {
    readonly commit: OntologyCommitWrite
    readonly plan?: {
      readonly source: { readonly projectionId: string }
      readonly materializationId: string
    }
  }
): Promise<PgReplacementPlan> {
  const ref = header.plan
  const candidate = ref
    ? await sourceRow(sql, header.commit.projectId, ref.source.projectionId, ref.materializationId)
    : null
  // Held until the commit ends: an object type migration deletes the plans no commit is applying.
  const plan = candidate ? await planRow(sql, candidate.version_id, { lock: true }) : null
  if (!ref || !candidate || !plan || header.commit.intent.kind !== "projection") {
    throw new MaterializationConflictError(
      "source-materialization",
      "A plan-bound session needs the open plan of a projection candidate."
    )
  }
  const opened = planCommit(plan)
  if (opened.commitId !== header.commit.id || opened.committedAt !== header.commit.committedAt) {
    throw new MaterializationValidationError(
      "A plan-bound session must begin with the commit its plan carries."
    )
  }

  // Commits of other object types keep landing after the plan's refresh: they move nothing it read.
  if ((await unplanStaleIdentities(sql, candidate.version_id, header.commit.projectId)) > 0) {
    throw new MaterializationValidationError(
      "A replacement plan applies only fully planned and just refreshed."
    )
  }
  return { versionId: candidate.version_id, projectionKind: candidate.projection_kind }
}

/**
 * Every identity the plan decides with a diff is classified, and nothing else is. Staging records
 * whether an identity's work holds its classification, so this reads identities only.
 */
export async function assertReplacementPlanCoverage(
  sql: SQLClient,
  plan: PgReplacementPlan
): Promise<void> {
  const [mismatch] = await sql`
    SELECT 1 FROM ${sql(IDENTITIES)}
    WHERE version_id = ${plan.versionId}
      AND classified <> (diff_required AND (entity_kind = 'link' OR ${plan.projectionKind === "object"}))
    LIMIT 1
  `
  if (mismatch) {
    invalidCorrelation("Projection replacement classification coverage does not match its plan.")
  }
}

/** The change counts of a plan, from what its identities planned. */
export async function replacementPlanCounts(
  sql: SQLClient,
  versionId: string
): Promise<EffectiveChangeCounts> {
  const rows = await sql<
    {
      readonly entity_kind: "object" | "link"
      readonly change: "created" | "updated" | "deleted" | "unchanged"
      readonly count: number | string
    }[]
  >`
    SELECT entity_kind, COALESCE(change, 'unchanged') AS change, COUNT(*) AS count
    FROM ${sql(IDENTITIES)}
    WHERE version_id = ${versionId} AND classified
    GROUP BY entity_kind, COALESCE(change, 'unchanged')
  `
  const count = (kind: "object" | "link", change: string) =>
    Number(rows.find((row) => row.entity_kind === kind && row.change === change)?.count ?? 0)
  return {
    objectsCreated: count("object", "created"),
    objectsUpdated: count("object", "updated"),
    objectsDeleted: count("object", "deleted"),
    objectsUnchanged: count("object", "unchanged"),
    linksCreated: count("link", "created"),
    linksUpdated: count("link", "updated"),
    linksDeleted: count("link", "deleted"),
    linksUnchanged: count("link", "unchanged"),
  }
}

/**
 * Whether a commit of the project that this transaction sees is missing from the plan's watermark
 * snapshot. Transaction ids only order commits of one cluster: after a logical restore into
 * another, restored ids may lie ahead of this one's, and a restored plan's watermark too. Neither
 * ever reads as fresh: a commit this snapshot does not see counts for nothing, and a watermark
 * from beyond it counts as stale, so `refresh` checks every revision and resets it.
 */
async function committedSince(sql: SQLClient, versionId: string, projectId: string) {
  const [row] = await sql<{ readonly committed: boolean }[]>`
    SELECT pg_snapshot_xmax(plans.watermark) > pg_snapshot_xmax(pg_current_snapshot()) OR EXISTS (
      SELECT 1 FROM ontology_commits AS commits
      WHERE commits.project_id = ${projectId}
        AND commits.xact_id >= pg_snapshot_xmin(plans.watermark)
        AND NOT pg_visible_in_snapshot(commits.xact_id, plans.watermark)
        AND pg_visible_in_snapshot(commits.xact_id, pg_current_snapshot())
    ) AS committed
    FROM ontology_replacement_plans AS plans
    WHERE plans.version_id = ${versionId}
  `
  return row?.committed ?? true
}

async function readPage(
  sql: SQLClient,
  input: StreamReplacementPlanStateInput,
  candidate: PgOntologySourceRow,
  rows: readonly IdentityRow[]
): Promise<ReplacementPlanStatePage> {
  const reader = new PgMaterializationStateReader(sql, input.projectId)
  if (input.entityKind === "object") {
    const refs = rows.map((row) => {
      const [objectTypeId, primaryId] = JSON.parse(row.identity_key) as string[]
      return { objectTypeId: objectTypeId!, primaryId: primaryId! }
    })
    return {
      objects: await reader.replacementObjectStates(
        input.source.projectionId,
        input.materializationId,
        refs
      ),
      links: [],
      endpoints: [],
    }
  }
  const identities = rows.map((row) => {
    const parts = JSON.parse(row.identity_key) as string[]
    const ref: OntologyLinkRef = {
      source: { objectTypeId: parts[0]!, primaryId: parts[1]! },
      linkId: parts[2]!,
      target: { objectTypeId: parts[3]!, primaryId: parts[4]! },
    }
    return { ref, sortKey: row.sort_key, diffRequired: row.diff_required }
  })
  const [previous] = await sql<{ readonly materialization_id: string }[]>`
    SELECT materialization_id FROM ontology_sources
    WHERE project_id = ${input.projectId} AND source_id = ${input.source.projectionId}
      AND status = 'active'
  `
  const links = await reader.replacementLinkStates(
    input.source.projectionId,
    input.materializationId,
    [input.materializationId, ...(previous ? [previous.materialization_id] : [])],
    identities,
    candidate.base_materialization_id !== null
  )
  return {
    objects: [],
    links,
    endpoints: await endpoints(
      sql,
      candidate.version_id,
      input.projectId,
      identities.flatMap(({ ref }) => [ref.source, ref.target])
    ),
  }
}

/** Planned existence where the plan decides an endpoint, effective existence elsewhere. */
async function endpoints(
  sql: SQLClient,
  versionId: string,
  projectId: string,
  refs: readonly OntologyObjectRef[]
): Promise<MaterializationObjectExistence[]> {
  const unique = [...new Map(refs.map((ref) => [objectRefKey(ref), ref] as const)).values()]
  const rows = await sql<{ readonly key: string; readonly exists: boolean }[]>`
    SELECT requested.key, COALESCE(
      (SELECT planned_exists FROM ${sql(IDENTITIES)}
        WHERE version_id = ${versionId} AND entity_kind = 'object'
          AND identity_key = requested.key),
      EXISTS (
        SELECT 1 FROM objects
        WHERE project_id = ${projectId} AND object_type_id = requested.key::jsonb->>0
          AND primary_id = requested.key::jsonb->>1
      )
    ) AS exists
    FROM unnest(${unique.map((ref) => objectRefKey(ref))}::text[]) AS requested(key)
  `
  const existence = new Map(rows.map((row) => [row.key, row.exists] as const))
  return unique.map((ref) => ({ ref, exists: existence.get(objectRefKey(ref)) ?? false }))
}

/** The keys of the links of `relation` (columns as `links`), and of both their endpoints. */
function linkKeys(relation: string): string {
  const key = columnKeyExpression(LINK_COLUMNS.split(", "))
  return `SELECT ${key} AS identity_key,
      ${columnKeyExpression(["source_type_id", "source_id"])} AS source_key,
      ${columnKeyExpression(["target_type_id", "target_id"])} AS target_key
    FROM ${relation}`
}

const LINK_COLUMNS = "source_type_id, source_id, link_id, target_type_id, target_id"

/** The run of link expansion an identity added now waits for: the next one. */
const NEXT_EXPANSION = `(SELECT expansions FROM ontology_replacement_plans WHERE version_id = $2)`

/**
 * Inserts the links of `incident_links` (columns as `links`) as identities that need a diff, or
 * makes an existing member need one; the next expansion starts from each of them.
 */
const INSERT_INCIDENT_LINKS = `
  INSERT INTO ${IDENTITIES} AS identities (
    version_id, entity_kind, identity_key, sort_key, diff_required, expand_at, source_key,
    target_key
  )
  SELECT $2, 'link', identity_key, ${SORT_KEY}, TRUE, ${NEXT_EXPANSION}, source_key, target_key
  FROM (${linkKeys("incident_links")}) AS keyed
  ON CONFLICT (version_id, entity_kind, identity_key) DO UPDATE
  SET diff_required = TRUE, read_revision = NULL, planned_revision = NULL, classified = FALSE,
    change = NULL, expand_at = EXCLUDED.expand_at
  WHERE NOT identities.diff_required`

/** Inserts the links of `members` (columns as `links`) as identities planned without a diff. */
const INSERT_MEMBER_LINKS = `
  INSERT INTO ${IDENTITIES} (
    version_id, entity_kind, identity_key, sort_key, diff_required, source_key, target_key
  )
  SELECT $2, 'link', identity_key, ${SORT_KEY}, FALSE, source_key, target_key
  FROM (${linkKeys("members")}) AS keyed
  ON CONFLICT (version_id, entity_kind, identity_key) DO NOTHING`

/**
 * Adds the links the plan must decide besides its own: those incident to an object it flips,
 * and every member of a scope it changes. `pending` starts only from the identities planned or
 * added since the previous expansion, `all` from every identity. Returns how many identities this
 * left to plan, counting an existing member that now needs a diff. What commits add later is
 * found from their touches by `expandTouched`.
 */
async function expandLinks(
  sql: SQLClient,
  versionId: string,
  projectId: string,
  from: "pending" | "all"
): Promise<number> {
  const pending = from === "pending"
  const incidentObjects = `SELECT identity_key::jsonb->>0 AS object_type_id,
      identity_key::jsonb->>1 AS primary_id
    FROM ${IDENTITIES}
    WHERE version_id = $2 AND entity_kind = 'object' AND flips
      ${pending ? `AND expand_at = ${NEXT_EXPANSION}` : ""}`
  const live = `JOIN ontology_source_roots AS roots ON roots.id = rows.root_id
      AND roots.project_id = $1 AND roots.retired_at IS NULL AND NOT roots.deleted
    JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
      AND versions.status IN ${PUBLISHED}`
  const incident = await sql.unsafe(
    `WITH incident_objects AS (${incidentObjects}), incident_links AS (
      SELECT links.source_type_id, links.source_id, links.link_id,
        links.target_type_id, links.target_id
      FROM links JOIN incident_objects
        ON incident_objects.object_type_id = links.source_type_id
       AND incident_objects.primary_id = links.source_id
      WHERE links.project_id = $1
      UNION
      SELECT links.source_type_id, links.source_id, links.link_id,
        links.target_type_id, links.target_id
      FROM links JOIN incident_objects
        ON incident_objects.object_type_id = links.target_type_id
       AND incident_objects.primary_id = links.target_id
      WHERE links.project_id = $1
      UNION
      SELECT overrides.source_type_id, overrides.source_primary_id, overrides.link_id,
        overrides.target_type_id, overrides.target_primary_id
      FROM ontology_link_overrides AS overrides JOIN incident_objects
        ON incident_objects.object_type_id = overrides.source_type_id
       AND incident_objects.primary_id = overrides.source_primary_id
      WHERE overrides.project_id = $1
      UNION
      SELECT overrides.source_type_id, overrides.source_primary_id, overrides.link_id,
        overrides.target_type_id, overrides.target_primary_id
      FROM ontology_link_overrides AS overrides JOIN incident_objects
        ON incident_objects.object_type_id = overrides.target_type_id
       AND incident_objects.primary_id = overrides.target_primary_id
      WHERE overrides.project_id = $1
      UNION
      SELECT rows.source_type_id, rows.source_primary_id, rows.link_id,
        rows.target_type_id, rows.target_primary_id
      FROM ontology_source_rows AS rows ${live}
      JOIN incident_objects
        ON incident_objects.object_type_id = rows.source_type_id
       AND incident_objects.primary_id = rows.source_primary_id
      WHERE rows.entity_kind = 'link'
      UNION
      SELECT rows.source_type_id, rows.source_primary_id, rows.link_id,
        rows.target_type_id, rows.target_primary_id
      FROM ontology_source_rows AS rows ${live}
      JOIN incident_objects
        ON incident_objects.object_type_id = rows.target_type_id
       AND incident_objects.primary_id = rows.target_primary_id
      WHERE rows.entity_kind = 'link'
    )
    ${INSERT_INCIDENT_LINKS}`,
    [projectId, versionId]
  )
  // An upgraded member planned without a diff keeps no work from before.
  if (incident.count > 0) await dropUnplannedWork(sql, versionId, "link")
  const members = await sql.unsafe(
    `WITH scopes AS (
      SELECT DISTINCT identity_key::jsonb->>0 AS source_type_id,
        identity_key::jsonb->>1 AS source_id, identity_key::jsonb->>2 AS link_id
      FROM ${IDENTITIES}
      WHERE version_id = $2 AND entity_kind = 'link' AND diff_required
        ${pending ? `AND expand_at = ${NEXT_EXPANSION}` : ""}
    ), members AS (
      SELECT links.source_type_id, links.source_id, links.link_id,
        links.target_type_id, links.target_id
      FROM links JOIN scopes USING (source_type_id, source_id, link_id)
      WHERE links.project_id = $1
      UNION
      SELECT overrides.source_type_id, overrides.source_primary_id, overrides.link_id,
        overrides.target_type_id, overrides.target_primary_id
      FROM ontology_link_overrides AS overrides JOIN scopes
        ON scopes.source_type_id = overrides.source_type_id
       AND scopes.source_id = overrides.source_primary_id
       AND scopes.link_id = overrides.link_id
      WHERE overrides.project_id = $1 AND overrides.identity_kind = 'slot'
    )
    ${INSERT_MEMBER_LINKS}`,
    [projectId, versionId]
  )
  await sql`
    UPDATE ontology_replacement_plans SET expansions = expansions + 1
    WHERE version_id = ${versionId}
  `
  return incident.count + members.count
}

/**
 * What the commits since the watermark of plan `$2` touched in project `$1`: those its snapshot
 * did not see and this one does.
 */
const TOUCHED = `touched AS MATERIALIZED (
  SELECT DISTINCT touches.entity_kind, touches.identity_key
  FROM ontology_replacement_plans AS plans
  JOIN ontology_commit_touches AS touches ON touches.project_id = $1
    AND touches.xact_id >= pg_snapshot_xmin(plans.watermark)
    AND NOT pg_visible_in_snapshot(touches.xact_id, plans.watermark)
    AND pg_visible_in_snapshot(touches.xact_id, pg_current_snapshot())
  WHERE plans.version_id = $2
)`

/**
 * The keys of the identities of `kind` of plan `$2` whose revision reads something `touched`
 * holds: an object its own row, override and telemetry; a link its row and edge override, its
 * scope's slot override, its live source assertion and its endpoints. A scope's links are found
 * from its source object. Each lookup is an indexed `= ANY`, whatever the plan tables' statistics.
 */
function touchedIdentities(kind: "object" | "link"): string {
  if (kind === "object") {
    return `SELECT identity_key FROM touched WHERE entity_kind = 'object'`
  }
  const sourceKey = columnKeyExpression(["(identity_key::jsonb->>0)", "(identity_key::jsonb->>1)"])
  return `SELECT identity_key FROM touched WHERE entity_kind = 'link'
    UNION ALL
    SELECT links.identity_key FROM ${IDENTITIES} AS links
    WHERE links.version_id = $2 AND links.source_key = ANY(ARRAY(
      SELECT ${sourceKey} FROM touched WHERE entity_kind IN ('object', 'scope')
    ))
    UNION ALL
    SELECT links.identity_key FROM ${IDENTITIES} AS links
    WHERE links.version_id = $2 AND links.target_key = ANY(ARRAY(
      SELECT identity_key FROM touched WHERE entity_kind = 'object'
    ))`
}

/**
 * Adds the links commits brought within the plan's reach, from what they touched: a link that
 * now exists incident to an object the plan flips, or in a scope a planned link changes. It
 * considers the links `expandLinks` would find, among those the commits touched.
 */
async function expandTouched(
  sql: SQLClient,
  versionId: string,
  projectId: string
): Promise<number> {
  const touchedLinks = `touched_links AS (
    SELECT identity_key, identity_key::jsonb->>0 AS source_type_id,
      identity_key::jsonb->>1 AS source_id, identity_key::jsonb->>2 AS link_id,
      identity_key::jsonb->>3 AS target_type_id, identity_key::jsonb->>4 AS target_id
    FROM touched WHERE entity_kind = 'link'
  ), slot_targets AS (
    SELECT overrides.source_type_id, overrides.source_primary_id AS source_id, overrides.link_id,
      overrides.target_type_id, overrides.target_primary_id AS target_id
    FROM touched JOIN ontology_link_overrides AS overrides ON overrides.project_id = $1
      AND overrides.identity_kind = 'slot' AND overrides.identity_key = touched.identity_key::jsonb
    WHERE touched.entity_kind = 'scope'
  )`
  const columns = LINK_COLUMNS
  const sourceKey = columnKeyExpression(["candidates.source_type_id", "candidates.source_id"])
  const targetKey = columnKeyExpression(["candidates.target_type_id", "candidates.target_id"])
  const effective = `EXISTS (
    SELECT 1 FROM links AS stored
    WHERE stored.project_id = $1 AND stored.source_type_id = touched_links.source_type_id
      AND stored.source_id = touched_links.source_id AND stored.link_id = touched_links.link_id
      AND stored.target_type_id = touched_links.target_type_id
      AND stored.target_id = touched_links.target_id
  )`
  const incident = await sql.unsafe(
    `WITH ${TOUCHED}, ${touchedLinks}, incident_links AS (
      SELECT candidates.* FROM (
        SELECT ${columns} FROM touched_links
        WHERE ${effective} OR EXISTS (
          SELECT 1 FROM ontology_link_overrides AS overrides
          WHERE overrides.project_id = $1 AND overrides.identity_kind = 'edge'
            AND overrides.identity_key = touched_links.identity_key::jsonb
        ) OR EXISTS (
          SELECT 1 FROM ontology_source_rows AS rows
          JOIN ontology_source_roots AS roots ON roots.id = rows.root_id
            AND roots.project_id = $1 AND roots.retired_at IS NULL AND NOT roots.deleted
          JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
            AND versions.status IN ${PUBLISHED}
          WHERE rows.entity_kind = 'link' AND rows.source_type_id = touched_links.source_type_id
            AND rows.source_primary_id = touched_links.source_id
            AND rows.link_id = touched_links.link_id
            AND rows.target_type_id = touched_links.target_type_id
            AND rows.target_primary_id = touched_links.target_id
        )
        UNION
        SELECT ${columns} FROM slot_targets
      ) AS candidates
      WHERE EXISTS (
        SELECT 1 FROM ${IDENTITIES} AS flipped
        WHERE flipped.version_id = $2 AND flipped.entity_kind = 'object' AND flipped.flips
          AND flipped.identity_key IN (${sourceKey}, ${targetKey})
      )
    )
    ${INSERT_INCIDENT_LINKS}`,
    [projectId, versionId]
  )
  if (incident.count > 0) await dropUnplannedWork(sql, versionId, "link")
  const members = await sql.unsafe(
    `WITH ${TOUCHED}, ${touchedLinks}, members AS (
      SELECT candidates.* FROM (
        SELECT ${columns} FROM touched_links WHERE ${effective}
        UNION
        SELECT ${columns} FROM slot_targets
      ) AS candidates
      WHERE EXISTS (
        SELECT 1 FROM ${IDENTITIES} AS changed
        WHERE changed.version_id = $2 AND changed.source_key = ${sourceKey}
          AND changed.diff_required AND changed.identity_key::jsonb->>2 = candidates.link_id
      )
    )
    ${INSERT_MEMBER_LINKS}`,
    [projectId, versionId]
  )
  return incident.count + members.count
}

/**
 * Whether the touches since the plan's watermark may be incomplete, so that `refresh` checks every
 * identity: purge deleted touches the watermark did not see, or the watermark comes from a cluster
 * further along (see `committedSince`).
 */
async function touchesIncomplete(
  sql: SQLClient,
  versionId: string,
  projectId: string
): Promise<boolean> {
  const [row] = await sql<{ readonly incomplete: boolean }[]>`
    SELECT pg_snapshot_xmax(plans.watermark) > pg_snapshot_xmax(pg_current_snapshot())
      OR COALESCE(pg_snapshot_xmin(plans.watermark) < (
        SELECT xact_id FROM ontology_commit_touch_horizons WHERE project_id = ${projectId}
      ), FALSE) AS incomplete
    FROM ontology_replacement_plans AS plans
    WHERE plans.version_id = ${versionId}
  `
  return row?.incomplete ?? true
}

/**
 * Deletes touches no ready plan of the project needs, up to `limit`: those of commits every ready
 * plan's watermark sees. A plan opening meanwhile may not be visible yet, so the horizon records
 * how far touches are gone, and a plan watermarked before it checks every identity.
 */
async function purgeTouches(sql: SQLClient, projectId: string, limit: number): Promise<number> {
  if (limit <= 0) return 0
  const [horizon] = await sql<{ readonly xact_id: string }[]>`
    SELECT LEAST(
      pg_snapshot_xmin(pg_current_snapshot()),
      (SELECT pg_snapshot_xmin(plans.watermark) FROM ontology_replacement_plans AS plans
        JOIN ontology_sources AS versions USING (version_id)
        WHERE plans.project_id = ${projectId} AND versions.status = 'ready'
        ORDER BY 1 LIMIT 1)
    )::text AS xact_id
  `
  const deleted = await sql`
    DELETE FROM ontology_commit_touches WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM ontology_commit_touches
      WHERE project_id = ${projectId} AND xact_id < ${horizon!.xact_id}::xid8
      LIMIT ${limit}
    ))
  `
  if (deleted.count > 0) {
    await sql`
      INSERT INTO ontology_commit_touch_horizons AS horizons (project_id, xact_id)
      VALUES (${projectId}, ${horizon!.xact_id}::xid8)
      ON CONFLICT (project_id) DO UPDATE
      SET xact_id = GREATEST(horizons.xact_id, EXCLUDED.xact_id)
    `
  }
  return deleted.count
}

async function analyzePlans(sql: SQLClient): Promise<void> {
  await sql`ANALYZE ${sql(IDENTITIES)}, ${sql(PG_PLAN_WORK_TABLE)}`
}

/**
 * Analyzes the plan tables once the plan holds `ANALYZE_ROWS` rows of work. Counted in work rows,
 * not identities: a changed object stages its change and its event.
 */
async function analyzeStagedWork(sql: SQLClient, versionId: string): Promise<void> {
  const [staged] = await sql<{ readonly rows: number | string }[]>`
    SELECT COUNT(*) AS rows FROM (
      SELECT 1 FROM ${sql(PG_PLAN_WORK_TABLE)} WHERE work_id = ${versionId} LIMIT ${ANALYZE_ROWS}
    ) AS work
  `

  if (Number(staged?.rows ?? 0) < ANALYZE_ROWS) return
  await analyzePlans(sql)
}

/**
 * Deletes the work of the identities of `kind` left to plan: an identity to plan holds none. The
 * keys come first, so the work is sought by key whatever the plan tables' statistics.
 */
async function dropUnplannedWork(
  sql: SQLClient,
  versionId: string,
  kind: "object" | "link"
): Promise<void> {
  await sql`
    DELETE FROM ${sql(PG_PLAN_WORK_TABLE)}
    WHERE work_id = ${versionId} AND entity_kind = ${kind} AND identity_key = ANY(ARRAY(
      SELECT identity_key FROM ${sql(IDENTITIES)}
      WHERE version_id = ${versionId} AND entity_kind = ${kind} AND planned_revision IS NULL
    ))
  `
}

async function unplannedCount(
  sql: SQLClient,
  versionId: string,
  kind?: "object" | "link"
): Promise<number> {
  const [row] = await sql<{ readonly count: number | string }[]>`
    SELECT COUNT(*) AS count FROM ${sql(IDENTITIES)}
    WHERE version_id = ${versionId} AND planned_revision IS NULL
      ${kind ? sql`AND entity_kind = ${kind}` : sql``}
  `
  return Number(row?.count ?? 0)
}

async function requireCandidate(
  sql: SQLClient,
  input: ReplacementPlanRef,
  lock = false
): Promise<PgOntologySourceRow> {
  const candidate = await sourceRow(
    sql,
    input.projectId,
    input.source.projectionId,
    input.materializationId,
    lock
  )
  if (
    !candidate ||
    candidate.status !== "ready" ||
    candidate.projection_run_id !== input.execution.projectionRunId ||
    candidate.execution_token !== input.execution.executionToken
  ) {
    throw new MaterializationConflictError(
      "source-materialization",
      `Candidate source materialization '${input.materializationId}' is missing, not ready, or owned by another execution.`
    )
  }
  await assertProjectionExecution(sql, {
    projectId: input.projectId,
    sourceId: input.source.projectionId,
    projectionRunId: input.execution.projectionRunId,
    executionToken: input.execution.executionToken,
  })
  return candidate
}

async function requirePlan(
  sql: SQLClient,
  input: ReplacementPlanRef
): Promise<{ readonly plan: PlanRow; readonly candidate: PgOntologySourceRow }> {
  const candidate = await requireCandidate(sql, input)
  const plan = await planRow(sql, candidate.version_id)
  if (!plan) {
    throw new MaterializationConflictError(
      "source-materialization",
      `Candidate source materialization '${input.materializationId}' has no open plan.`
    )
  }
  return { plan, candidate }
}

async function deletePlan(sql: SQLClient, versionId: string): Promise<void> {
  await sql`DELETE FROM ${sql(PG_PLAN_WORK_TABLE)} WHERE work_id = ${versionId}`
  await sql`DELETE FROM ${sql(IDENTITIES)} WHERE version_id = ${versionId}`
  await sql`DELETE FROM ontology_replacement_plans WHERE version_id = ${versionId}`
}

async function planRow(
  sql: SQLClient,
  versionId: string,
  options: { readonly lock?: boolean } = {}
): Promise<PlanRow | null> {
  const [row] = await sql<PlanRow[]>`
    SELECT version_id, commit_id, committed_at, replaced_materialization_id,
      replaced_last_commit_id
    FROM ontology_replacement_plans
    WHERE version_id = ${versionId}
    ${options.lock ? sql`FOR UPDATE` : sql``}
  `
  return row ?? null
}

/** The commit a plan was opened with, as its staged work and its session must carry it. */
function planCommit(plan: PlanRow) {
  return { commitId: plan.commit_id, committedAt: toIsoString(plan.committed_at) }
}

async function sourceRow(
  sql: SQLClient,
  projectId: string,
  sourceId: string,
  materializationId: string,
  lock = false
): Promise<PgOntologySourceRow | null> {
  const [row] = await sql<PgOntologySourceRow[]>`
    SELECT * FROM ontology_sources
    WHERE project_id = ${projectId} AND source_id = ${sourceId}
      AND materialization_id = ${materializationId}
    ${lock ? sql`FOR UPDATE` : sql``}
  `
  return row ?? null
}

/**
 * A planned object's existence and whether the plan flips it, which its identity row holds. Its
 * classification is already there, as `classified`.
 */
function identityExistence(identity: {
  readonly kind: "object" | "link"
  readonly key: string
  readonly records: readonly MaterializationWorkRecord[]
}): { readonly plannedExists: boolean | null; readonly flips: boolean } {
  let plannedExists: boolean | null = null
  let flips = false
  for (const record of identity.records) {
    if (record.kind !== "object-existence" && record.kind !== "incident-object") continue
    if (identity.kind !== "object" || objectRefKey(record.ref) !== identity.key) {
      throw new MaterializationValidationError(
        "A replacement identity can only plan its own existence."
      )
    }
    if (record.kind === "object-existence") plannedExists = record.exists
    else flips = true
  }
  return { plannedExists, flips }
}

function isAppliedWork(record: MaterializationWorkRecord): boolean {
  return (
    record.kind !== "classification" &&
    record.kind !== "object-existence" &&
    record.kind !== "incident-object"
  )
}

/** The first of `identities` that `stage` could not plan: one not streamed, or already planned. */
async function firstUnstreamed(
  sql: SQLClient,
  versionId: string,
  identities: readonly { readonly kind: string; readonly key: string; readonly entityKey: string }[]
): Promise<string | undefined> {
  const planned = await sql<{ readonly entity_kind: string; readonly identity_key: string }[]>`
    SELECT entity_kind, identity_key FROM ${sql(IDENTITIES)}
    WHERE version_id = ${versionId} AND planned_revision IS NOT NULL
      AND identity_key = ANY(${identities.map((identity) => identity.key)}::text[])
  `
  const streamed = new Set(planned.map((row) => `${row.entity_kind}:${row.identity_key}`))
  return identities.find((identity) => !streamed.has(`${identity.kind}:${identity.key}`))?.entityKey
}

/**
 * Streams the identities' applied work into the plan with COPY: PostgreSQL parses each payload
 * once, as the column it lands in, instead of one JSON document that holds every row. A payload
 * keeps only what the commit reads (a plan's item, an event's draft, a cardinality occupant's ref);
 * its keys and sort keys are columns.
 */
async function copyAppliedWork(
  sql: SQLClient,
  versionId: string,
  identities: readonly {
    readonly kind: "object" | "link"
    readonly key: string
    readonly records: readonly MaterializationWorkRecord[]
  }[]
): Promise<void> {
  const lines: string[] = []
  for (const identity of identities) {
    for (const record of identity.records) {
      if (!isAppliedWork(record)) continue
      // A plan's record keys are unique by themselves: the work table keys on them alone.
      if (workUniquenessKey(record) !== record.recordKey) {
        throw new MaterializationValidationError(
          `Replacement work '${record.recordKey}' has a different uniqueness key.`
        )
      }
      const columns = materializationWorkColumns(record)
      lines.push(
        [
          versionId,
          identity.kind,
          copyText(identity.key),
          copyText(record.recordKey),
          record.kind,
          columns.lane,
          columns.majorOrder,
          columns.minorOrder,
          copyText(columns.sortOne),
          copyText(columns.sortTwo),
          record.kind === "cardinality" ? String(record.occupied) : "\\N",
          copyText(JSON.stringify(appliedPayload(record))),
        ].join("\t")
      )
    }
  }
  if (lines.length === 0) return
  const writable = await sql`
    COPY ${sql(PG_PLAN_WORK_TABLE)} (
      work_id, entity_kind, identity_key, record_key, kind, lane, major_order, minor_order,
      sort_one, sort_two, cardinality_occupied, payload
    ) FROM STDIN
  `.writable()
  try {
    await pipeline(Readable.from(copyChunks(lines)), writable)
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicateMaterializationWork()
    throw error
  }
}

function appliedPayload(record: MaterializationWorkRecord): unknown {
  switch (record.kind) {
    case "plan":
      return { item: record.item }
    case "event":
      return { draft: record.draft }
    case "cardinality":
      return { ref: record.ref }
    default:
      throw new MaterializationValidationError(`'${record.kind}' work is not applied.`)
  }
}

/** About a megabyte of COPY rows per write. */
function* copyChunks(lines: readonly string[]): Generator<string> {
  let chunk = ""
  for (const line of lines) {
    chunk += `${line}\n`
    if (chunk.length >= 1 << 20) {
      yield chunk
      chunk = ""
    }
  }
  if (chunk) yield chunk
}

const COPY_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
}

/** A text field of COPY's text format. */
function copyText(value: string): string {
  return /[\\\t\n\r]/.test(value)
    ? value.replace(/[\\\t\n\r]/g, (char) => COPY_ESCAPES[char]!)
    : value
}

/** Booleans as `text[]`: postgres.js cannot send a list of them as `boolean[]`. */
function booleanTexts(values: readonly (boolean | null)[]): (string | null)[] {
  return values.map((value) => (value === null ? null : String(value)))
}
