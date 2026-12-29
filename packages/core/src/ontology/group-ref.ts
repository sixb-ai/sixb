import type { GroupDefinition, GroupReference } from "../security/types"
import { OntologyValidationError } from "./errors"
import { visitPrimitiveValues } from "./reference-values"
import type { Schema, ValueType } from "./types"

/**
 * Value of a `ref.group()` (`"groupRef"`) schema: one of the groups the project defines in
 * `security/groups/`.
 *
 * It carries no label: the definition has it. Like a user reference, it grants or restricts nothing
 * by itself; only a role's condition gives it a security meaning.
 */
export type GroupRef = { readonly type: "group"; readonly id: string }

/**
 * A dataset column that names groups by id, mapped to a `ref.group()` property of a projection, or
 * to a list of them. Built with `groupRef.fromId(column)`.
 */
export interface GroupIdColumn<TColumn extends string = string> {
  readonly kind: "groupIdColumn"
  readonly column: TColumn
}

/** The groups a project defines: the only ones a write may name and a read may match. */
export interface GroupCatalog {
  getGroupById(groupId: string): GroupDefinition | null
  listGroups(): readonly GroupDefinition[]
}

export const groupRef: {
  /**
   * Build a reference to one group, for writes and query predicates:
   * `where(({ p }) => p.team.eq(groupRef(support)))`. Takes the group's definition, or its id.
   */
  (group: GroupReference | GroupRef): GroupRef
  /**
   * Map a `ref.group()` property of a projection from a string column holding the group's id, or a
   * list of them from a json column holding an array of ids:
   * `.properties({ team: groupRef.fromId("team_id") })`.
   *
   * An id the project does not define is kept, and matches no one until a group has it.
   */
  fromId<const TColumn extends string>(column: TColumn): GroupIdColumn<TColumn>
} = Object.assign(
  (group: GroupReference | GroupRef): GroupRef => {
    const id = typeof group === "string" ? group : group?.id
    if (typeof id !== "string" || !id.trim()) {
      throw new OntologyValidationError(
        "[Sixb] groupRef() needs a group definition or a nonblank group id."
      )
    }

    return Object.freeze({ type: "group" as const, id })
  },
  {
    fromId<const TColumn extends string>(column: TColumn): GroupIdColumn<TColumn> {
      if (typeof column !== "string" || !column.trim()) {
        throw new OntologyValidationError("[Sixb] groupRef.fromId() needs a dataset column name.")
      }

      return Object.freeze({ kind: "groupIdColumn" as const, column })
    },
  }
)

export function isGroupIdColumn(value: unknown): value is GroupIdColumn {
  if (typeof value !== "object" || value === null) return false

  const record = value as Record<string, unknown>
  return record.kind === "groupIdColumn" && typeof record.column === "string"
}

/** Exactly `{ type: "group", id }` with a nonblank id and no other field. */
export function isGroupRef(value: unknown): value is GroupRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false

  const record = value as Record<string, unknown>
  return (
    Object.keys(record).every((key) => key === "type" || key === "id") &&
    record.type === "group" &&
    typeof record.id === "string" &&
    record.id.trim().length > 0
  )
}

/** A `ref.group()` schema, or an array of them. */
export function isGroupRefPropertySchema(schema: Schema): boolean {
  if (schema === "groupRef") return true
  return typeof schema === "object" && schema.type === "array" && schema.items === "groupRef"
}

/**
 * The groups of whoever is reading, in a query predicate. The server binds it to the requester's
 * groups when the query runs: a query never stores or returns it.
 */
export type CurrentGroupsRef = { readonly type: "currentGroups" }

const CURRENT_GROUPS: CurrentGroupsRef = Object.freeze({ type: "currentGroups" })

/**
 * Match any group of whoever is reading: `where(({ p }) => p.team.in(currentGroups()))`.
 *
 * Only query predicates accept it: `in` on a `ref.group()` property, and `contains` on a list of
 * group references, which then holds at least one of them. It cannot be stored.
 */
export function currentGroups(): CurrentGroupsRef {
  return CURRENT_GROUPS
}

/** Exactly `{ type: "currentGroups" }`, the form `currentGroups()` takes on the wire too. */
export function isCurrentGroups(value: unknown): value is CurrentGroupsRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false

  const record = value as Record<string, unknown>
  return Object.keys(record).length === 1 && record.type === "currentGroups"
}

/** Why `subject` refuses `currentGroups()`: it stands for a query's reader, never for a value. */
export function currentGroupsNotStorableMessage(subject: string): string {
  return `${subject} cannot store currentGroups(): it only stands for the groups of whoever is reading, in a query predicate. Store a group reference { type: "group", id } instead.`
}

/**
 * Collect the group ids a value holds at `groupRef` positions of its schema, however deeply nested.
 *
 * Positions whose value does not match the schema are skipped: shape validation reports them.
 */
export function collectGroupRefIds(
  schema: Schema,
  value: unknown,
  valueTypesById: ReadonlyMap<string, ValueType>,
  into: Set<string>
): Set<string> {
  const collect = (held: unknown) => {
    if (isGroupRef(held)) into.add(held.id)
  }

  visitPrimitiveValues(schema, "groupRef", value, valueTypesById, collect)
  return into
}

/** The ids of the groups a value names at any depth, when its schema is not at hand. */
export function namedGroupIds(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (isGroupRef(value)) into.add(value.id)
  else if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) namedGroupIds(child, into)
  }
  return into
}

/** Why `path` cannot newly reference group `id`: the project defines no such group. */
export function groupReferenceProblem(path: string, id: string): string {
  return `[Sixb] ${path} references group '${id}', which this project does not define. Add it to 'security/groups/', or reference a group that exists.`
}
