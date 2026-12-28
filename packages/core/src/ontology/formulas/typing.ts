import { isDecimalString } from "../decimal"
import type { EnumSchema, Property, Schema, ValueType } from "../types"
import type { FormulaComparison, FormulaNode, FormulaSchema, FormulaValueType } from "./types"

/** A rule a formula breaks. Whoever builds or registers it names the type and rethrows. */
export class FormulaError extends Error {
  readonly name = "FormulaError"
}

/**
 * What a formula gives: its schema, or `null` for a value only checked for presence, and whether
 * it may be missing. The builders apply these rules as a formula is written, and registration
 * applies them again to the stored node (`typeOfFormula`), over the type as inheritance left it.
 */
export interface FormulaType {
  readonly schema: FormulaSchema | null
  readonly missing: boolean
  /** The values an integer enum property holds, which a formula reads as an integer. */
  readonly oneOf?: readonly number[]
}

export interface TypedNode extends FormulaType {
  readonly node: FormulaNode
}

const ORDERED: readonly FormulaValueType[] = ["number", "decimal", "date", "timestamp"]

/** The schema a formula reads a property with, or `null` when it can only check its presence. */
export function readSchema(
  schema: Schema,
  valueTypesById: ReadonlyMap<string, ValueType>,
  seen: ReadonlySet<string> = new Set()
): FormulaSchema | null {
  if (typeof schema === "string") {
    switch (schema) {
      case "fileRef":
      case "userRef":
      case "groupRef":
      case "artifactRef":
        return null
      default:
        return schema
    }
  }

  if (schema.type === "enum") {
    return schema.valueType === "integer" ? "integer" : schema
  }

  if (schema.type === "valueTypeRef" && !seen.has(schema.valueTypeId)) {
    const resolved = schema._resolved ?? valueTypesById.get(schema.valueTypeId)?.schema
    return resolved
      ? readSchema(resolved, valueTypesById, new Set([...seen, schema.valueTypeId]))
      : null
  }

  return null
}

/** The values of an integer enum, to check what a property of one is compared with. */
export function oneOf(
  schema: Schema,
  valueTypesById: ReadonlyMap<string, ValueType>
): { readonly oneOf?: readonly number[] } {
  if (typeof schema === "string") return {}
  if (schema.type === "enum" && schema.valueType === "integer") return { oneOf: schema.values }
  if (schema.type !== "valueTypeRef") return {}

  const resolved = schema._resolved ?? valueTypesById.get(schema.valueTypeId)?.schema
  // A value type of a value type is resolved where it is declared: one that isn't holds no enum.
  return resolved && (typeof resolved === "string" || resolved.type !== "valueTypeRef")
    ? oneOf(resolved, valueTypesById)
    : {}
}

export function valueTypeOf(schema: FormulaSchema | null): FormulaValueType {
  if (schema === null) return "any"
  if (typeof schema !== "string") return "text"

  switch (schema) {
    case "integer":
    case "double":
      return "number"
    case "string":
    case "uuid":
      return "text"
    default:
      return schema
  }
}

/** A property may be missing unless every object holds a value of it. */
export function propertyMayBeMissing(property: Property): boolean {
  return property.required !== true || property.nullable === true
}

export function mathType(call: string, left: FormulaType, right: FormulaType): FormulaType {
  const kinds = [valueTypeOf(left.schema), valueTypeOf(right.schema)]
  const missing = left.missing || right.missing

  if (kinds.every((kind) => kind === "decimal")) return { schema: "decimal", missing }
  if (kinds.every((kind) => kind === "number")) {
    const integers = left.schema === "integer" && right.schema === "integer"
    return { schema: integers ? "integer" : "double", missing }
  }

  assertNotMixed(call, kinds)
  const other = kinds.find((kind) => kind !== "decimal" && kind !== "number")!
  throw new FormulaError(`${call} needs numbers, not ${labelOf(other)}.`)
}

function assertNotMixed(call: string, kinds: readonly FormulaValueType[]): void {
  if (!kinds.includes("decimal") || !kinds.includes("number")) return
  throw new FormulaError(
    `${call} mixes a decimal and a number. Convert an integer property with toDecimal(), and ` +
      'write a number as decimal("…").'
  )
}

export function roundType(value: FormulaType): FormulaType {
  const kind = valueTypeOf(value.schema)
  if (kind === "decimal" || kind === "number") {
    return { schema: value.schema, missing: value.missing }
  }
  throw new FormulaError(`round needs a number, not ${labelOf(kind)}.`)
}

/** Only an integer: a double isn't exact, and its decimal would only look so. */
export function toDecimalType(value: FormulaType): FormulaType {
  if (value.schema === "integer") return { schema: "decimal", missing: value.missing }
  throw new FormulaError(`toDecimal needs an integer, not ${labelOf(valueTypeOf(value.schema))}.`)
}

export function divideType(left: TypedNode, right: TypedNode): FormulaType {
  const { schema } = mathType("dividedBy", left, right)
  const divisor = right.node
  if (divisor.kind === "value" && Number(divisor.value) === 0) {
    throw new FormulaError("dividedBy can't divide by zero.")
  }

  // Any other divisor may be zero.
  const missing = divisor.kind === "value" ? left.missing : true
  return { schema: schema === "decimal" ? "decimal" : "double", missing }
}

export function compareType(op: FormulaComparison, left: TypedNode, right: TypedNode): FormulaType {
  const kinds = [valueTypeOf(left.schema), valueTypeOf(right.schema)] as const
  assertNotMixed(op, kinds)
  if (kinds[0] !== kinds[1] || kinds[0] === "any") {
    throw new FormulaError(`${op} can't compare ${labelOf(kinds[0])} with ${labelOf(kinds[1])}.`)
  }
  if (op !== "eq" && op !== "notEq" && !ORDERED.includes(kinds[0])) {
    throw new FormulaError(`${op} can't order ${labelOf(kinds[0])}.`)
  }

  assertEnumHolds(left, right)
  assertEnumHolds(right, left)
  return { schema: "boolean", missing: false }
}

export function assertCondition(call: string, value: FormulaType): void {
  if (value.schema === "boolean") return
  throw new FormulaError(`${call} takes conditions, not ${labelOf(valueTypeOf(value.schema))}.`)
}

/** The type of a value and the one that replaces it: `or`, and the branches of `when`. */
export function eitherType(
  call: string,
  left: TypedNode,
  right: TypedNode,
  missing: boolean
): FormulaType {
  if (left.node.kind === "none" && right.node.kind === "none") {
    throw new FormulaError(`${call} gives no value either way.`)
  }
  if (left.node.kind === "none") return { schema: right.schema, missing }
  if (right.node.kind === "none") return { schema: left.schema, missing }

  if (left.schema !== null && right.schema !== null) {
    const schema = commonSchema(left, right)
    if (schema) return { schema, missing }
  }

  throw new FormulaError(
    `${call} can't give ${labelOf(valueTypeOf(left.schema))} or ` +
      `${labelOf(valueTypeOf(right.schema))}: both values need the same type.`
  )
}

/** The type of a literal on its own: text that reads as a number is a decimal. */
export function literalSchema(node: Extract<FormulaNode, { kind: "value" }>): FormulaSchema {
  switch (node.type) {
    case "number":
      return Number.isInteger(node.value) ? "integer" : "double"
    case "text":
      return { type: "enum", valueType: "string", values: [String(node.value)] }
    default:
      return node.type
  }
}

/**
 * The type of a defined formula over the properties its object type has once registered, checked
 * by the rules its builder applied. Throws when a property it reads is gone or changed type.
 */
export function typeOfFormula(
  node: FormulaNode,
  properties: ReadonlyMap<string, Property>,
  valueTypesById: ReadonlyMap<string, ValueType>
): FormulaType {
  const typed = (child: FormulaNode): TypedNode => ({ ...typeOf(child), node: child })

  function typeOf(current: FormulaNode): FormulaType {
    switch (current.kind) {
      case "property":
        return propertyType(current, properties.get(current.propertyId), valueTypesById)
      case "value":
        return { schema: literalSchema(current), missing: false }
      case "none":
        return { schema: null, missing: true }
      case "math": {
        const type = mathType(current.op, typed(current.left), typed(current.right))
        if ((type.schema === "integer") === (current.integer === true)) return type
        throw new FormulaError("it computes with integers, and reads doubles now, or the reverse.")
      }
      case "divide":
        return divideType(typed(current.left), typed(current.right))
      case "round":
        return roundType(typeOf(current.value))
      case "toDecimal":
        return toDecimalType(typeOf(current.value))
      case "or": {
        const [value, otherwise] = [typed(current.value), typed(current.otherwise)]
        return eitherType("or", value, otherwise, value.missing && otherwise.missing)
      }
      case "compare":
        return compareType(current.op, typed(current.left), typed(current.right))
      case "isPresent":
      case "isMissing":
        typeOf(current.value)
        return { schema: "boolean", missing: false }
      case "all":
      case "any":
        for (const item of current.items) assertCondition(current.kind, typeOf(item))
        return { schema: "boolean", missing: false }
      case "not":
        assertCondition("not", typeOf(current.value))
        return { schema: "boolean", missing: false }
      case "when": {
        assertCondition("when", typeOf(current.condition))
        const [then, otherwise] = [typed(current.value), typed(current.otherwise)]
        return eitherType("when", then, otherwise, then.missing || otherwise.missing)
      }
    }
  }

  return typeOf(node)
}

function propertyType(
  node: Extract<FormulaNode, { kind: "property" }>,
  property: Property | undefined,
  valueTypesById: ReadonlyMap<string, ValueType>
): FormulaType {
  const { propertyId } = node
  if (!property) {
    throw new FormulaError(`it reads '${propertyId}', which isn't declared.`)
  }
  if (property.mode === "telemetry") {
    throw new FormulaError(`it reads telemetry '${propertyId}', which a formula can't read.`)
  }
  if (property.computed) {
    throw new FormulaError(
      `it reads '${propertyId}' as a stored value, and '${propertyId}' is computed.`
    )
  }

  const missing = propertyMayBeMissing(property)
  if (node.type === "any") return { schema: null, missing }

  const schema = readSchema(property.schema, valueTypesById)
  if (valueTypeOf(schema) !== node.type) {
    throw new FormulaError(
      `it reads '${propertyId}' as ${labelOf(node.type)}, and '${propertyId}' is ` +
        `${labelOf(valueTypeOf(schema))}.`
    )
  }
  return { schema, missing, ...oneOf(property.schema, valueTypesById) }
}

function commonSchema(left: TypedNode, right: TypedNode): FormulaSchema | null {
  const [a, b] = [left.schema!, right.schema!]
  if (literalFits(left.node, b)) return b
  if (literalFits(right.node, a)) return a

  const kinds = [valueTypeOf(a), valueTypeOf(b)]
  if (kinds[0] !== kinds[1]) return null
  if (kinds[0] === "number") return a === "integer" && b === "integer" ? "integer" : "double"
  if (kinds[0] !== "text") return a

  if (a === b) return a
  if (typeof a === "string" || typeof b === "string") return "string"
  return {
    type: "enum",
    valueType: "string",
    values: [...new Set([...enumValues(a), ...enumValues(b)])],
  }
}

/** Whether a literal is one of the values the other side's schema already accepts. */
function literalFits(node: FormulaNode, schema: FormulaSchema): boolean {
  if (node.kind !== "value" || node.type !== valueTypeOf(schema)) return false
  if (node.type === "number") return schema === "double" || Number.isInteger(node.value)
  if (typeof schema === "string") return true
  return enumValues(schema).includes(String(node.value))
}

/** A literal compared with an enum has to be one of its values: anything else is a typo. */
function assertEnumHolds(literal: TypedNode, other: TypedNode): void {
  if (literal.node.kind !== "value" || other.node.kind === "value") return

  const schema = other.schema
  const values =
    other.oneOf?.map(String) ??
    (schema === null || typeof schema === "string" ? undefined : enumValues(schema))
  if (!values || values.includes(String(literal.node.value))) return
  throw new FormulaError(
    `'${literal.node.value}' is not one of the values it is compared with: ` +
      `${values.join(", ")}.`
  )
}

function enumValues(schema: Extract<FormulaSchema, EnumSchema>): readonly string[] {
  return schema.values
}

/** Reads a literal as the value beside it, when there is one. */
export function literalNode(
  value: unknown,
  beside: FormulaValueType | undefined
): Extract<FormulaNode, { kind: "value" }> {
  if (typeof value === "boolean") return { kind: "value", type: "boolean", value }
  if (typeof value === "number" && Number.isFinite(value)) {
    return { kind: "value", type: "number", value }
  }

  if (value instanceof Date || beside === "date" || beside === "timestamp") {
    return {
      kind: "value",
      type: beside === "date" ? "date" : "timestamp",
      value: instant(value, beside),
    }
  }

  if (typeof value === "string") {
    const decimal = beside === "decimal" || (beside !== "text" && isDecimalString(value))
    return { kind: "value", type: decimal ? "decimal" : "text", value }
  }

  throw new FormulaError(
    `A formula takes other formulas, numbers, decimals, text, booleans and dates, not ` +
      `${value === null ? "null" : typeof value}.`
  )
}

/**
 * A day or an instant, as objects store it. Only text says the same one wherever and whenever the
 * code loads: `new Date()` would be the time each process started, and a time without an offset
 * another one per time zone.
 */
function instant(value: unknown, type: FormulaValueType | undefined): string {
  const day = /^\d{4}-\d{2}-\d{2}$/
  const time = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/
  const valid = typeof value === "string" && (type === "date" ? day : time).test(value)
  const parsed = valid ? new Date(value) : undefined

  if (!parsed || Number.isNaN(parsed.getTime())) {
    const example = type === "date" ? '"2026-01-31"' : '"2026-01-31T09:00:00Z"'
    throw new FormulaError(
      `a ${type === "date" ? "date" : "timestamp"} is written as text, such as ${example}. A ` +
        "formula can't read the current time: it is stored until the object is written again."
    )
  }
  return type === "date" ? parsed.toISOString().slice(0, 10) : parsed.toISOString()
}

function labelOf(type: FormulaValueType): string {
  switch (type) {
    case "any":
      return "a value only checked for presence"
    case "text":
      return "text"
    default:
      return `a ${type}`
  }
}
