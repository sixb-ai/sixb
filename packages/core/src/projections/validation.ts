/**
 * Build-time validation helpers for projection definitions.
 *
 * These run eagerly inside builder calls (not deferred to `.build()`).
 * They are also reusable by Increment 7 for startup validation.
 */

import type { DatasetDefinition } from "../datasets"
import type { OntologyDefinitionCatalog } from "../ontology"
import { isGroupRefPropertySchema } from "../ontology/group-ref"
import type { ObjectType, Property, ValueType } from "../ontology/types"
import { findPrimitiveSchema, resolveSemanticType } from "../ontology/validation"
import { ProjectionValidationError } from "./errors"
import {
  computeProjectionOwnership,
  type ProjectionOwnershipRecord,
  validateProjectionOwnership,
} from "./ownership"
import type {
  ForeignKeyDescriptor,
  LinkProjectionDefinition,
  ObjectProjectionDefinition,
  ProjectionDefinition,
  TelemetryProjectionDefinition,
} from "./types"

/**
 * Validates the property mapping for an object projection.
 *
 * Rules:
 * 1. All keys must be valid property ids on the object type.
 * 2. The object type must have exactly one primary property.
 * 3. The primary property must be included in the mapping.
 */
export function validatePropertyMapping(
  objectType: ObjectType,
  mapping: Record<string, string>
): void {
  const propertyIds = new Set(objectType.properties.map((p) => p.id))
  const mappingKeys = Object.keys(mapping)

  // Rule 1: all keys are valid property ids
  for (const key of mappingKeys) {
    if (!propertyIds.has(key)) {
      const available = [...propertyIds].sort().join(", ")
      throw new ProjectionValidationError(
        `Property '${key}' does not exist on object type '${objectType.id}'. ` +
          `Available properties: ${available}`
      )
    }
  }

  // Rule 2: exactly one primary property
  const primaryProperties = objectType.properties.filter((p) => p.primary === true)
  if (primaryProperties.length !== 1) {
    throw new ProjectionValidationError(
      `Object type '${objectType.id}' must have exactly one primary property, ` +
        `found ${primaryProperties.length}.`
    )
  }

  // Rule 3: primary property is in the mapping
  const primaryId = primaryProperties[0].id
  if (!(primaryId in mapping)) {
    throw new ProjectionValidationError(
      `Primary property '${primaryId}' of object type '${objectType.id}' ` +
        `must be included in the property mapping.`
    )
  }
}

/**
 * Validates the link mapping for an object projection and returns a validated copy.
 *
 * Rules:
 * 1. All keys must be valid link ids on the object type.
 * 2. Record key must match descriptor.linkId.
 * 3. Link target must be a single concrete type (not polymorphic or wildcard).
 * 4. The descriptor must use exactly one source: sourcePropertyId or sourceField.
 * 5. Source properties must exist and be present in the property mapping.
 *    Source fields are validated later against the projection dataset.
 */
export function validateAndLowerLinkMapping(
  objectType: ObjectType,
  linkMapping: Record<string, ForeignKeyDescriptor>,
  propertyMapping: Record<string, string>
): Record<string, ForeignKeyDescriptor> {
  const linkIds = new Set(objectType.links.map((l) => l.id))
  const linksById = new Map(objectType.links.map((l) => [l.id, l]))
  const propertyIds = new Set(objectType.properties.map((p) => p.id))

  for (const [key, descriptor] of Object.entries(linkMapping)) {
    // Rule 1: valid link id
    if (!linkIds.has(key)) {
      const available = [...linkIds].sort().join(", ")
      throw new ProjectionValidationError(
        `Link '${key}' does not exist on object type '${objectType.id}'. ` +
          `Available links: ${available}`
      )
    }

    // Rule 2: key matches descriptor.linkId
    if (key !== descriptor.linkId) {
      throw new ProjectionValidationError(
        `Link mapping key '${key}' does not match descriptor linkId '${descriptor.linkId}'.`
      )
    }

    // Rule 3: single concrete target
    const link = linksById.get(key)!
    if (Array.isArray(link.targetObjectTypeId)) {
      throw new ProjectionValidationError(
        `Link '${key}' on object type '${objectType.id}' has a polymorphic target. ` +
          `FK projection of polymorphic links is not yet supported.`
      )
    }
    if (link.targetObjectTypeId === "*") {
      throw new ProjectionValidationError(
        `Link '${key}' on object type '${objectType.id}' has a wildcard target. ` +
          `FK projection of wildcard links is not supported.`
      )
    }

    const sourcePropertyId = descriptor.sourcePropertyId
    const sourceField = descriptor.sourceField
    if (sourcePropertyId && sourceField) {
      throw new ProjectionValidationError(
        `FK link '${key}' must use either sourceProperty or sourceField, not both.`
      )
    }
    if (!sourcePropertyId && !sourceField) {
      throw new ProjectionValidationError(
        `FK link '${key}' must declare sourceProperty or sourceField.`
      )
    }

    if (!sourcePropertyId) {
      continue
    }

    // Rule 4: source property exists on the type
    if (!propertyIds.has(sourcePropertyId)) {
      const available = [...propertyIds].sort().join(", ")
      throw new ProjectionValidationError(
        `Source property '${sourcePropertyId}' does not exist on ` +
          `object type '${objectType.id}'. Available properties: ${available}`
      )
    }

    // Rule 5: source property is in the property mapping
    if (!(sourcePropertyId in propertyMapping)) {
      throw new ProjectionValidationError(
        `Source property '${sourcePropertyId}' for link '${key}' ` +
          `must be included in the property mapping.`
      )
    }
  }

  return Object.fromEntries(
    Object.entries(linkMapping).map(([linkId, descriptor]) => [
      linkId,
      {
        linkId: descriptor.linkId,
        ...(descriptor.sourcePropertyId !== undefined
          ? { sourcePropertyId: descriptor.sourcePropertyId }
          : {}),
        ...(descriptor.sourceField !== undefined ? { sourceField: descriptor.sourceField } : {}),
        targetObjectTypeId: descriptor.targetObjectTypeId,
      },
    ])
  )
}

/**
 * Validates that a link token points to a single concrete target type.
 *
 * Rules:
 * 1. Not an array (polymorphic).
 * 2. Not wildcard ("*").
 */
export function validateLinkProjectionTarget(linkToken: {
  readonly id: string
  readonly targetObjectTypeId: string | readonly string[]
}): void {
  if (Array.isArray(linkToken.targetObjectTypeId)) {
    throw new ProjectionValidationError(
      `Link '${linkToken.id}' has a polymorphic target. ` +
        `Link projection of polymorphic links is not yet supported.`
    )
  }
  if (linkToken.targetObjectTypeId === "*") {
    throw new ProjectionValidationError(
      `Link '${linkToken.id}' has a wildcard target. ` +
        `Link projection of wildcard links is not supported.`
    )
  }
}

/**
 * Validates a telemetry projection's field mapping against its dataset columns
 * and object type: every mapped property exists and is telemetry-enabled, and
 * every mapped field (objectId/at/value/unit) resolves to a real dataset column.
 *
 * Owned here so startup validation and the projection worker's pre-execution
 * check share one implementation and cannot drift; the worker layers
 * dataset-version column type compatibility on top of these rules. Returns the
 * resolved telemetry properties for callers that need their schemas.
 */
export function validateTelemetryProjectionFieldMapping(
  projection: TelemetryProjectionDefinition,
  objectType: { readonly id: string; readonly properties: readonly Property[] },
  datasetColumnNames: ReadonlySet<string>,
  valueTypesById: ReadonlyMap<string, ValueType>,
  prefix: string
): ReadonlyMap<string, Property> {
  const mappedProperties = Object.entries(projection.properties)
  if (mappedProperties.length === 0) {
    throw new ProjectionValidationError(`${prefix}: must map at least one telemetry property`)
  }

  const mappedFields = [
    ["objectId", projection.objectIdField],
    ["at", projection.atField],
  ] as const
  for (const [fieldRole, columnName] of mappedFields) {
    if (!datasetColumnNames.has(columnName)) {
      throw new ProjectionValidationError(
        `${prefix}: ${fieldRole} field "${columnName}" references unknown dataset column ` +
          `on dataset "${projection.datasetId}"`
      )
    }
  }

  const propertiesById = new Map(objectType.properties.map((property) => [property.id, property]))
  const resolvedProperties = new Map<string, Property>()
  for (const [propertyId, mapping] of mappedProperties) {
    const property = propertiesById.get(propertyId)
    if (!property) {
      throw new ProjectionValidationError(
        `${prefix}: unknown property "${propertyId}" on type "${projection.objectTypeId}"`
      )
    }
    if (property.mode !== "telemetry") {
      throw new ProjectionValidationError(
        `${prefix}: property "${propertyId}" on type "${projection.objectTypeId}" must be telemetry-enabled`
      )
    }

    for (const [fieldRole, columnName] of [
      ["value", mapping.valueField],
      ...(mapping.unitField !== undefined ? ([["unit", mapping.unitField]] as const) : []),
    ] as const) {
      if (!datasetColumnNames.has(columnName)) {
        throw new ProjectionValidationError(
          `${prefix}: property "${propertyId}" ${fieldRole} field "${columnName}" references ` +
            `unknown dataset column on dataset "${projection.datasetId}"`
        )
      }
    }

    const semanticType = resolveSemanticType(property, valueTypesById)
    if (semanticType !== undefined && mapping.unitField === undefined) {
      throw new ProjectionValidationError(
        `${prefix}: property "${propertyId}" requires a unit field because it uses semantic type "${semanticType}"`
      )
    }
    if (semanticType === undefined && mapping.unitField !== undefined) {
      throw new ProjectionValidationError(
        `${prefix}: property "${propertyId}" cannot map a unit field because it has no semantic type`
      )
    }

    resolvedProperties.set(propertyId, property)
  }

  return resolvedProperties
}

/**
 * Validates all registered projections against the ontology at startup.
 *
 * For object projections:
 * 1. `datasetId` exists in the dataset registry.
 * 2. `objectTypeId` exists in the type registry.
 * 3. All property mapping keys are valid property ids on the type.
 * 4. All mapped dataset columns exist in the referenced dataset.
 * 5. The primary property is included in the property mapping.
 * 6. FK link descriptors reference valid links, valid source properties (present in mapping),
 *    and valid target types with primaries.
 * 7. User references come only from `userRef.fromEmail` or `userRef.fromId`: an optional
 *    `ref.user()` property mapped from a string column.
 * 8. Group references come only from `groupRef.fromId`: a `ref.group()` property mapped from a
 *    string column, or a list of them mapped from a json column.
 *
 * For link projections:
 * 1. `datasetId` exists in the dataset registry.
 * 2. Source and target types exist.
 * 3. The link exists on the source type.
 * 4. Source and target fields exist in the referenced dataset.
 * 5. Both source and target types have primary properties.
 *
 * For telemetry projections:
 * 1. `datasetId` exists in the dataset registry.
 * 2. `objectTypeId` exists in the type registry.
 * 3. Every mapped property exists on the object type and is telemetry-enabled.
 * 4. Point mapping fields exist in the referenced dataset.
 * 5. Unit mappings match each property's semantic type requirements.
 */
export interface ValidatedProjectionRecord<
  TDefinition extends ProjectionDefinition,
> extends ProjectionOwnershipRecord<TDefinition> {
  readonly dataset: DatasetDefinition
}

export interface ProjectionValidationInput {
  readonly objectProjections: readonly ObjectProjectionDefinition[]
  readonly linkProjections: readonly LinkProjectionDefinition[]
  readonly telemetryProjections: readonly TelemetryProjectionDefinition[]
}

export interface ValidatedProjectionCatalog {
  readonly objectProjections: readonly ValidatedProjectionRecord<ObjectProjectionDefinition>[]
  readonly linkProjections: readonly ValidatedProjectionRecord<LinkProjectionDefinition>[]
  readonly telemetryProjections: readonly ValidatedProjectionRecord<TelemetryProjectionDefinition>[]
}

export function validateProjectionsAtStartup(
  projections: ProjectionValidationInput,
  ontology: OntologyDefinitionCatalog,
  datasetsById: ReadonlyMap<string, DatasetDefinition>
): ValidatedProjectionCatalog {
  const { objectProjections, linkProjections, telemetryProjections } = projections
  const objectTypesById = ontology.getObjectTypesById()
  const primaryByTypeId = ontology.getPrimaryByTypeId()
  const validatedObjectProjections: ValidatedProjectionRecord<ObjectProjectionDefinition>[] = []
  const validatedLinkProjections: ValidatedProjectionRecord<LinkProjectionDefinition>[] = []
  const validatedTelemetryProjections: ValidatedProjectionRecord<TelemetryProjectionDefinition>[] =
    []

  validateMaterializationOntologyConstraints(ontology)

  for (const projection of objectProjections) {
    const prefix = `Projection "${projection.id}"`
    const dataset = datasetsById.get(projection.datasetId)
    if (!dataset) {
      throw new ProjectionValidationError(
        `${prefix}: unknown dataset "${projection.datasetId}". ` +
          `Add it to 'datasets' in createSixb() or export it from 'datasets/'.`
      )
    }

    const objectType = objectTypesById.get(projection.objectTypeId)
    if (!objectType) {
      throw new ProjectionValidationError(
        `${prefix}: unknown object type "${projection.objectTypeId}"`
      )
    }

    const datasetColumnNames = new Set(dataset.schema.columns.map((column) => column.name))
    const conflictResolution = projection.conflictResolution ?? { strategy: "editsWin" }
    if (conflictResolution.strategy === "mostRecent") {
      const sourceTimestamp = dataset.schema.columns.find(
        (column) => column.name === conflictResolution.sourceTimestamp
      )
      if (!sourceTimestamp) {
        throw new ProjectionValidationError(
          `${prefix}: source timestamp "${conflictResolution.sourceTimestamp}" references unknown ` +
            `dataset column on dataset "${projection.datasetId}"`
        )
      }
      if (sourceTimestamp.type !== "timestamp") {
        throw new ProjectionValidationError(
          `${prefix}: source timestamp "${conflictResolution.sourceTimestamp}" must reference a ` +
            `timestamp dataset column`
        )
      }
      if (sourceTimestamp.nullable === true) {
        throw new ProjectionValidationError(
          `${prefix}: source timestamp "${conflictResolution.sourceTimestamp}" must reference a ` +
            `non-null timestamp dataset column`
        )
      }
    }
    if (projection.missing !== undefined && projection.missing !== "remove") {
      throw new ProjectionValidationError(
        `${prefix}: unknown missing policy "${String(projection.missing)}". Use "remove".`
      )
    }

    const propertyIds = new Set(objectType.properties.map((p) => p.id))
    for (const [propId, columnName] of Object.entries(projection.properties)) {
      if (!propertyIds.has(propId)) {
        throw new ProjectionValidationError(
          `${prefix}: unknown property "${propId}" on type "${projection.objectTypeId}"`
        )
      }
      if (!datasetColumnNames.has(columnName)) {
        throw new ProjectionValidationError(
          `${prefix}: property "${propId}" references unknown dataset column "${columnName}" ` +
            `on dataset "${projection.datasetId}"`
        )
      }
      const property = objectType.properties.find((candidate) => candidate.id === propId)!
      if (property.mode === "telemetry") {
        throw new ProjectionValidationError(
          `[Sixb] ${prefix}: source mappings cannot own telemetry property "${projection.objectTypeId}.${propId}"`
        )
      }
      if (property.computed) {
        throw new ProjectionValidationError(
          `[Sixb] ${prefix}: property "${propId}" on type "${projection.objectTypeId}" is computed, so no column can fill it. Remove it from the mapping.`
        )
      }
      const userKey = projection.users?.[propId]
      if (userKey !== undefined) {
        validateUserMapping(prefix, projection.objectTypeId, property, userKey, dataset, columnName)
        continue
      }
      if (projection.groups?.includes(propId)) {
        validateGroupMapping(prefix, projection.objectTypeId, property, dataset, columnName)
        continue
      }
      // A column cannot prove that the user it names exists, so it never holds user ids: the
      // projection resolves members from what the source knows them by instead.
      if (
        findPrimitiveSchema(
          property.schema,
          ontology.getValueTypesById(),
          (schema) => schema === "userRef"
        )
      ) {
        throw new ProjectionValidationError(
          `[Sixb] ${prefix}: property "${projection.objectTypeId}.${propId}" holds user references (ref.user()), which a dataset column cannot hold. Map a ref.user() property from a column of member emails with userRef.fromEmail(column) or of member ids with userRef.fromId(column), or set it from an Action or a runtime edit.`
        )
      }
      // Group ids are mapped explicitly too, so that filling a property that may decide who reads
      // the object is never the side effect of a column's shape.
      if (
        findPrimitiveSchema(
          property.schema,
          ontology.getValueTypesById(),
          (schema) => schema === "groupRef"
        )
      ) {
        throw new ProjectionValidationError(
          `[Sixb] ${prefix}: property "${projection.objectTypeId}.${propId}" holds group references (ref.group()), which a dataset column cannot hold. Map a ref.group() property, or a list of them, from a column of group ids with groupRef.fromId(column), or set it from an Action or a runtime edit.`
        )
      }
      // Nor can it prove that the artifact it names exists, or that anyone may read it.
      if (
        findPrimitiveSchema(
          property.schema,
          ontology.getValueTypesById(),
          (schema) => schema === "artifactRef"
        )
      ) {
        throw new ProjectionValidationError(
          `[Sixb] ${prefix}: property "${projection.objectTypeId}.${propId}" holds artifact references (ref.artifact()), which a dataset column cannot hold. Set it from an Action or a runtime edit.`
        )
      }
    }
    for (const propId of Object.keys(projection.users ?? {})) {
      if (!(propId in projection.properties)) {
        throw new ProjectionValidationError(
          `${prefix}: user property "${propId}" must be in property mapping`
        )
      }
    }
    for (const propId of projection.groups ?? []) {
      if (!(propId in projection.properties)) {
        throw new ProjectionValidationError(
          `${prefix}: group property "${propId}" must be in property mapping`
        )
      }
    }

    const primaryId = primaryByTypeId.get(projection.objectTypeId)!
    if (!(primaryId in projection.properties)) {
      throw new ProjectionValidationError(
        `${prefix}: primary property "${primaryId}" must be in property mapping`
      )
    }

    const linkIds = new Set(objectType.links.map((l) => l.id))
    for (const [linkId, fk] of Object.entries(projection.links)) {
      if (!linkIds.has(linkId)) {
        throw new ProjectionValidationError(
          `${prefix}: FK link "${linkId}" references unknown link on type "${projection.objectTypeId}"`
        )
      }
      if (fk.linkId !== linkId) {
        throw new ProjectionValidationError(
          `${prefix}: FK link mapping key "${linkId}" does not match descriptor linkId "${fk.linkId}"`
        )
      }
      const sourcePropertyId = fk.sourcePropertyId
      const sourceField = fk.sourceField
      if (sourcePropertyId && sourceField) {
        throw new ProjectionValidationError(
          `${prefix}: FK link "${linkId}" must use either sourcePropertyId or sourceField, not both`
        )
      }
      if (!sourcePropertyId && !sourceField) {
        throw new ProjectionValidationError(
          `${prefix}: FK link "${linkId}" must declare sourcePropertyId or sourceField`
        )
      }
      if (sourcePropertyId && !propertyIds.has(sourcePropertyId)) {
        throw new ProjectionValidationError(
          `${prefix}: FK link "${linkId}" source property "${sourcePropertyId}" does not exist on type "${projection.objectTypeId}"`
        )
      }
      if (sourcePropertyId && !(sourcePropertyId in projection.properties)) {
        throw new ProjectionValidationError(
          `${prefix}: FK link "${linkId}" source property "${sourcePropertyId}" must be in property mapping`
        )
      }
      if (sourceField && !datasetColumnNames.has(sourceField)) {
        throw new ProjectionValidationError(
          `${prefix}: FK link "${linkId}" source field "${sourceField}" references unknown dataset column on dataset "${projection.datasetId}"`
        )
      }
      if (!objectTypesById.has(fk.targetObjectTypeId)) {
        throw new ProjectionValidationError(
          `${prefix}: FK link "${linkId}" target type "${fk.targetObjectTypeId}" is unknown`
        )
      }
      if (!primaryByTypeId.has(fk.targetObjectTypeId)) {
        throw new ProjectionValidationError(
          `${prefix}: FK link "${linkId}" target type "${fk.targetObjectTypeId}" has no primary property`
        )
      }
      const link = objectType.links.find((candidate) => candidate.id === linkId)!
      if (!ontology.isValidLinkTarget(link.targetObjectTypeId, fk.targetObjectTypeId)) {
        throw new ProjectionValidationError(
          `${prefix}: FK link "${linkId}" target type "${fk.targetObjectTypeId}" is not compatible with its declared target`
        )
      }
    }

    validatedObjectProjections.push({
      definition: projection,
      dataset,
      ownership: computeProjectionOwnership(projection, ontology),
    })
  }

  for (const projection of linkProjections) {
    const prefix = `Projection "${projection.id}"`
    const dataset = datasetsById.get(projection.datasetId)
    if (!dataset) {
      throw new ProjectionValidationError(
        `${prefix}: unknown dataset "${projection.datasetId}". ` +
          `Add it to 'datasets' in createSixb() or export it from 'datasets/'.`
      )
    }

    if (!objectTypesById.has(projection.sourceObjectTypeId)) {
      throw new ProjectionValidationError(
        `${prefix}: unknown source type "${projection.sourceObjectTypeId}"`
      )
    }
    if (!objectTypesById.has(projection.targetObjectTypeId)) {
      throw new ProjectionValidationError(
        `${prefix}: unknown target type "${projection.targetObjectTypeId}"`
      )
    }
    const sourceType = objectTypesById.get(projection.sourceObjectTypeId)!
    const link = sourceType.links.find((candidate) => candidate.id === projection.linkId)
    if (!link) {
      throw new ProjectionValidationError(
        `${prefix}: link "${projection.linkId}" does not exist on source type "${projection.sourceObjectTypeId}"`
      )
    }
    if (!ontology.isValidLinkTarget(link.targetObjectTypeId, projection.targetObjectTypeId)) {
      throw new ProjectionValidationError(
        `${prefix}: target type "${projection.targetObjectTypeId}" is not compatible with link "${projection.linkId}"`
      )
    }
    const datasetColumnNames = new Set(dataset.schema.columns.map((column) => column.name))
    if (!datasetColumnNames.has(projection.sourceField)) {
      throw new ProjectionValidationError(
        `${prefix}: source field "${projection.sourceField}" references unknown dataset column ` +
          `on dataset "${projection.datasetId}"`
      )
    }
    if (!datasetColumnNames.has(projection.targetField)) {
      throw new ProjectionValidationError(
        `${prefix}: target field "${projection.targetField}" references unknown dataset column ` +
          `on dataset "${projection.datasetId}"`
      )
    }
    if (!primaryByTypeId.has(projection.sourceObjectTypeId)) {
      throw new ProjectionValidationError(
        `${prefix}: source type "${projection.sourceObjectTypeId}" has no primary property`
      )
    }
    if (!primaryByTypeId.has(projection.targetObjectTypeId)) {
      throw new ProjectionValidationError(
        `${prefix}: target type "${projection.targetObjectTypeId}" has no primary property`
      )
    }

    validatedLinkProjections.push({
      definition: projection,
      dataset,
      ownership: computeProjectionOwnership(projection, ontology),
    })
  }

  for (const projection of telemetryProjections) {
    const prefix = `Projection "${projection.id}"`
    const dataset = datasetsById.get(projection.datasetId)
    if (!dataset) {
      throw new ProjectionValidationError(
        `${prefix}: unknown dataset "${projection.datasetId}". ` +
          `Add it to 'datasets' in createSixb() or export it from 'datasets/'.`
      )
    }

    const objectType = objectTypesById.get(projection.objectTypeId)
    if (!objectType) {
      throw new ProjectionValidationError(
        `${prefix}: unknown object type "${projection.objectTypeId}"`
      )
    }

    const datasetColumnNames = new Set(dataset.schema.columns.map((column) => column.name))
    validateTelemetryProjectionFieldMapping(
      projection,
      objectType,
      datasetColumnNames,
      ontology.getValueTypesById(),
      prefix
    )
    validatedTelemetryProjections.push({
      definition: projection,
      dataset,
      ownership: computeProjectionOwnership(projection, ontology),
    })
  }

  const validatedProjections = [
    ...validatedObjectProjections,
    ...validatedLinkProjections,
    ...validatedTelemetryProjections,
  ]
  validateProjectionOwnership(validatedProjections)
  return {
    objectProjections: validatedObjectProjections,
    linkProjections: validatedLinkProjections,
    telemetryProjections: validatedTelemetryProjections,
  }
}

/** A `userRef.fromEmail(column)` mapping: an optional `ref.user()` property from a string column. */
function validateUserMapping(
  prefix: string,
  objectTypeId: string,
  property: Property,
  userKey: string,
  dataset: DatasetDefinition,
  columnName: string
): void {
  const subject = `property "${objectTypeId}.${property.id}"`
  if (userKey !== "email" && userKey !== "id") {
    throw new ProjectionValidationError(
      `[Sixb] ${prefix}: ${subject} matches members by unknown key "${userKey}". Use userRef.fromEmail(column) or userRef.fromId(column).`
    )
  }

  const builder = userKey === "email" ? "userRef.fromEmail()" : "userRef.fromId()"
  if (property.schema !== "userRef") {
    throw new ProjectionValidationError(
      `[Sixb] ${prefix}: ${builder} maps ${subject}, which is not a single ref.user() property.`
    )
  }
  if (property.required === true) {
    throw new ProjectionValidationError(
      `[Sixb] ${prefix}: ${builder} cannot map required ${subject}: a row whose ${userKey} no member has would leave it empty.`
    )
  }
  const column = dataset.schema.columns.find((candidate) => candidate.name === columnName)
  if (column?.type !== "string") {
    throw new ProjectionValidationError(
      `[Sixb] ${prefix}: ${builder} maps ${subject} from column "${columnName}", which must be a string column.`
    )
  }
}

/**
 * A `groupRef.fromId(column)` mapping: a `ref.group()` property from a string column, or a list of
 * them from a json column.
 *
 * A required one is fine: unlike a member, a group keeps the id its column holds even when the
 * project does not define it.
 */
function validateGroupMapping(
  prefix: string,
  objectTypeId: string,
  property: Property,
  dataset: DatasetDefinition,
  columnName: string
): void {
  const subject = `property "${objectTypeId}.${property.id}"`
  if (!isGroupRefPropertySchema(property.schema)) {
    throw new ProjectionValidationError(
      `[Sixb] ${prefix}: groupRef.fromId() maps ${subject}, which is neither a ref.group() property nor a list of them.`
    )
  }

  const columnType = property.schema === "groupRef" ? "string" : "json"
  const column = dataset.schema.columns.find((candidate) => candidate.name === columnName)
  if (column?.type !== columnType) {
    throw new ProjectionValidationError(
      `[Sixb] ${prefix}: groupRef.fromId() maps ${subject} from column "${columnName}", which must be a ${columnType} column.`
    )
  }
}

function validateMaterializationOntologyConstraints(ontology: OntologyDefinitionCatalog): void {
  for (const objectType of ontology.getObjectTypesById().values()) {
    for (const property of objectType.properties) {
      if (property.mode === "telemetry" && property.required === true) {
        throw new ProjectionValidationError(
          `[Sixb] Telemetry property '${objectType.id}.${property.id}' cannot be required.`
        )
      }
    }
    for (const link of objectType.links) {
      for (const property of link.properties ?? []) {
        if (property.mode === "telemetry") {
          throw new ProjectionValidationError(
            `[Sixb] Link property '${objectType.id}.${link.id}.${property.id}' cannot use telemetry mode.`
          )
        }
      }
    }
  }
}
