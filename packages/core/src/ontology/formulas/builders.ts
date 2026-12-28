import { markingIdsFrom } from "../../security/builders"
import type { MarkingDefinition } from "../../security/types"
import type { PropertyResult } from "../builders"
import { OntologyValidationError } from "../errors"
import type { Property, PropertyQueryMetadata, ValueType } from "../types"
import type { QuantitativeTypeId } from "../units"
import { assertNoBranch } from "./branches"
import { formulaChildren } from "./evaluate"
import type {
  AnyFormula,
  FormulaComparison,
  FormulaContext,
  FormulaNode,
  FormulaSchema,
  FormulaValueType,
} from "./types"
import {
  assertCondition,
  compareType,
  divideType,
  eitherType,
  FormulaError,
  type FormulaType,
  literalNode,
  literalSchema,
  mathType,
  oneOf,
  propertyMayBeMissing,
  readSchema,
  roundType,
  toDecimalType,
  type TypedNode,
  valueTypeOf,
} from "./typing"

const MAX_DIGITS = 100

// ── computed() ──────────────────────────────────────────────

/** What a computed property may set: its value, its type and whether it has one follow from its formula. */
type ComputedPropertyOptions = {
  name?: string
  description?: string
  semanticType?: QuantitativeTypeId
  query?: PropertyQueryMetadata
  /** Required when the formula reads a marked property: the markings of every one it reads. */
  markings?: readonly MarkingDefinition[]
}

/**
 * A property whose value its formula gives. Every object holds one: `null` when the formula has no
 * value, which only a formula that may be missing one allows.
 */
export type ComputedProperty<
  TId extends string,
  TSchema extends FormulaSchema,
  TMissing extends boolean,
  TOptions extends ComputedPropertyOptions,
> = PropertyResult<
  TId,
  TSchema,
  TOptions & { required: true } & (true extends TMissing
      ? { nullable: true }
      : { nullable?: never })
> & { computed: FormulaNode }

type FormulaWith<TSchema extends FormulaSchema, TMissing extends boolean> = {
  readonly node: FormulaNode
  readonly schema: TSchema
  readonly missing: TMissing
}

/**
 * A property computed from the others of its object, in `defineObjectType`'s `computed`.
 *
 * ```ts
 * computed: ({ p }) => [
 *   computed("amount", p.quantity.times(p.unitPrice).round(2), {
 *     query: { searchable: true, sortable: true },
 *   }),
 * ]
 * ```
 */
export function computed<
  const TId extends string,
  TSchema extends FormulaSchema,
  TMissing extends boolean,
  const TOptions extends ComputedPropertyOptions = Record<never, never>,
>(
  id: TId,
  formula: FormulaWith<TSchema, TMissing>,
  options?: TOptions
): ComputedProperty<TId, TSchema, TMissing, TOptions>
export function computed(
  id: string,
  formula: AnyFormula,
  options: ComputedPropertyOptions = {}
): Property & { computed: FormulaNode } {
  if (!(formula instanceof FormulaValue) || formula.schema === null) {
    throw new FormulaError(
      `computed("${id}", …) takes a formula with a value, such as p.quantity.times(p.unitPrice).`
    )
  }

  const { markings, ...rest } = options
  return {
    id,
    name: id,
    ...rest,
    schema: formula.schema,
    required: true,
    ...(formula.missing ? { nullable: true } : {}),
    computed: formula.node,
    ...(markings && markings.length > 0
      ? { markings: markingIdsFrom(markings, `Property '${id}' markings`) }
      : {}),
  }
}

/** The function `defineObjectType` takes as `computed`. */
export type ComputedPropertiesFunction = (
  // The builder types the context from the object's own properties.
  context: FormulaContext<readonly Property[]>
) => readonly Property[]

/**
 * Calls the `computed` function of an object type, once, and returns the properties it declares.
 * `properties` holds what the formulas may read, inherited ones included.
 */
export function buildComputedProperties(input: {
  readonly objectTypeId: string
  readonly properties: readonly Property[]
  /** The ids the type declares itself. An inherited one may be computed instead. */
  readonly ownPropertyIds: readonly string[]
  readonly build: ComputedPropertiesFunction
}): readonly Property[] {
  const { objectTypeId, properties, build } = input
  const parts: FormulaParts = { conditions: new Set(), reads: new Map() }

  let declared: readonly Property[]
  try {
    assertNoBranch(build)
    declared = build(formulaContext(properties, parts))
    assertDeclared(declared, parts)
    assertNewIds(declared, input.ownPropertyIds)
    assertKeepsMarkings(declared, properties, parts)
  } catch (error) {
    if (!(error instanceof FormulaError)) throw error
    throw new OntologyValidationError(
      `[Sixb] Computed properties of '${objectTypeId}': ${error.message}`,
      { cause: error }
    )
  }

  return declared
}

/** What the function built and read: all of it has to end up in the formulas it returns. */
interface FormulaParts {
  readonly conditions: Set<FormulaNode>
  /** Each read of `p.<id>`, with its id: two reads of one property are two parts. */
  readonly reads: Map<FormulaNode, string>
}

function assertDeclared(declared: readonly Property[], parts: FormulaParts): void {
  if (!Array.isArray(declared) || !declared.every((property) => property?.computed)) {
    throw new FormulaError(
      'the function returns the list of computed("<id>", <formula>) it declares.'
    )
  }

  // A branch in a function this one calls: `a && b` is `b` alone, so `a` is used nowhere.
  const used = new Set<FormulaNode>()
  const visit = (node: FormulaNode): void => {
    used.add(node)
    for (const child of formulaChildren(node)) visit(child)
  }
  for (const property of declared) visit(property.computed!)

  const read = [...parts.reads].find(([node]) => !used.has(node))
  const lost = read
    ? `p.${read[1]} is read and never used.`
    : [...parts.conditions].some((node) => !used.has(node))
      ? "a condition is written and never used."
      : undefined
  if (lost) {
    throw new FormulaError(
      `${lost} Combine conditions with all(...) or any(...), not && or ||, and choose between two ` +
        "values with when(...), not if or a ternary."
    )
  }
}

function assertNewIds(declared: readonly Property[], ownPropertyIds: readonly string[]): void {
  const taken = new Set(ownPropertyIds)
  for (const { id } of declared) {
    if (taken.has(id)) throw new FormulaError(`'${id}' is already a property of the type.`)
    taken.add(id)
  }
}

/**
 * A formula built on the one of a marked property tells of its value, though it may read no marked
 * property itself: it is inlined, here or through a `const`, and only its node says whose it was.
 * The markings of the properties a formula reads are checked at startup (`security/markings.ts`).
 */
function assertKeepsMarkings(
  declared: readonly Property[],
  properties: readonly Property[],
  parts: FormulaParts
): void {
  const byId = new Map(properties.map((property) => [property.id, property]))
  const marked = new Map<FormulaNode, Property[]>()
  const mark = (node: FormulaNode, property: Property | undefined) => {
    // A property read as it is carries its own markings, which startup checks.
    if (!property?.markings?.length || node.kind === "property") return
    marked.set(node, [...(marked.get(node) ?? []), property])
  }
  for (const [node, propertyId] of parts.reads) mark(node, byId.get(propertyId))
  for (const property of declared) mark(property.computed!, property)
  if (marked.size === 0) return

  for (const property of declared) {
    const visit = (node: FormulaNode): void => {
      for (const source of marked.get(node) ?? []) {
        const missing = source.markings!.filter((id) => !property.markings?.includes(id))
        if (missing.length === 0) continue

        const list = missing.map((markingId) => `'${markingId}'`).join(", ")
        throw new FormulaError(
          `'${property.id}' uses the formula of '${source.id}', which carries ${list}. ` +
            `Add markings: [${missing.join(", ")}] to '${property.id}'.`
        )
      }
      for (const child of formulaChildren(node)) visit(child)
    }
    visit(property.computed!)
  }
}

// ── The context ─────────────────────────────────────────────

const NO_VALUE_TYPES: ReadonlyMap<string, ValueType> = new Map()

function formulaContext(
  properties: readonly Property[],
  parts: FormulaParts
): FormulaContext<readonly Property[]> {
  const make = (typed: TypedNode) => new FormulaValue(typed, parts.conditions)
  const condition = (node: FormulaNode) => {
    parts.conditions.add(node)
    return make({ node, schema: "boolean", missing: false })
  }

  const combine =
    (kind: "all" | "any") =>
    (...items: readonly AnyFormula[]) => {
      if (items.length === 0) throw new FormulaError(`${kind} takes at least one condition.`)
      for (const item of items) assertCondition(kind, typedFormula(kind, item))
      return condition({ kind, items: items.map((item) => item.node) })
    }

  const context = {
    p: readableProperties(properties, parts, make),
    all: combine("all"),
    any: combine("any"),
    not(value: AnyFormula) {
      assertCondition("not", typedFormula("not", value))
      return condition({ kind: "not", value: value.node })
    },
    when(test: AnyFormula, then: unknown, otherwise: unknown) {
      assertCondition("when", typedFormula("when", test))
      const left = operand(then, besideOf(otherwise))
      const right = operand(otherwise, besideOf(then))
      const missing = left.missing || right.missing
      const node: FormulaNode = {
        kind: "when",
        condition: test.node,
        value: left.node,
        otherwise: right.node,
      }
      return make({ ...eitherType("when", left, right, missing), node })
    },
  }

  // Typed for each object type by `defineObjectType`; here every property is any property.
  return context as unknown as FormulaContext<readonly Property[]>
}

function readableProperties(
  properties: readonly Property[],
  parts: FormulaParts,
  make: (typed: TypedNode) => FormulaValue
): Record<string, FormulaValue> {
  const byId = new Map(properties.map((property) => [property.id, property]))

  // A null prototype: `p.constructor` is a property of the type, or an error.
  return new Proxy<Record<string, FormulaValue>>(Object.create(null), {
    get(_target, id) {
      if (typeof id !== "string") return undefined

      const typed = readProperty(id, byId.get(id))
      parts.reads.set(typed.node, id)
      return make(typed)
    },
  })
}

function readProperty(id: string, property: Property | undefined): TypedNode {
  if (!property) throw new FormulaError(`it reads p.${id}, which isn't a property of the type.`)
  if (property.mode === "telemetry") {
    throw new FormulaError(`it reads p.${id}, a telemetry property, which a formula can't read.`)
  }

  const missing = propertyMayBeMissing(property)
  const schema = readSchema(property.schema, NO_VALUE_TYPES)

  // An inherited computed property is read as its formula, so every formula reads facts only and
  // no order between them matters. Copied, since each read is a part of its own.
  const node: FormulaNode = property.computed
    ? { ...property.computed }
    : { kind: "property", propertyId: id, type: valueTypeOf(schema) }
  return { node, schema, missing, ...oneOf(property.schema, NO_VALUE_TYPES) }
}

// ── One value of a formula ──────────────────────────────────

/** Every operation, checked as it is called: the types only show those a schema allows. */
class FormulaValue {
  readonly node: FormulaNode
  readonly schema: FormulaSchema | null
  readonly missing: boolean
  readonly oneOf?: readonly number[]
  readonly #conditions: Set<FormulaNode>

  constructor(typed: TypedNode, conditions: Set<FormulaNode>) {
    this.node = typed.node
    this.schema = typed.schema
    this.missing = typed.missing
    if (typed.oneOf) this.oneOf = typed.oneOf
    this.#conditions = conditions
  }

  plus(other: unknown): FormulaValue {
    return this.#math("plus", other)
  }

  minus(other: unknown): FormulaValue {
    return this.#math("minus", other)
  }

  times(other: unknown): FormulaValue {
    return this.#math("times", other)
  }

  dividedBy(other: unknown, digits?: number): FormulaValue {
    const right = operand(other, valueTypeOf(this.schema))
    const type = divideType(this, right)
    const exact = type.schema === "decimal"
    if (exact) assertDigits("dividedBy", digits)
    else if (digits !== undefined) {
      throw new FormulaError("dividedBy takes digits for decimals only: round the result instead.")
    }

    return this.#make(
      { kind: "divide", left: this.node, right: right.node, ...(exact ? { digits } : {}) },
      type
    )
  }

  round(digits: number): FormulaValue {
    assertDigits("round", digits)
    return this.#make({ kind: "round", value: this.node, digits }, roundType(this))
  }

  toDecimal(): FormulaValue {
    return this.#make({ kind: "toDecimal", value: this.node }, toDecimalType(this))
  }

  or(other: unknown): FormulaValue {
    const right = operand(other, valueTypeOf(this.schema))
    const type = eitherType("or", this, right, this.missing && right.missing)
    return this.#make({ kind: "or", value: this.node, otherwise: right.node }, type)
  }

  eq(other: unknown): FormulaValue {
    return this.#compare("eq", other)
  }

  notEq(other: unknown): FormulaValue {
    return this.#compare("notEq", other)
  }

  gt(other: unknown): FormulaValue {
    return this.#compare("gt", other)
  }

  gte(other: unknown): FormulaValue {
    return this.#compare("gte", other)
  }

  lt(other: unknown): FormulaValue {
    return this.#compare("lt", other)
  }

  lte(other: unknown): FormulaValue {
    return this.#compare("lte", other)
  }

  isPresent(): FormulaValue {
    return this.#condition({ kind: "isPresent", value: this.node })
  }

  isMissing(): FormulaValue {
    return this.#condition({ kind: "isMissing", value: this.node })
  }

  #math(op: "plus" | "minus" | "times", other: unknown): FormulaValue {
    const right = operand(other, valueTypeOf(this.schema))
    const type = mathType(op, this, right)
    const integer = type.schema === "integer" ? { integer: true as const } : {}
    return this.#make({ kind: "math", op, left: this.node, right: right.node, ...integer }, type)
  }

  #compare(op: FormulaComparison, other: unknown): FormulaValue {
    const right = operand(other, valueTypeOf(this.schema))
    compareType(op, this, right)
    return this.#condition({ kind: "compare", op, left: this.node, right: right.node })
  }

  #condition(node: FormulaNode): FormulaValue {
    this.#conditions.add(node)
    return this.#make(node, { schema: "boolean", missing: false })
  }

  #make(node: FormulaNode, type: FormulaType): FormulaValue {
    return new FormulaValue({ ...type, node }, this.#conditions)
  }
}

function operand(value: unknown, beside: FormulaValueType | undefined): TypedNode {
  if (value instanceof FormulaValue) return value
  if (value === null) return { node: { kind: "none" }, schema: null, missing: true }

  const node = literalNode(value, beside)
  return { node, schema: literalSchema(node), missing: false }
}

/** How a literal reads, by the formula in the other branch of a `when`. */
function besideOf(value: unknown): FormulaValueType | undefined {
  return value instanceof FormulaValue ? valueTypeOf(value.schema) : undefined
}

function typedFormula(call: string, value: unknown): FormulaType {
  if (value instanceof FormulaValue) return value
  throw new FormulaError(`${call} takes conditions, such as p.amount.gt(100).`)
}

function assertDigits(call: string, digits: unknown): void {
  if (Number.isInteger(digits) && Number(digits) >= 0 && Number(digits) <= MAX_DIGITS) return
  throw new FormulaError(`${call} takes a number of decimals between 0 and ${MAX_DIGITS}.`)
}
