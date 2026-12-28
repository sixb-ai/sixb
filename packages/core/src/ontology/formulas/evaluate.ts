import { withFailureMessage } from "../../errors/failure-message"
import type { JsonValue } from "../../json"
import {
  addDecimals,
  compareScaledDecimals,
  decimalFromNumber,
  divideDecimals,
  formatDecimal,
  multiplyDecimals,
  parseDecimal,
  roundDecimal,
  type ScaledDecimal,
  subtractDecimals,
} from "../decimal-math"
import { OntologyValidationError } from "../errors"
import type { ObjectType } from "../types"
import type { FormulaComparison, FormulaNode, FormulaValueType } from "./types"

type Properties = Readonly<Record<string, JsonValue>>

/** A value as formulas hold it: decimals scaled, dates as the ISO text objects store. */
type Value = number | string | boolean | ScaledDecimal | JsonValue

/** `undefined` for a missing value. */
type Evaluate = (properties: Properties) => Value | undefined

/** A computed property ready to run on an object's facts. */
export interface ComputedPropertyEvaluator {
  readonly propertyId: string
  readonly formula: FormulaNode
  /** The value to store, `null` when there is none. Throws when it doesn't fit its schema. */
  evaluate(properties: Properties): JsonValue
}

/**
 * The computed properties of an object type, their formulas compiled once: an evaluation then walks
 * no tree. A formula reads facts only, so they run in any order.
 */
export function compileComputedProperties(
  objectType: Pick<ObjectType, "id" | "properties">
): readonly ComputedPropertyEvaluator[] {
  return objectType.properties.flatMap((property) => {
    if (!property.computed) return []

    const path = `${objectType.id}.${property.id}`
    const evaluate = compile(property.computed)
    const integer = property.schema === "integer"
    return [
      {
        propertyId: property.id,
        formula: property.computed,
        evaluate(properties: Properties) {
          try {
            const value = evaluate(properties)
            return integer && !Number.isInteger(value) ? null : stored(value)
          } catch (error) {
            throw error instanceof Overflow ? overflowOf(path) : error
          }
        },
      },
    ]
  })
}

/** The properties a formula reads, in the order it names them. */
export function formulaReads(node: FormulaNode): readonly string[] {
  const reads = new Set<string>()
  const visit = (current: FormulaNode): void => {
    if (current.kind === "property") reads.add(current.propertyId)
    for (const child of formulaChildren(current)) visit(child)
  }

  visit(node)
  return [...reads]
}

export function formulaChildren(node: FormulaNode): readonly FormulaNode[] {
  switch (node.kind) {
    case "property":
    case "value":
    case "none":
      return []
    case "math":
    case "divide":
    case "compare":
      return [node.left, node.right]
    case "or":
      return [node.value, node.otherwise]
    case "all":
    case "any":
      return node.items
    case "when":
      return [node.condition, node.value, node.otherwise]
    default:
      return [node.value]
  }
}

/** A value no number or decimal holds, wherever in the formula it comes up. */
class Overflow extends Error {}

function overflowOf(path: string): Error {
  const message = `Computed property '${path}' overflows: its value is too large to store.`
  return withFailureMessage(new OntologyValidationError(`[Sixb] ${message}`), message)
}

function stored(value: Value | undefined): JsonValue {
  if (value === undefined) return null
  // Minus zero is stored as zero: it would read as another value than the one just written.
  if (typeof value === "number") return value === 0 ? 0 : value
  if (!isScaled(value)) return value

  try {
    return formatDecimal(value)
  } catch {
    throw new Overflow()
  }
}

/** Checked at each step: one that isn't exact would give a wrong value, not a large one. */
function exact(value: number, integer: boolean): number {
  if (integer ? Number.isSafeInteger(value) : Number.isFinite(value)) return value
  throw new Overflow()
}

function compile(node: FormulaNode): Evaluate {
  switch (node.kind) {
    case "property":
      return compileProperty(node.propertyId, node.type)

    case "value": {
      const value = node.type === "decimal" ? parseDecimal(node.value) : node.value
      return () => value
    }

    case "none":
      return () => undefined

    case "math": {
      const [left, right] = [compile(node.left), compile(node.right)]
      const operation = MATH[node.op]
      const integer = node.integer === true
      return (properties) => {
        const a = left(properties)
        const b = right(properties)
        if (typeof a === "number" && typeof b === "number") {
          if (integer && !(Number.isInteger(a) && Number.isInteger(b))) return undefined
          return exact(operation.numbers(a, b), integer)
        }
        if (isScaled(a) && isScaled(b)) return operation.decimals(a, b)
        return undefined
      }
    }

    case "divide": {
      const [left, right] = [compile(node.left), compile(node.right)]
      const digits = node.digits ?? 0
      return (properties) => {
        const a = left(properties)
        const b = right(properties)
        if (typeof a === "number" && typeof b === "number") {
          return b === 0 ? undefined : exact(a / b, false)
        }
        if (isScaled(a) && isScaled(b)) {
          return b.unscaled === 0n ? undefined : divideDecimals(a, b, digits)
        }
        return undefined
      }
    }

    case "round": {
      const value = compile(node.value)
      return (properties) => round(value(properties), node.digits)
    }

    case "toDecimal": {
      const value = compile(node.value)
      return (properties) => {
        const number = value(properties)
        return Number.isInteger(number) ? decimalFromNumber(number as number) : undefined
      }
    }

    case "or": {
      const [value, otherwise] = [compile(node.value), compile(node.otherwise)]
      return (properties) => value(properties) ?? otherwise(properties)
    }

    case "compare":
      return compileComparison(node.op, node.left, node.right)

    case "isPresent": {
      const value = compile(node.value)
      return (properties) => value(properties) !== undefined
    }

    case "isMissing": {
      const value = compile(node.value)
      return (properties) => value(properties) === undefined
    }

    case "all": {
      const items = node.items.map(compile)
      return (properties) => items.every((item) => item(properties) === true)
    }

    case "any": {
      const items = node.items.map(compile)
      return (properties) => items.some((item) => item(properties) === true)
    }

    case "not": {
      const value = compile(node.value)
      return (properties) => value(properties) !== true
    }

    case "when": {
      const condition = compile(node.condition)
      const [then, otherwise] = [compile(node.value), compile(node.otherwise)]
      return (properties) =>
        condition(properties) === true ? then(properties) : otherwise(properties)
    }
  }
}

/**
 * A value that isn't what the formula reads counts as missing. A commit refuses such a value right
 * after, against its own schema; a projection's rows may hold one until it runs again.
 */
function compileProperty(propertyId: string, type: FormulaValueType): Evaluate {
  switch (type) {
    case "any":
      return (properties) => properties[propertyId] ?? undefined
    case "decimal":
      return (properties) => parseDecimal(properties[propertyId])
    case "number":
    case "boolean":
      return (properties) => {
        const value = properties[propertyId]
        return typeof value === type ? value : undefined
      }
    case "text":
    case "date":
    case "timestamp":
      return (properties) => {
        const value = properties[propertyId]
        return typeof value === "string" ? value : undefined
      }
  }
}

/** Comparisons with a missing value are false, but for `notEq`, as in every Sixb condition. */
function compileComparison(
  op: FormulaComparison,
  leftNode: FormulaNode,
  rightNode: FormulaNode
): Evaluate {
  const [left, right] = [compile(leftNode), compile(rightNode)]
  const instants = [leftNode, rightNode].some((node) => {
    const type = valueTypeOfNode(node)
    return type === "date" || type === "timestamp"
  })
  const accepts = COMPARISONS[op]

  return (properties) => {
    const a = left(properties)
    const b = right(properties)
    if (a === undefined || b === undefined) return op === "notEq"

    const order = instants ? compareInstants(a, b) : compareValues(a, b)
    return order === undefined ? op === "notEq" : accepts(order)
  }
}

const COMPARISONS: Record<FormulaComparison, (order: number) => boolean> = {
  eq: (order) => order === 0,
  notEq: (order) => order !== 0,
  gt: (order) => order > 0,
  gte: (order) => order >= 0,
  lt: (order) => order < 0,
  lte: (order) => order <= 0,
}

const MATH = {
  plus: { numbers: (a: number, b: number) => a + b, decimals: addDecimals },
  minus: { numbers: (a: number, b: number) => a - b, decimals: subtractDecimals },
  times: { numbers: (a: number, b: number) => a * b, decimals: multiplyDecimals },
} as const

/** Below zero, zero, above zero; `undefined` for two values that don't compare. */
function compareValues(a: Value, b: Value): number | undefined {
  if (isScaled(a) && isScaled(b)) return compareScaledDecimals(a, b)
  if (typeof a === "number" && typeof b === "number") return a === b ? 0 : a < b ? -1 : 1
  if (typeof a !== typeof b) return undefined
  return a === b ? 0 : 1
}

function compareInstants(a: Value, b: Value): number | undefined {
  const order = Date.parse(String(a)) - Date.parse(String(b))
  return Number.isNaN(order) ? undefined : order
}

/** Doubles round as they print, so 1.005 gives 1.01 and not the 1 its binary value would. */
function round(value: Value | undefined, digits: number): Value | undefined {
  if (value === undefined) return undefined
  if (isScaled(value)) return roundDecimal(value, digits)
  if (typeof value !== "number" || Number.isInteger(value) || !Number.isFinite(value)) return value

  return Number(formatDecimal(roundDecimal(decimalFromNumber(value), digits)))
}

function isScaled(value: Value | undefined): value is ScaledDecimal {
  return typeof value === "object" && value !== null && "unscaled" in value
}

function valueTypeOfNode(node: FormulaNode): FormulaValueType {
  switch (node.kind) {
    case "property":
    case "value":
      return node.type
    case "none":
      return "any"
    case "math":
    case "divide":
      return valueTypeOfNode(node.left)
    case "round":
    case "or":
      return valueTypeOfNode(node.value)
    case "toDecimal":
      return "decimal"
    case "when":
      return valueTypeOfNode(node.value.kind === "none" ? node.otherwise : node.value)
    default:
      return "boolean"
  }
}
