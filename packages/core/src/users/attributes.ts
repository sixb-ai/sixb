import type { EnumSchema } from "../ontology"
import type { InferSchema } from "../ontology/inference"
import { isUserRef } from "../ontology/user-ref"
import { assertValidSchema } from "../ontology/validation/definition"
import { RuntimeError } from "../runtime/errors"
import type { UserAttributeValue } from "../storage/auth/types"

/**
 * What a user attribute may hold: simple values and user references. Anything with links, actions
 * or history belongs in an object type, so the member directory never becomes a second ontology.
 */
export type UserAttributeSchema =
  "string" | "integer" | "double" | "boolean" | "userRef" | EnumSchema

export interface UserAttributeOptions {
  readonly schema: UserAttributeSchema
  /** What Settings calls it. Defaults to the id. */
  readonly label?: string
  readonly description?: string
}

/** What the project says about its members. */
export interface UsersOptions {
  /**
   * What the project knows about its members beyond their name and email, by id: what each holds, or
   * that with a label.
   *
   * ```ts
   * attributes: {
   *   manager: ref.user(),
   *   jobTitle: { schema: "string", label: "Job title" },
   * }
   * ```
   */
  readonly attributes?: Readonly<Record<string, UserAttributeSchema | UserAttributeOptions>>
}

export interface UserAttributeDefinition extends UserAttributeOptions {
  readonly id: string
}

/** The attributes a project declares, by id. */
export interface UserAttributeCatalog {
  list(): readonly UserAttributeDefinition[]
  getById(id: string): UserAttributeDefinition | null
}

/**
 * Ambient index of what each attribute holds, by id. Sixb generates it in `.sixb/types/users.d.ts`
 * from the project's config, so every `attributes` is typed, in actions, workflows and tools alike.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- App code augments this interface.
export interface SixbUserAttributeMap {}

/** A member's attributes. One nobody filled in is absent. */
export type UserAttributes = [keyof SixbUserAttributeMap] extends [never]
  ? { readonly [attributeId: string]: UserAttributeValue | undefined }
  : {
      readonly [TId in keyof SixbUserAttributeMap]?: InferSchema<SixbUserAttributeMap[TId]>
    }

/** Attribute values to set. An omitted one stays unchanged, and `null` clears it. */
export type UserAttributesInput = {
  readonly [TId in keyof UserAttributes]?: UserAttributes[TId] | null
}

const PRIMITIVE_SCHEMAS: ReadonlySet<unknown> = new Set<UserAttributeSchema>([
  "string",
  "integer",
  "double",
  "boolean",
  "userRef",
])

/** Validates what the project declares, and keeps its order. */
export function createUserAttributeCatalog(
  declared: UsersOptions["attributes"] = {}
): UserAttributeCatalog {
  const byId = new Map(
    Object.entries(declared).map(([id, attribute]) => [id, userAttributeDefinition(id, attribute)])
  )

  return Object.freeze({
    list: () => [...byId.values()],
    getById: (id: string) => byId.get(id) ?? null,
  })
}

function userAttributeDefinition(
  id: string,
  declared: UserAttributeSchema | UserAttributeOptions
): UserAttributeDefinition {
  if (id.trim() === "") throw new RuntimeError("[Sixb] A user attribute id must not be blank.")

  const { schema, label, description } = hasOptions(declared) ? declared : { schema: declared }
  assertUserAttributeSchema(id, schema)
  assertOptionalText(label, `User attribute '${id}' label`)
  assertOptionalText(description, `User attribute '${id}' description`)

  return Object.freeze({
    id,
    schema,
    ...(label === undefined ? {} : { label }),
    ...(description === undefined ? {} : { description }),
  })
}

function hasOptions(
  declared: UserAttributeSchema | UserAttributeOptions
): declared is UserAttributeOptions {
  return typeof declared === "object" && declared !== null && "schema" in declared
}

function assertUserAttributeSchema(id: string, schema: unknown): void {
  if (PRIMITIVE_SCHEMAS.has(schema)) return

  const invalid = () =>
    new RuntimeError(
      `[Sixb] User attribute '${id}' must be "string", "integer", "double", "boolean", ` +
        "an enum or ref.user(). Put anything richer in an object type with a ref.user() property."
    )

  if (typeof schema !== "object" || schema === null) throw invalid()
  if (Reflect.get(schema, "type") !== "enum") throw invalid()
  assertValidSchema(schema, id, invalid)
}

function assertOptionalText(value: unknown, field: string): void {
  if (value === undefined || (typeof value === "string" && value.trim() !== "")) return

  throw new RuntimeError(`[Sixb] ${field} must be a nonblank string.`)
}

/**
 * The stored values the project's attributes describe. A value whose attribute the code removed, or
 * gave another type, reads as absent until it is set again.
 */
export function readUserAttributes(
  catalog: UserAttributeCatalog,
  stored: Readonly<Record<string, UserAttributeValue>>
): UserAttributes {
  const values = catalog.list().flatMap((attribute) => {
    if (!Object.hasOwn(stored, attribute.id)) return []

    const value = stored[attribute.id]
    return userAttributeValueProblem(attribute, value) === null ? [[attribute.id, value]] : []
  })

  return Object.fromEntries(values)
}

/** Why `attribute` cannot hold `value`, or `null` when it can. */
export function userAttributeValueProblem(
  { id, schema }: UserAttributeDefinition,
  value: unknown
): string | null {
  const mustBe = (expected: string) => `[Sixb] User attribute '${id}' must be ${expected}.`

  switch (schema) {
    case "string":
      return typeof value === "string" ? null : mustBe("a string")
    case "integer":
      return Number.isSafeInteger(value) ? null : mustBe("an integer")
    case "double":
      return Number.isFinite(value) ? null : mustBe("a number")
    case "boolean":
      return typeof value === "boolean" ? null : mustBe("true or false")
    case "userRef":
      return isUserRef(value) ? null : mustBe('a user reference { type: "user", id }')
    default:
      return schema.values.some((allowed) => allowed === value)
        ? null
        : mustBe(`one of ${schema.values.map((allowed) => JSON.stringify(allowed)).join(", ")}`)
  }
}
