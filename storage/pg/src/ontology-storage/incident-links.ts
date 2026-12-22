import {
  type FoundIncidentLink,
  incidentLinkEnds,
  incidentLinkPage,
} from "@sixb/core/internal/ontology-storage-provider"
import type { IncidentLinkPage, ListIncidentLinksInput } from "@sixb/core/storage"
import type { SQLClient } from "../pg-client"
import { PUBLISHED } from "./source-roots"

type Side = "source" | "target"

/** Rows that name a link each: a table, the columns of its primary ids, and which rows count. */
interface LinkRows {
  readonly table: string
  readonly ids: Readonly<Record<Side, string>>
  /** Over `held`, a row of the table. */
  readonly where: ReturnType<SQLClient["unsafe"]>
}

interface IncidentLinkRow {
  /** Counted from 1. */
  readonly position: number | string
  readonly link_id: string
  readonly far_type_id: string
  readonly far_id: string
}

/**
 * A page of the links around some objects. Each end of an object is a range of one index a table,
 * already in the order of the page: the ends come sorted, the nested loop keeps their order, and
 * the limit stops it, so what follows the page is never read. A lateral reference leaves the
 * planner no other join, whatever the statistics say.
 */
export async function listPgIncidentLinks(
  sql: SQLClient,
  projectId: string,
  input: ListIncidentLinksInput
): Promise<IncidentLinkPage> {
  const ends = incidentLinkEnds(input)
  if (ends.length === 0) return { links: [], next: null }

  const most = input.limit + 1
  const held = linkRows(sql, projectId, input.kind)
  const [first, ...others] = (["source", "target"] as const).flatMap((side) =>
    held.map((rows) => linksOfSide(sql, rows, side, most))
  )

  const rows = await sql<IncidentLinkRow[]>`
    SELECT page.* FROM (
      SELECT ends.position, around.* FROM (
        SELECT * FROM unnest(
          ${ends.map(({ side }) => side)}::text[],
          ${ends.map(({ ref }) => ref.objectTypeId)}::text[],
          ${ends.map(({ ref }) => ref.primaryId)}::text[],
          ${ends.map(({ after }) => after.linkId)}::text[],
          ${ends.map(({ after }) => after.farTypeId)}::text[],
          ${ends.map(({ after }) => after.farId)}::text[]
        ) WITH ORDINALITY
          AS ends(side, type_id, primary_id, after_link, after_type, after_id, position)
        ORDER BY position
      ) AS ends
      CROSS JOIN LATERAL (
        ${others.reduce((union, next) => sql`${union} UNION ${next}`, first!)}
        ORDER BY link_id, far_type_id, far_id
        LIMIT ${most}
      ) AS around
      ORDER BY ends.position
      LIMIT ${most}
    ) AS page
    ORDER BY page.position, page.link_id, page.far_type_id, page.far_id
  `
  return incidentLinkPage(input, ends, rows.map(foundLink))
}

function linkRows(
  sql: SQLClient,
  projectId: string,
  kind: ListIncidentLinksInput["kind"]
): readonly LinkRows[] {
  if (kind === "effective") {
    const ids = { source: "source_id", target: "target_id" }
    return [{ table: "links", ids, where: sql`held.project_id = ${projectId}` }]
  }

  const ids = { source: "source_primary_id", target: "target_primary_id" }
  // The indexes of the edits start with their kind: each one is a range of its own.
  const edits = ["edge", "slot"].map((identityKind) => ({
    table: "ontology_link_overrides",
    ids,
    where: sql`held.project_id = ${projectId} AND held.identity_kind = ${identityKind}`,
  }))
  // OFFSET 0 keeps this a check of each row, instead of a join that could start from the roots.
  const where = sql`held.entity_kind = 'link' AND EXISTS (
    SELECT FROM ontology_source_roots AS roots
    JOIN ontology_sources AS versions ON versions.version_id = roots.version_id
      AND versions.status IN ${sql.unsafe(PUBLISHED)}
    WHERE roots.id = held.root_id AND roots.project_id = ${projectId}
      AND roots.retired_at IS NULL AND NOT roots.deleted
    OFFSET 0
  )`
  return [...edits, { table: "ontology_source_rows", ids, where }]
}

/** The first links of an end these rows name: a range of their index, read in its order. */
function linksOfSide(sql: SQLClient, { table, ids, where }: LinkRows, side: Side, most: number) {
  const far = side === "source" ? "target" : "source"
  const columns = sql.unsafe(`held.link_id, held.${far}_type_id, held.${ids[far]}`)

  // A link from an object to itself belongs to the end it is the source of.
  const elsewhere =
    side === "source"
      ? ""
      : `AND (held.${far}_type_id, held.${ids[far]}) <> (ends.type_id, ends.primary_id)`

  return sql`(
    SELECT held.link_id, ${sql.unsafe(`held.${far}_type_id AS far_type_id, held.${ids[far]} AS far_id`)}
    FROM ${sql.unsafe(table)} AS held
    WHERE ends.side = ${side} AND ${where}
      AND ${sql.unsafe(`held.${side}_type_id = ends.type_id AND held.${ids[side]} = ends.primary_id`)}
      AND (${columns}) > (ends.after_link, ends.after_type, ends.after_id)
      ${sql.unsafe(elsewhere)}
    ORDER BY ${columns}
    LIMIT ${most}
  )`
}

function foundLink(row: IncidentLinkRow): FoundIncidentLink {
  return {
    end: Number(row.position) - 1,
    linkId: row.link_id,
    farTypeId: row.far_type_id,
    farId: row.far_id,
  }
}
