/**
 * Checks for the `groupRef` values written by managed edits: an operation may only introduce a
 * group the project defines.
 *
 * Groups live in the code, so there is nothing to load before the commit's transaction opens. A
 * value the object already held is never re-checked: removing a group from the code leaves the
 * objects that name it writable. Nor is one its projection holds: a source may name a group the
 * project does not define, and resetting an edit brings that value back.
 */
import type { JsonValue } from "../../json"
import { MaterializationValidationError } from "../../materialization/errors"
import type { OntologyRegistry } from "../../ontology"
import {
  collectGroupRefIds,
  type GroupCatalog,
  groupReferenceProblem,
} from "../../ontology/group-ref"

/**
 * Reject the group references an object operation introduces unless the project defines the group.
 *
 * `held` is what the object held before the operation, effective and in its source; ids it already
 * named under the same property are accepted as they are.
 */
export function assertIntroducedGroupsDefined(
  ontology: OntologyRegistry,
  objectTypeId: string,
  held: readonly (Readonly<Record<string, JsonValue>> | undefined)[],
  after: Readonly<Record<string, JsonValue>>,
  groups: GroupCatalog | undefined
): void {
  const objectType = ontology.resolveObjectType(objectTypeId)
  const valueTypesById = ontology.getValueTypesById()

  for (const property of objectType.properties) {
    const introduced = collectGroupRefIds(
      property.schema,
      after[property.id],
      valueTypesById,
      new Set()
    )
    if (introduced.size === 0) continue

    const heldIds = new Set<string>()
    for (const properties of held) {
      collectGroupRefIds(property.schema, properties?.[property.id], valueTypesById, heldIds)
    }

    for (const id of introduced) {
      if (heldIds.has(id) || groups?.getGroupById(id)) continue

      throw new MaterializationValidationError(
        groupReferenceProblem(`Property '${objectTypeId}.${property.id}'`, id)
      )
    }
  }
}
