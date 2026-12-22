import type { Database } from "bun:sqlite"
import {
  type FoundIncidentLink,
  type IncidentLinkEnd,
  incidentLinkEnds,
  incidentLinkPage,
} from "@sixb/core/internal/ontology-storage-provider"
import type { IncidentLinkKind, IncidentLinkPage, ListIncidentLinksInput } from "@sixb/core/storage"

type Side = IncidentLinkEnd["side"]

/** Rows that name a link each: a table, the columns of its primary ids, and which rows count. */
interface LinkRows {
  readonly table: string
  readonly ids: Readonly<Record<Side, string>>
  /** Over `held`, a row of the table; `:project` is the project. */
  readonly where: string
}

const PRIMARY_IDS = { source: "source_primary_id", target: "target_primary_id" }

const LINK_ROWS: Readonly<Record<IncidentLinkKind, readonly LinkRows[]>> = {
  effective: [
    {
      table: "links",
      ids: { source: "source_id", target: "target_id" },
      where: "held.project_id = :project",
    },
  ],
  asserted: [
    // The indexes of the edits start with their kind: each one is a range of its own.
    ...["edge", "slot"].map((identityKind) => ({
      table: "ontology_link_overrides",
      ids: PRIMARY_IDS,
      where: `held.project_id = :project AND held.identity_kind = '${identityKind}'`,
    })),
    {
      table: "ontology_source_rows",
      ids: PRIMARY_IDS,
      where: `held.entity_kind = 'link' AND EXISTS (
        SELECT 1 FROM ontology_source_roots AS roots
        WHERE roots.id = held.root_id AND roots.project_id = :project
      )`,
    },
  ],
}

const QUERIES: Readonly<Record<IncidentLinkKind, LinkQueries>> = {
  effective: linkQueries(LINK_ROWS.effective),
  asserted: linkQueries(LINK_ROWS.asserted),
}

interface LinkQueries {
  /** The places of the ends that have a link, in order. */
  readonly linked: string
  /** The first links of one end, after a given one. */
  readonly page: Readonly<Record<Side, string>>
}

/**
 * A page of the links around some objects: each end is a range of one index a table. Most objects
 * that appear have none, so one statement says first which ends have any.
 */
export function listSqliteIncidentLinks(
  db: Database,
  projectId: string,
  input: ListIncidentLinksInput
): IncidentLinkPage {
  const ends = incidentLinkEnds(input)
  const most = input.limit + 1
  const found: FoundIncidentLink[] = []

  for (const index of linkedEnds(db, projectId, input.kind, ends)) {
    if (found.length === most) break

    const { ref, side, after } = ends[index]!
    const links = db.query(QUERIES[input.kind].page[side]).all({
      ":project": projectId,
      ":type": ref.objectTypeId,
      ":id": ref.primaryId,
      ":link": after.linkId,
      ":farType": after.farTypeId,
      ":farId": after.farId,
      ":most": most - found.length,
    }) as Omit<FoundIncidentLink, "end">[]
    for (const link of links) found.push({ end: index, ...link })
  }
  return incidentLinkPage(input, ends, found)
}

function linkedEnds(
  db: Database,
  projectId: string,
  kind: IncidentLinkKind,
  ends: readonly IncidentLinkEnd[]
): readonly number[] {
  const requested = ends.map(({ ref, side }) => [side, ref.objectTypeId, ref.primaryId])
  const rows = db
    .query(QUERIES[kind].linked)
    .all({ ":project": projectId, ":ends": JSON.stringify(requested) }) as {
    readonly place: number
  }[]
  return rows.map(({ place }) => place)
}

function linkQueries(rows: readonly LinkRows[]): LinkQueries {
  const sides = ["source", "target"] as const
  const anyOf = (side: Side) =>
    rows.map(
      ({ table, ids, where }) => `EXISTS (
        SELECT 1 FROM ${table} AS held
        WHERE ${where} AND held.${side}_type_id = ends.value ->> 1
          AND held.${ids[side]} = ends.value ->> 2
      )`
    )

  return {
    linked: `
      SELECT ends.key AS place FROM json_each(:ends) AS ends
      WHERE ${sides
        .map((side) => `(ends.value ->> 0 = '${side}' AND (${anyOf(side).join(" OR ")}))`)
        .join(" OR ")}
      ORDER BY ends.key`,
    page: { source: linksOfEnd(rows, "source"), target: linksOfEnd(rows, "target") },
  }
}

function linksOfEnd(rows: readonly LinkRows[], side: Side): string {
  const far = side === "source" ? "target" : "source"
  // A link from an object to itself belongs to the end it is the source of.
  const elsewhere = (farId: string) =>
    side === "source" ? "" : `AND (held.${far}_type_id, held.${farId}) <> (:type, :id)`

  const ranges = rows.map(({ table, ids, where }) => {
    const columns = `held.link_id, held.${far}_type_id, held.${ids[far]}`
    return `SELECT * FROM (
      SELECT held.link_id AS linkId, held.${far}_type_id AS farTypeId, held.${ids[far]} AS farId
      FROM ${table} AS held
      WHERE ${where} AND held.${side}_type_id = :type AND held.${ids[side]} = :id
        AND (${columns}) > (:link, :farType, :farId)
        ${elsewhere(ids[far])}
      ORDER BY ${columns}
      LIMIT :most
    )`
  })
  return `${ranges.join(" UNION ")} ORDER BY linkId, farTypeId, farId LIMIT :most`
}
