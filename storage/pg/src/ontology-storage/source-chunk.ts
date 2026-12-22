import type {
  OntologyLinkRef,
  OntologyObjectRef,
  ProjectionSourceRef,
} from "@sixb/core/internal/materialization"
import { projectionEntityKey } from "@sixb/core/internal/materialization"
import {
  assertSourceApplying,
  assertSourceChunk,
  sourceAssertionPayload,
  sourceEntityColumns,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  ListCreatedObjectsInput,
  ListLinksPendingInput,
  ListSourceScopeLinksInput,
  LiveSourceRoot,
  ReadSourceRootsInput,
  SourceApplication,
  SourceRootWrite,
  SourceScopeLink,
  StoredSourceRoot,
  WriteSourceChunkInput,
} from "@sixb/core/storage"
import type { SQLClient } from "../pg-client"
import { pipelined } from "../transactions"
import {
  jsonParameter,
  jsonTupleExpression,
  linkRefFromColumns,
  objectRefFromColumns,
} from "./shared"
import { PUBLISHED } from "./source-roots"

interface SourceOwner {
  readonly projectId: string
  readonly source: ProjectionSourceRef
}

/**
 * The live roots of a source among `keys`, whichever version holds them. Each key is looked up on
 * its own (`OFFSET 0`): joined, a plan made on statistics older than the source walks all of it.
 */
function liveRootsAmong(sql: SQLClient, owner: SourceOwner, keys: readonly string[]) {
  return sql`
    SELECT live.id, live.root_key, live.assertions_hash
    FROM unnest(${[...keys]}::text[]) AS requested(root_key)
    CROSS JOIN LATERAL (
      SELECT roots.id, roots.root_key, roots.assertions_hash
      FROM ontology_source_roots AS roots
      JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
      WHERE roots.project_id = ${owner.projectId}
        AND roots.root_key = requested.root_key COLLATE "C"
        AND roots.retired_at IS NULL AND NOT roots.deleted
        AND versions.source_id = ${owner.source.projectionId}
        AND versions.status IN ${sql.unsafe(PUBLISHED)}
      OFFSET 0
    ) AS live
  `
}

function activeVersion(sql: SQLClient, { projectId, source }: SourceOwner) {
  return sql`(
    SELECT version_id FROM ontology_sources
    WHERE project_id = ${projectId} AND source_id = ${source.projectionId} AND status = 'active'
  )`
}

/** A source's live roots a page at a time, walking each version's keys once. */
export async function* liveRootPages(
  readPage: (after: LiveRootCursor | null) => Promise<readonly LiveRootRow[]>,
  pageRows: number
): AsyncIterable<readonly LiveSourceRoot[]> {
  let after: LiveRootCursor | null = null
  while (true) {
    const page = await readPage(after)
    if (page.length > 0) {
      yield page.map((row) => ({ rootKey: row.root_key, assertionsHash: row.assertions_hash }))
    }
    if (page.length < pageRows) return

    const last: LiveRootRow = page[page.length - 1]!
    after = { versionId: last.version_id, rootKey: last.root_key }
  }
}

export interface LiveRootCursor {
  readonly versionId: string
  readonly rootKey: string
}

export interface LiveRootRow {
  readonly version_id: string
  readonly root_key: string
  readonly assertions_hash: string | null
}

export function liveRootPage(
  sql: SQLClient,
  input: SourceOwner & { readonly pageRows: number },
  after: LiveRootCursor | null
) {
  const versionId = after?.versionId ?? "0"
  return sql<LiveRootRow[]>`
    SELECT roots.version_id, roots.root_key, roots.assertions_hash
    FROM ontology_sources AS versions
    CROSS JOIN LATERAL (
      SELECT roots.version_id, roots.root_key, roots.assertions_hash
      FROM ontology_source_roots AS roots
      WHERE roots.version_id = versions.version_id
        AND (roots.version_id, roots.root_key)
          > (${versionId}::bigint, ${after?.rootKey ?? ""} COLLATE "C")
        AND roots.retired_at IS NULL AND NOT roots.deleted
      ORDER BY roots.root_key
      LIMIT ${input.pageRows}
    ) AS roots
    WHERE versions.project_id = ${input.projectId}
      AND versions.source_id = ${input.source.projectionId}
      AND versions.status IN ${sql.unsafe(PUBLISHED)}
      AND versions.version_id >= ${versionId}::bigint
    ORDER BY roots.version_id, roots.root_key
    LIMIT ${input.pageRows}
  `
}

export async function readStoredRoots(
  sql: SQLClient,
  input: ReadSourceRootsInput
): Promise<readonly StoredSourceRoot[]> {
  if (input.roots.length === 0) return []

  const keys = [...new Set(input.roots.map(projectionEntityKey))]
  const rows = await sql<
    {
      readonly root_key: string
      readonly assertions_hash: string | null
      readonly source_type_id: string | null
      readonly source_primary_id: string | null
      readonly link_id: string | null
      readonly target_type_id: string | null
      readonly target_primary_id: string | null
    }[]
  >`
    SELECT live.root_key, live.assertions_hash, links.*
    FROM (${liveRootsAmong(sql, input, keys)}) AS live
    LEFT JOIN LATERAL (
      SELECT rows.source_type_id, rows.source_primary_id, rows.link_id, rows.target_type_id,
        rows.target_primary_id
      FROM ontology_source_rows AS rows
      WHERE rows.root_id = live.id AND rows.entity_kind = 'link'
      OFFSET 0
    ) AS links ON TRUE
  `

  const roots = new Map<string, StoredSourceRoot & { readonly links: OntologyLinkRef[] }>()
  for (const row of rows) {
    const root = roots.get(row.root_key) ?? {
      rootKey: row.root_key,
      assertionsHash: row.assertions_hash,
      links: [],
    }
    roots.set(row.root_key, root)
    if (row.link_id !== null) root.links.push(sourceLinkRef(row))
  }
  return [...roots.values()]
}

export async function listScopeLinks(
  sql: SQLClient,
  input: ListSourceScopeLinksInput
): Promise<readonly SourceScopeLink[]> {
  if (input.scopes.length === 0) return []

  const scopes = input.scopes.map(({ source, linkId }) => ({
    source_type_id: source.objectTypeId,
    source_primary_id: source.primaryId,
    link_id: linkId,
  }))
  const rows = await sql<(SourceLinkRow & { readonly source_id: string })[]>`
    SELECT held.* FROM jsonb_to_recordset(${jsonParameter(sql, scopes)})
      AS requested(source_type_id TEXT, source_primary_id TEXT, link_id TEXT)
    CROSS JOIN LATERAL (
      SELECT versions.source_id, rows.source_type_id, rows.source_primary_id, rows.link_id,
        rows.target_type_id, rows.target_primary_id
      FROM ontology_source_rows AS rows
      JOIN ontology_source_roots AS roots ON roots.id = rows.root_id
        AND roots.project_id = ${input.projectId} AND roots.retired_at IS NULL AND NOT roots.deleted
      JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
        AND versions.status IN ${sql.unsafe(PUBLISHED)}
      WHERE rows.entity_kind = 'link'
        AND rows.source_type_id = requested.source_type_id
        AND rows.source_primary_id = requested.source_primary_id
        AND rows.link_id = requested.link_id
      OFFSET 0
    ) AS held
  `
  return rows.map((row) => ({ source: { projectionId: row.source_id }, ref: sourceLinkRef(row) }))
}

export function createdObjectRows(sql: SQLClient, input: ListCreatedObjectsInput) {
  const rootKey = jsonTupleExpression([
    `'"object"'`,
    "to_jsonb(overrides.object_type_id)::text",
    "to_jsonb(overrides.primary_id)::text",
  ])
  return sql<{ readonly primary_id: string }[]>`
    SELECT overrides.primary_id FROM ontology_object_overrides AS overrides
    WHERE overrides.project_id = ${input.projectId}
      AND overrides.object_type_id = ${input.objectTypeId}
      AND overrides.value->>'kind' = 'create'
      AND overrides.updated_at < ${input.editedBefore}
      ${input.after === undefined ? sql`` : sql`AND overrides.primary_id > ${input.after}`}
      AND NOT EXISTS (
        SELECT 1 FROM ontology_source_roots AS live
        JOIN ontology_sources AS versions ON versions.version_id = live.version_id
        WHERE live.project_id = overrides.project_id
          AND live.root_key = ${sql.unsafe(rootKey)}
          AND live.retired_at IS NULL AND NOT live.deleted
          AND versions.status IN ${sql.unsafe(PUBLISHED)}
      )
    ORDER BY overrides.primary_id
    LIMIT ${input.limit}
  `
}

/**
 * Writes a chunk in one round trip. A root the source holds is changed where it is, whichever
 * version holds it; a new one joins the active version. A removed root leaves nothing behind.
 */
export async function writeSourceChunk(
  sql: SQLClient,
  input: WriteSourceChunkInput
): Promise<void> {
  assertSourceChunk(input)

  await pipelined({
    source: input.step.kind === "continues" ? requireApplying(sql, input) : moveSource(sql, input),
    ...(input.deletes.length > 0
      ? deleteRoots(sql, input, input.deletes.map(projectionEntityKey))
      : {}),
    ...(input.writes.length > 0 ? writeRoots(sql, input) : {}),
    ...writeLinksPending(sql, input),
  })
}

async function requireApplying(sql: SQLClient, input: WriteSourceChunkInput): Promise<void> {
  const [source] = await sql<{ readonly applying: SourceApplication | null }[]>`
    SELECT applying FROM ontology_sources
    WHERE project_id = ${input.projectId} AND source_id = ${input.source.projectionId}
      AND status = 'active'
  `
  assertSourceApplying(source, input)
}

/**
 * The source's record, created by its first run. Until a run closes it, a source that was whole
 * keeps saying what it was.
 */
async function moveSource(sql: SQLClient, input: WriteSourceChunkInput): Promise<void> {
  const { step, datasetVersion, committedAt } = input
  const applying = step.kind === "opens" ? step.applying : null
  const identity =
    applying && !applying.first
      ? sql``
      : sql`
        projection_run_id = EXCLUDED.projection_run_id,
        projection_kind = EXCLUDED.projection_kind,
        dataset_id = EXCLUDED.dataset_id,
        dataset_version_id = EXCLUDED.dataset_version_id,
        dataset_version_created_at = EXCLUDED.dataset_version_created_at,
        projection_revision = EXCLUDED.projection_revision,
        ownership_hash = EXCLUDED.ownership_hash,
        ontology_revision = EXCLUDED.ontology_revision,
        assertion_revision = EXCLUDED.assertion_revision,`

  await sql`
    INSERT INTO ontology_sources (
      project_id, source_id, materialization_id, projection_run_id, projection_kind, protocol,
      status, dataset_id, dataset_version_id, dataset_version_created_at, projection_revision,
      ownership_hash, ontology_revision, assertion_revision, applying, root_count,
      assertion_count, created_at, ready_at, activated_at, last_commit_id, updated_at
    ) VALUES (
      ${input.projectId}, ${input.source.projectionId}, ${input.commitId},
      ${input.projectionRunId}, ${input.projectionKind}, 'replacement', 'active',
      ${datasetVersion.datasetId}, ${datasetVersion.versionId}, ${datasetVersion.createdAt},
      ${input.projectionRevision}, ${input.ownershipHash}, ${input.ontologyRevision},
      ${input.assertionRevision}, ${applying ? jsonParameter(sql, applying) : null}, 0, 0,
      ${committedAt}, ${committedAt}, ${committedAt}, ${input.commitId}, ${committedAt}
    )
    ON CONFLICT (project_id, source_id) WHERE status = 'active' DO UPDATE SET
      ${identity}
      applying = EXCLUDED.applying,
      last_commit_id = EXCLUDED.last_commit_id,
      updated_at = GREATEST(ontology_sources.updated_at, EXCLUDED.updated_at)
  `
}

/** In two statements: a root's rows reference it, and the reference forbids its delete. */
function deleteRoots(sql: SQLClient, owner: SourceOwner, keys: readonly string[]) {
  return {
    deletedRows: sql`
      DELETE FROM ontology_source_rows AS rows
      USING (${liveRootsAmong(sql, owner, keys)}) AS live
      WHERE rows.root_id = live.id
    `,
    deletedRoots: sql`
      DELETE FROM ontology_source_roots AS roots
      USING (${liveRootsAmong(sql, owner, keys)}) AS live
      WHERE roots.id = live.id
    `,
  }
}

const SAME_ENTITY = `rows.entity_kind = staged.entity_kind
  AND rows.object_type_id IS NOT DISTINCT FROM staged.object_type_id
  AND rows.primary_id IS NOT DISTINCT FROM staged.primary_id
  AND rows.source_type_id IS NOT DISTINCT FROM staged.source_type_id
  AND rows.source_primary_id IS NOT DISTINCT FROM staged.source_primary_id
  AND rows.link_id IS NOT DISTINCT FROM staged.link_id
  AND rows.target_type_id IS NOT DISTINCT FROM staged.target_type_id
  AND rows.target_primary_id IS NOT DISTINCT FROM staged.target_primary_id`

const ROW_COLUMNS = `entity_kind, object_type_id, primary_id, source_type_id, source_primary_id,
  link_id, target_type_id, target_primary_id, payload`

const STAGED_COLUMNS = ROW_COLUMNS.split(",")
  .map((column) => `staged.${column.trim()}`)
  .join(", ")

function writeRoots(sql: SQLClient, input: WriteSourceChunkInput) {
  const keys = input.writes.map(({ root }) => projectionEntityKey(root))
  const hashes = input.writes.map(({ assertionsHash }) => assertionsHash)
  const rows = jsonParameter(sql, input.writes.flatMap(sourceRows))
  const staged = sql`
    SELECT roots.id AS root_id, staged.*
    FROM jsonb_to_recordset(${rows}) AS staged(
      root_key TEXT, entity_kind TEXT, object_type_id TEXT, primary_id TEXT,
      source_type_id TEXT, source_primary_id TEXT, link_id TEXT,
      target_type_id TEXT, target_primary_id TEXT, payload JSONB
    )
  `

  return {
    // The roots the source holds: each keeps the rows that still say the same.
    held: sql`
      WITH roots AS (
        UPDATE ontology_source_roots AS roots SET assertions_hash = written.assertions_hash
        FROM unnest(${keys}::text[], ${hashes}::text[]) AS written(root_key, assertions_hash)
        JOIN (${liveRootsAmong(sql, input, keys)}) AS live ON live.root_key = written.root_key
        WHERE roots.id = live.id
        RETURNING roots.id, roots.root_key
      ),
      staged AS (${staged} JOIN roots ON roots.root_key = staged.root_key),
      gone AS (
        DELETE FROM ontology_source_rows AS rows USING roots
        WHERE rows.root_id = roots.id AND NOT EXISTS (
          SELECT 1 FROM staged WHERE staged.root_id = roots.id AND ${sql.unsafe(SAME_ENTITY)}
        )
      ),
      changed AS (
        UPDATE ontology_source_rows AS rows SET payload = staged.payload FROM staged
        WHERE rows.root_id = staged.root_id AND ${sql.unsafe(SAME_ENTITY)}
          AND rows.payload IS DISTINCT FROM staged.payload
      )
      INSERT INTO ontology_source_rows (root_id, ${sql.unsafe(ROW_COLUMNS)})
      SELECT staged.root_id, ${sql.unsafe(STAGED_COLUMNS)} FROM staged
      WHERE NOT EXISTS (
        SELECT 1 FROM ontology_source_rows AS rows
        WHERE rows.root_id = staged.root_id AND ${sql.unsafe(SAME_ENTITY)}
      )
    `,
    // The others. Earlier releases retired a root in place: the key may still be taken by one that
    // is no longer live, whose rows went with the value it held.
    added: sql`
      WITH roots AS (
        INSERT INTO ontology_source_roots (version_id, project_id, root_key, assertions_hash)
        SELECT ${activeVersion(sql, input)}, ${input.projectId}, written.root_key,
          written.assertions_hash
        FROM unnest(${keys}::text[], ${hashes}::text[]) AS written(root_key, assertions_hash)
        WHERE NOT EXISTS (
          SELECT 1 FROM (${liveRootsAmong(sql, input, keys)}) AS live
          WHERE live.root_key = written.root_key
        )
        ON CONFLICT (version_id, root_key) DO UPDATE SET
          assertions_hash = EXCLUDED.assertions_hash, deleted = FALSE, retired_at = NULL
        RETURNING id, root_key
      ),
      staged AS (${staged} JOIN roots ON roots.root_key = staged.root_key),
      gone AS (
        DELETE FROM ontology_source_rows AS rows USING roots WHERE rows.root_id = roots.id
      )
      INSERT INTO ontology_source_rows (root_id, ${sql.unsafe(ROW_COLUMNS)})
      SELECT staged.root_id, ${sql.unsafe(STAGED_COLUMNS)} FROM staged
    `,
  }
}

function sourceRows({ root, assertions }: SourceRootWrite) {
  const rootKey = projectionEntityKey(root)
  return assertions.map((assertion) => {
    const columns = sourceEntityColumns(assertion)
    return {
      root_key: rootKey,
      entity_kind: assertion.kind,
      object_type_id: columns.objectTypeId,
      primary_id: columns.primaryId,
      source_type_id: columns.sourceTypeId,
      source_primary_id: columns.sourcePrimaryId,
      link_id: columns.linkId,
      target_type_id: columns.targetTypeId,
      target_primary_id: columns.targetPrimaryId,
      payload: sourceAssertionPayload(assertion),
    }
  })
}

/** A closing commit leaves none: the run has reviewed them all, whichever run left them. */
function writeLinksPending(sql: SQLClient, input: WriteSourceChunkInput) {
  const { projectId, source, step, linksPending } = input
  const ofSource = sql`project_id = ${projectId} AND source_id = ${source.projectionId}`
  if (step.kind === "closes") {
    return { linksReviewed: sql`DELETE FROM ontology_links_pending WHERE ${ofSource}` }
  }

  const { added = [], settled = [] } = linksPending ?? {}
  return {
    ...(added.length > 0
      ? {
          linksAdded: sql`
            INSERT INTO ontology_links_pending (project_id, source_id, object_type_id, primary_id)
            SELECT ${projectId}, ${source.projectionId}, object_type_id, primary_id
            FROM ${namedObjects(sql, added)}
            ON CONFLICT DO NOTHING
          `,
        }
      : {}),
    ...(settled.length > 0
      ? {
          linksSettled: sql`
            DELETE FROM ontology_links_pending AS pending USING ${namedObjects(sql, settled)}
            WHERE ${ofSource} AND pending.object_type_id = named.object_type_id
              AND pending.primary_id = named.primary_id
          `,
        }
      : {}),
  }
}

function namedObjects(sql: SQLClient, objects: readonly OntologyObjectRef[]) {
  return sql`unnest(
    ${objects.map(({ objectTypeId }) => objectTypeId)}::text[],
    ${objects.map(({ primaryId }) => primaryId)}::text[]
  ) AS named(object_type_id, primary_id)`
}

export async function listLinksPending(
  sql: SQLClient,
  input: ListLinksPendingInput
): Promise<readonly OntologyObjectRef[]> {
  const { objectTypeId = "", primaryId = "" } = input.after ?? {}
  const rows = await sql<{ readonly object_type_id: string; readonly primary_id: string }[]>`
    SELECT object_type_id, primary_id FROM ontology_links_pending
    WHERE project_id = ${input.projectId} AND source_id = ${input.source.projectionId}
      AND (object_type_id, primary_id) > (${objectTypeId}, ${primaryId})
    ORDER BY object_type_id, primary_id
    LIMIT ${input.limit}
  `
  return rows.map(objectRefFromColumns)
}

interface SourceLinkRow {
  readonly source_type_id: string | null
  readonly source_primary_id: string | null
  readonly link_id: string | null
  readonly target_type_id: string | null
  readonly target_primary_id: string | null
}

function sourceLinkRef(row: SourceLinkRow): OntologyLinkRef {
  return linkRefFromColumns({
    source_type_id: row.source_type_id!,
    source_id: row.source_primary_id!,
    link_id: row.link_id!,
    target_type_id: row.target_type_id!,
    target_id: row.target_primary_id!,
  })
}
