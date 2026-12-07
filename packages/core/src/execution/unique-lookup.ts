import type { ObjectQueryDiscovery } from "../objects/query/validate"
import type { OntologyRegistry } from "../ontology"
import { OntologyValidationError } from "../ontology/errors"
import type { ObjectType, ValueType } from "../ontology/types"
import { uniqueValueKey, uniqueValueKind } from "../ontology/unique-values"
import { normalizeSchemaValue, validateSchemaValue } from "../ontology/validation"

/** A type as its caller discovers it, or null when it shows the caller nothing of the type. */
type DiscoveredType = ReturnType<ObjectQueryDiscovery["getObjectTypeById"]>

/**
 * The key a lookup by a unique property compares: the caller's value, validated and normalized as
 * a write would store it, so a `Date` finds the object a write gave the same date.
 *
 * The type is resolved from the complete registry, so a refusal that says what the type accepts
 * instead reads it from the caller's `discovery`: only the properties a share selects.
 */
export function uniqueLookupKey(
  ontology: OntologyRegistry,
  input: { readonly objectTypeId: string; readonly propertyId: string; readonly value: unknown },
  discovery: ObjectQueryDiscovery
): string {
  return uniqueLookupKeyOf(
    ontology.resolveObjectType(input.objectTypeId),
    input.propertyId,
    input.value,
    ontology.getValueTypesById(),
    discovery.getObjectTypeById(input.objectTypeId)
  )
}

/**
 * {@link uniqueLookupKey} against an already resolved object type: the caller's own view of it,
 * unless `discovered` says what the caller sees of a type resolved from the registry.
 */
export function uniqueLookupKeyOf(
  objectType: ObjectType,
  propertyId: string,
  value: unknown,
  valueTypesById: ReadonlyMap<string, ValueType>,
  discovered: DiscoveredType = objectType
): string {
  const path = `${objectType.id}.${propertyId}`

  const property = objectType.properties.find((candidate) => candidate.id === propertyId)
  const kind = property?.unique ? uniqueValueKind(property.schema, valueTypesById) : undefined
  if (!property || !kind) {
    const alternatives =
      property && !property.unique ? uniqueAlternatives(objectType, discovered) : undefined

    throw new OntologyValidationError(
      `[Sixb] Cannot look up '${path}' by value: getBy needs a property declared with unique: true.${alternatives ? ` ${alternatives}` : ""}`
    )
  }

  if (value === null || value === undefined) {
    throw new OntologyValidationError(
      `[Sixb] Cannot look up '${path}' by ${String(value)}: no object holds a null or missing value.`
    )
  }

  validateSchemaValue(property.schema, value, path, valueTypesById)
  const key = uniqueValueKey(
    kind,
    normalizeSchemaValue(property.schema, value, path, valueTypesById)
  )
  if (key === null) {
    throw new OntologyValidationError(`[Sixb] Cannot look up '${path}' by this value.`)
  }
  return key
}

/**
 * What a lookup by a property that is not unique can use instead, among the properties the caller
 * discovers: nothing of a type it is shown nothing of.
 */
function uniqueAlternatives(
  objectType: ObjectType,
  discovered: DiscoveredType
): string | undefined {
  if (discovered === null) return undefined

  const shown = new Set(discovered.properties.map(({ id }) => id))
  const unique = objectType.properties
    .filter((property) => property.unique && shown.has(property.id))
    .map((property) => `'${property.id}'`)

  return [
    unique.length === 0
      ? `'${objectType.id}' has no unique property besides its primary key.`
      : `Unique on '${objectType.id}': ${unique.join(", ")}.`,
    "To find objects by another property's value, run an object query.",
  ].join(" ")
}
