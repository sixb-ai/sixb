import type { SchemaOrRef, ValueType } from "../../ontology"
import {
  collectGroupRefIds,
  type GroupCatalog,
  groupReferenceProblem,
} from "../../ontology/group-ref"
import { isObjectRefSchema } from "../../ontology/refs"

/**
 * Reject params that reference a group the project does not define.
 *
 * Callers run it only when a new run is created: replaying an existing run keeps the params it was
 * accepted with, even if the code removed a group they reference since.
 */
export function assertParamGroupsDefined(input: {
  readonly groups: GroupCatalog
  readonly schemas: Readonly<Record<string, SchemaOrRef>>
  readonly values: Readonly<Record<string, unknown>>
  readonly valueTypesById: ReadonlyMap<string, ValueType>
  /** Names one param in error messages, for example `Action param 'ticket.route.team'`. */
  readonly describe: (paramId: string) => string
  readonly invalid: (message: string) => Error
}): void {
  for (const [paramId, schema] of Object.entries(input.schemas)) {
    if (isObjectRefSchema(schema)) continue

    const ids = collectGroupRefIds(schema, input.values[paramId], input.valueTypesById, new Set())
    for (const id of ids) {
      if (input.groups.getGroupById(id)) continue
      throw input.invalid(groupReferenceProblem(input.describe(paramId), id))
    }
  }
}
