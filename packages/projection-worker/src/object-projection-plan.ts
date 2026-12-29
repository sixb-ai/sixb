import {
  type DatasetColumnDefinition,
  type DatasetDefinition,
  type DatasetRow,
  getDatasetRowValidationError,
  type ObjectProjectionDefinition,
  type OntologyDefinitionCatalog,
  type ProjectionUserKey,
  type Schema,
} from "@sixb/core"
import { createSixbError } from "@sixb/core/internal/errors"
import { parseDatasetTimestamp } from "@sixb/core/internal/projections"
import { projectGroupIds } from "./group-ids"
import { type MemberDirectory, resolveMember } from "./member-directory"
import { resolveProjectionSchema } from "./projection-schema"
import { normalizeProjectedValue } from "./projection-value-coercion"
import { isPlainObject } from "./utils"

export interface ObjectProjectionPlan {
  readonly projection: ObjectProjectionDefinition
  readonly dataset: DatasetDefinition
  readonly primaryPropertyId: string
  readonly propertyPlans: ReadonlyMap<string, ProjectedPropertyPlan>
}

export interface ProjectedObjectRow {
  readonly properties: Record<string, unknown>
  readonly primaryValue: unknown
  readonly foreignKeyValues: Readonly<Record<string, unknown>>
  readonly sourceUpdatedAt?: string
}

export type ProjectObjectRowResult =
  | {
      readonly ok: true
      readonly row: ProjectedObjectRow
    }
  | {
      readonly ok: false
      readonly errorMessage: string
    }

interface ProjectedPropertyPlan {
  readonly propertyId: string
  readonly columnName: string
  readonly columnType: DatasetColumnDefinition["type"]
  readonly schema: Schema
  /** Set when the column names a member: by what, and the members it resolves against. */
  readonly member?: { readonly key: ProjectionUserKey; readonly directory: MemberDirectory }
  /** Set when the column holds group ids. */
  readonly groups?: true
}

type CollectPropertiesResult =
  | {
      readonly ok: true
      readonly properties: Record<string, unknown>
    }
  | {
      readonly ok: false
      readonly errorMessage: string
    }

export function buildObjectProjectionPlan(input: {
  readonly ontology: OntologyDefinitionCatalog
  readonly projection: ObjectProjectionDefinition
  readonly dataset: DatasetDefinition
  readonly primaryPropertyId: string
  /** Required when the projection maps users: see `loadMemberDirectory`. */
  readonly members?: MemberDirectory
  readonly correlation?: {
    readonly runId: string
    readonly versionId: string
  }
}): ObjectProjectionPlan {
  const { ontology, projection, dataset, primaryPropertyId, members, correlation } = input

  return {
    projection,
    dataset,
    primaryPropertyId,
    propertyPlans: buildProjectedPropertyPlans({
      ontology,
      projection,
      dataset,
      members,
      correlation,
    }),
  }
}

export function projectObjectRow(plan: ObjectProjectionPlan, row: unknown): ProjectObjectRowResult {
  const { projection, dataset, primaryPropertyId, propertyPlans } = plan

  const rowValidationError = getDatasetRowValidationError(row, dataset, {
    columns: [
      ...Object.values(projection.properties),
      ...(projection.conflictResolution?.strategy === "mostRecent"
        ? [projection.conflictResolution.sourceTimestamp]
        : []),
    ],
  })
  if (rowValidationError) {
    return { ok: false, errorMessage: rowValidationError }
  }

  if (!isPlainObject(row)) {
    return {
      ok: false,
      errorMessage: `Dataset '${dataset.id}' rows must be plain objects.`,
    }
  }

  const collected = collectProperties(projection, row, propertyPlans)
  if (!collected.ok) {
    return collected
  }

  const sourceUpdatedAt = projectSourceUpdatedAt(projection, row)
  if (!sourceUpdatedAt.ok) return sourceUpdatedAt

  return {
    ok: true,
    row: {
      properties: collected.properties,
      primaryValue: collected.properties[primaryPropertyId],
      foreignKeyValues: collectForeignKeyValues(projection, row, collected.properties),
      ...(sourceUpdatedAt.value === undefined ? {} : { sourceUpdatedAt: sourceUpdatedAt.value }),
    },
  }
}

function projectSourceUpdatedAt(
  projection: ObjectProjectionDefinition,
  row: DatasetRow
):
  | { readonly ok: true; readonly value?: string }
  | { readonly ok: false; readonly errorMessage: string } {
  const resolution = projection.conflictResolution ?? { strategy: "editsWin" }
  if (resolution.strategy === "editsWin") return { ok: true }
  const raw = row[resolution.sourceTimestamp]
  if (raw === null || raw === undefined || raw === "") {
    return {
      ok: false,
      errorMessage: `[SixbProjectionWorker] Projection '${projection.id}' source timestamp '${resolution.sourceTimestamp}' is required.`,
    }
  }
  const parsed = parseDatasetTimestamp(raw)
  if (!parsed) {
    return {
      ok: false,
      errorMessage: `[SixbProjectionWorker] Projection '${projection.id}' source timestamp '${resolution.sourceTimestamp}' is invalid.`,
    }
  }
  return { ok: true, value: parsed.toISOString() }
}

function buildProjectedPropertyPlans(input: {
  readonly ontology: OntologyDefinitionCatalog
  readonly projection: ObjectProjectionDefinition
  readonly dataset: DatasetDefinition
  readonly members: MemberDirectory | undefined
  readonly correlation?: {
    readonly runId: string
    readonly versionId: string
  }
}): ReadonlyMap<string, ProjectedPropertyPlan> {
  const { ontology, projection, dataset, members, correlation } = input
  const errorDetails = projectionPlanErrorDetails({ projection, dataset, correlation })
  const objectType = ontology.getObjectTypeById(projection.objectTypeId)
  if (!objectType) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbProjectionWorker] Projection '${projection.id}' references unknown object type '${projection.objectTypeId}'.`,
      { details: { ...errorDetails, objectTypeId: projection.objectTypeId } }
    )
  }

  const propertiesById = new Map(objectType.properties.map((property) => [property.id, property]))
  const columnsByName = new Map(dataset.schema.columns.map((column) => [column.name, column]))
  const valueTypesById = ontology.getValueTypesById()
  const propertyPlans = new Map<string, ProjectedPropertyPlan>()

  for (const [propertyId, columnName] of Object.entries(projection.properties)) {
    const property = propertiesById.get(propertyId)
    if (!property) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbProjectionWorker] Projection '${projection.id}' references unknown property '${propertyId}' on object type '${objectType.id}'.`,
        { details: { ...errorDetails, objectTypeId: objectType.id, propertyId } }
      )
    }

    const column = columnsByName.get(columnName)
    if (!column) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbProjectionWorker] Projection '${projection.id}' references unknown dataset column '${columnName}' on dataset '${dataset.id}'.`,
        {
          details: {
            ...errorDetails,
            objectTypeId: objectType.id,
            propertyId,
            columnName,
          },
        }
      )
    }

    const userKey = projection.users?.[propertyId]
    if (userKey && !members) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbProjectionWorker] Projection '${projection.id}' property '${propertyId}' resolves members by ${userKey}, but its plan has no member directory.`,
        { details: { ...errorDetails, objectTypeId: objectType.id, propertyId } }
      )
    }

    propertyPlans.set(propertyId, {
      propertyId,
      columnName,
      columnType: column.type,
      schema: resolveProjectionSchema(property.schema, valueTypesById, {
        details: {
          ...errorDetails,
          objectTypeId: objectType.id,
          propertyId,
          columnName,
        },
      }),
      ...(userKey && members ? { member: { key: userKey, directory: members } } : {}),
      ...(projection.groups?.includes(propertyId) ? { groups: true as const } : {}),
    })
  }

  return propertyPlans
}

function projectionPlanErrorDetails(input: {
  readonly projection: ObjectProjectionDefinition
  readonly dataset: DatasetDefinition
  readonly correlation?: {
    readonly runId: string
    readonly versionId: string
  }
}) {
  return {
    projectionId: input.projection.id,
    datasetId: input.dataset.id,
    ...(input.correlation ?? {}),
  }
}

function collectProperties(
  projection: ObjectProjectionDefinition,
  row: DatasetRow,
  propertyPlans: ReadonlyMap<string, ProjectedPropertyPlan>
): CollectPropertiesResult {
  const properties: Record<string, unknown> = {}

  for (const [propertyId, columnName] of Object.entries(projection.properties)) {
    const value = row[columnName]
    if (value === null || value === undefined) {
      continue
    }

    const propertyPlan = propertyPlans.get(propertyId)
    if (!propertyPlan) {
      return {
        ok: false,
        errorMessage: `[SixbProjectionWorker] Projection '${projection.id}' has no property plan for '${propertyId}'.`,
      }
    }

    if (propertyPlan.member) {
      // Row validation has proven the column a string. An email or id no member has leaves it empty.
      const { key, directory } = propertyPlan.member
      const userId = typeof value === "string" ? resolveMember(directory, key, value) : undefined
      if (userId !== undefined) properties[propertyId] = { type: "user", id: userId }
      continue
    }

    const normalized = propertyPlan.groups
      ? projectGroupIds(propertyPlan.schema, value)
      : normalizeProjectedValue({
          columnType: propertyPlan.columnType,
          schema: propertyPlan.schema,
          value,
        })
    if (!normalized.ok) {
      return {
        ok: false,
        errorMessage: `[SixbProjectionWorker] Projection '${projection.id}' property '${propertyId}' from dataset column '${columnName}' (${propertyPlan.columnType}) ${normalized.errorMessage}.`,
      }
    }

    // A blank group id names no group, and leaves the property empty as a null would.
    if (normalized.value !== undefined) properties[propertyId] = normalized.value
  }

  return { ok: true, properties }
}

function collectForeignKeyValues(
  projection: ObjectProjectionDefinition,
  row: DatasetRow,
  properties: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const values: Record<string, unknown> = {}

  for (const descriptor of Object.values(projection.links)) {
    if (descriptor.sourceField) {
      values[descriptor.linkId] = row[descriptor.sourceField]
      continue
    }

    if (descriptor.sourcePropertyId) {
      values[descriptor.linkId] = properties[descriptor.sourcePropertyId]
    }
  }

  return values
}
