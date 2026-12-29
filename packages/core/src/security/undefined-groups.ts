import type { OntologyDefinitionCatalog } from "../ontology"
import type { GroupCatalog } from "../ontology/group-ref"
import { findPrimitiveSchema } from "../ontology/validation"
import type { Storage } from "../storage/types"

/**
 * One line per property whose objects name a group the code does not define, for `sixb check`.
 *
 * The code removed the group, or a projection's column names one it never had. Nothing refuses such
 * objects: they stay writable, and keep the group they name. But no reader sees them through it, and
 * only this says so before their team notices.
 */
export async function undefinedGroupWarnings(input: {
  readonly projectId: string
  readonly ontology: OntologyDefinitionCatalog
  readonly groups: GroupCatalog
  readonly storage: Pick<Storage, "ontology">
}): Promise<readonly string[]> {
  const valueTypesById = input.ontology.getValueTypesById()
  const warnings: string[] = []

  for (const objectType of input.ontology.listObjectTypes()) {
    const propertyIds = objectType.properties
      .filter((property) =>
        findPrimitiveSchema(property.schema, valueTypesById, (schema) => schema === "groupRef")
      )
      .map((property) => property.id)
    if (propertyIds.length === 0) continue

    const held = await input.storage.ontology.typeShapes.listHeldGroups({
      projectId: input.projectId,
      objectTypeId: objectType.id,
      propertyIds,
    })
    for (const { propertyId, groupId, count } of held) {
      if (input.groups.getGroupById(groupId)) continue

      const objects = count === 1 ? "1 object names" : `${count} objects name`
      warnings.push(
        `${objectType.id}.${propertyId}: ${objects} group '${groupId}', which the project does not define. No one reads them as its member: name another group, or define it.`
      )
    }
  }

  return warnings
}
