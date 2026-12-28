/**
 * Checks for the `groupRef` values written by managed edits: an operation may only introduce a
 * group the project defines.
 *
 * Groups live in the code, so there is nothing to load before the commit's transaction opens. A
 * value the object already held is never re-checked: removing a group from the code leaves the
 * objects that name it writable.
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
 * `before` is the effective object the operation started from; ids it already held under the same
 * property are accepted as they are.
 */
export function assertIntroducedGroupsDefined(
  ontology: OntologyRegistry,
  objectTypeId: string,
  before: Readonly<Record<string, JsonValue>> | undefined,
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

    const held = collectGroupRefIds(
      property.schema,
      before?.[property.id],
      valueTypesById,
      new Set()
    )

    for (const id of introduced) {
      if (held.has(id) || groups?.getGroupById(id)) continue

      throw new MaterializationValidationError(
        groupReferenceProblem(`Property '${objectTypeId}.${property.id}'`, id)
      )
    }
  }
}
