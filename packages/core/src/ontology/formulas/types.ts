import type { DecimalValue } from "../decimal"
import type { InferSchema } from "../inference"
import type { EnumSchema, Property, Schema } from "../types"

// ── What a formula is, once defined ─────────────────────────

/**
 * How a formula reads and compares a value: integers and doubles are both numbers, and a string,
 * a uuid or a string enum is text. `any` is a value only checked for presence.
 */
export type FormulaValueType =
  | "number"
  | "decimal"
  | "text"
  | "boolean"
  | "date"
  | "timestamp"
  | "any"

/**
 * A formula as plain data. It names the facts it reads and how, so it is evaluated, compared
 * between two deploys and explained without the code that built it.
 */
export type FormulaNode =
  | { readonly kind: "property"; readonly propertyId: string; readonly type: FormulaValueType }
  | {
      readonly kind: "value"
      readonly type: Exclude<FormulaValueType, "any">
      readonly value: string | number | boolean
    }
  /** No value: the `null` branch of a `when`. */
  | { readonly kind: "none" }
  | {
      readonly kind: "math"
      readonly op: "plus" | "minus" | "times"
      readonly left: FormulaNode
      readonly right: FormulaNode
      /** Set between integers, whose result has to be one a number holds exactly. */
      readonly integer?: true
    }
  | {
      readonly kind: "divide"
      readonly left: FormulaNode
      readonly right: FormulaNode
      /** Set for decimals, whose quotient has to be rounded to be exact. */
      readonly digits?: number
    }
  | { readonly kind: "round"; readonly value: FormulaNode; readonly digits: number }
  | { readonly kind: "toDecimal"; readonly value: FormulaNode }
  | { readonly kind: "or"; readonly value: FormulaNode; readonly otherwise: FormulaNode }
  | {
      readonly kind: "compare"
      readonly op: FormulaComparison
      readonly left: FormulaNode
      readonly right: FormulaNode
    }
  | { readonly kind: "isPresent" | "isMissing"; readonly value: FormulaNode }
  | { readonly kind: "all" | "any"; readonly items: readonly FormulaNode[] }
  | { readonly kind: "not"; readonly value: FormulaNode }
  | {
      readonly kind: "when"
      readonly condition: FormulaNode
      readonly value: FormulaNode
      readonly otherwise: FormulaNode
    }

/** Named as in schedule and workflow conditions. */
export type FormulaComparison = "eq" | "notEq" | "gt" | "gte" | "lt" | "lte"

// ── What `computed: ({ p, … }) => …` works with ─────────────

type NumberSchema = "integer" | "double"
type NumericSchema = NumberSchema | "decimal"
type InstantSchema = "date" | "timestamp"
type TextSchema = "string" | "uuid" | TextEnumSchema
type TextEnumSchema = Extract<EnumSchema, { valueType: "string" }>

/** The schemas a computed property may have. */
export type FormulaSchema = NumericSchema | InstantSchema | TextSchema | "boolean"

/** A value a formula may be missing: the property it reads is empty, or it divides by zero. */
type Or<A extends boolean, B extends boolean> = true extends A | B ? true : false

/** What every formula answers, the value of a list, an object or a reference included. */
export interface PresenceFormula {
  readonly node: FormulaNode
  isPresent(): Formula<"boolean", false>
  isMissing(): Formula<"boolean", false>
}

interface ValueFormula<S extends FormulaSchema, M extends boolean> extends PresenceFormula {
  readonly schema: S
  /** Whether it may have no value. A formula that does stores `null`. */
  readonly missing: M

  /** This value, or `other` when there is none. */
  or<const T extends FormulaOperand>(other: T): Fallback<S, M, T>

  /** `false` when either value is missing. */
  eq(other: Comparable<S>): Formula<"boolean", false>
  /** `true` when either value is missing. */
  notEq(other: Comparable<S>): Formula<"boolean", false>
}

/** Comparisons are `false` when either value is missing. */
interface OrderedFormula<S extends FormulaSchema> {
  gt(other: Comparable<S>): Formula<"boolean", false>
  gte(other: Comparable<S>): Formula<"boolean", false>
  lt(other: Comparable<S>): Formula<"boolean", false>
  lte(other: Comparable<S>): Formula<"boolean", false>
}

/**
 * Arithmetic. A result is missing when one of its values is: give an optional one a default with
 * `or`. Integers and doubles mix; decimals only with decimals.
 */
interface NumericFormula<S extends NumericSchema, M extends boolean>
  extends ValueFormula<S, M>,
    OrderedFormula<S> {
  plus<const T extends NumericOperand<S>>(other: T): MathResult<S, M, T>
  minus<const T extends NumericOperand<S>>(other: T): MathResult<S, M, T>
  times<const T extends NumericOperand<S>>(other: T): MathResult<S, M, T>
  /** Rounded to `digits` decimals, halves away from zero. */
  round(digits: number): Formula<S, M>
}

interface NumberFormula<S extends NumberSchema, M extends boolean> extends NumericFormula<S, M> {
  /** Missing when it divides by zero. */
  dividedBy<const T extends NumericOperand<S>>(other: T): Quotient<"double", M, T>
}

interface IntegerFormula<M extends boolean> extends NumberFormula<"integer", M> {
  /** The same value as an exact decimal, to use with other decimals. */
  toDecimal(): Formula<"decimal", M>
}

interface DecimalFormula<M extends boolean> extends NumericFormula<"decimal", M> {
  /** Rounded to `digits` decimals, halves away from zero. Missing when it divides by zero. */
  dividedBy<const T extends NumericOperand<"decimal">>(
    other: T,
    digits: number
  ): Quotient<"decimal", M, T>
}

interface InstantFormula<S extends InstantSchema, M extends boolean>
  extends ValueFormula<S, M>,
    OrderedFormula<S> {}

/** A value computed from an object's properties, with the operations its schema allows. */
export type Formula<
  S extends FormulaSchema = FormulaSchema,
  M extends boolean = boolean,
> = S extends "integer"
  ? IntegerFormula<M>
  : S extends "double"
    ? NumberFormula<S, M>
    : S extends "decimal"
      ? DecimalFormula<M>
      : S extends InstantSchema
        ? InstantFormula<S, M>
        : ValueFormula<S, M>

/** Any formula with a value, whatever it can do. */
export type AnyFormula = {
  readonly node: FormulaNode
  readonly schema: FormulaSchema
  readonly missing: boolean
}

type FormulaOf<S extends FormulaSchema> = {
  readonly node: FormulaNode
  readonly schema: S
  readonly missing: boolean
}

/** A yes/no value: a comparison, or a boolean property, which counts as no when missing. */
export type FormulaCondition = FormulaOf<"boolean">

type FormulaLiteral = string | number | boolean
type FormulaOperand = AnyFormula | FormulaLiteral

type NumericOperand<S extends NumericSchema> = S extends "decimal"
  ? FormulaOf<"decimal"> | DecimalValue
  : FormulaOf<NumberSchema> | number

type Comparable<S extends FormulaSchema> = S extends NumberSchema
  ? FormulaOf<NumberSchema> | number
  : S extends TextSchema
    ? FormulaOf<TextSchema> | InferSchema<S>
    : FormulaOf<S> | LiteralOf<S>

/**
 * The literals a formula takes as a value of the schema. A date is text: `new Date()` would be the
 * time the code loaded, not the one it runs.
 */
type LiteralOf<S extends FormulaSchema> = S extends InstantSchema ? string : InferSchema<S>

/** What a call that can't work returns: nothing accepts it, and its type says why. */
interface InvalidFormula<TReason extends string> {
  readonly invalidFormula: TReason
}

type MathResult<S extends NumericSchema, M extends boolean, T> = Formula<
  S extends "decimal" ? "decimal" : NumberResult<S, OperandSchema<T>>,
  Or<M, OperandMissing<T>>
>

type NumberResult<A, B> = A extends "integer"
  ? B extends "integer"
    ? "integer"
    : "double"
  : "double"

/** Dividing by a number written in the formula can't be missing: it isn't zero. */
type Quotient<S extends NumericSchema, M extends boolean, T> = Formula<
  S,
  T extends AnyFormula ? true : M
>

type OperandMissing<T> = T extends { readonly missing: infer M extends boolean }
  ? M
  : T extends null
    ? true
    : false

/** The schema of a literal on its own. Text that reads as a number is refused: it is a decimal. */
type OperandSchema<T> = T extends { readonly schema: infer S extends FormulaSchema }
  ? S
  : T extends number
    ? `${T}` extends `${bigint}`
      ? "integer"
      : "double"
    : T extends boolean
      ? "boolean"
      : T extends DecimalValue
        ? "decimal"
        : T extends string
          ? T extends `${number}`
            ? never
            : { type: "enum"; valueType: "string"; values: T[] }
          : never

/** The one schema that accepts the values of both, or `never`. */
type MergedSchema<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? A
    : MergeDifferent<A, B>
  : MergeDifferent<A, B>

type MergeDifferent<A, B> = [A | B] extends [NumberSchema]
  ? "double"
  : [A | B] extends [TextSchema]
    ? A extends TextEnumSchema
      ? B extends TextEnumSchema
        ? {
            type: "enum"
            valueType: "string"
            values: (A["values"][number] | B["values"][number])[]
          }
        : "string"
      : "string"
    : never

/** The schema of two alternatives. A literal takes the other's schema when it fits it. */
type EitherSchema<A, B> = [A] extends [null]
  ? OperandSchema<B>
  : [B] extends [null]
    ? OperandSchema<A>
    : A extends AnyFormula
      ? B extends AnyFormula
        ? MergedSchema<A["schema"], B["schema"]>
        : B extends LiteralOf<A["schema"]>
          ? A["schema"]
          : MergedSchema<A["schema"], OperandSchema<B>>
      : B extends AnyFormula
        ? A extends LiteralOf<B["schema"]>
          ? B["schema"]
          : MergedSchema<OperandSchema<A>, B["schema"]>
        : MergedSchema<OperandSchema<A>, OperandSchema<B>>

type EitherFormula<S, M extends boolean> = [S] extends [never]
  ? InvalidFormula<"These two values have no schema in common.">
  : S extends FormulaSchema
    ? Formula<S, M>
    : never

type Fallback<S extends FormulaSchema, M extends boolean, T> = EitherFormula<
  EitherSchema<FormulaOf<S>, T>,
  true extends M ? OperandMissing<T> : false
>

// ── The definition context ──────────────────────────────────

/**
 * The schema a formula reads a property's values with, or `never` when it can't use them. An enum
 * is told by its values: `stringEnum(…)` is typed as an enum of either kind, one holding `never`.
 */
type ReadSchema<S extends Schema> = S extends EnumSchema
  ? EnumReadSchema<S["values"][number]>
  : S extends FormulaSchema
    ? S
    : S extends { type: "valueTypeRef"; _resolved: infer R extends Schema }
      ? ReadSchema<R>
      : never

type EnumReadSchema<V> = [V] extends [never]
  ? never
  : [V] extends [number]
    ? "integer"
    : { type: "enum"; valueType: "string"; values: Extract<V, string>[] }

type MayBeMissing<P extends Property> = P extends { required: true }
  ? P extends { nullable: true }
    ? true
    : false
  : true

type PropertyFormula<P extends Property> = [ReadSchema<P["schema"]>] extends [never]
  ? PresenceFormula
  : Formula<ReadSchema<P["schema"]>, MayBeMissing<P>>

/** Each property a formula may read, by id: every one but telemetry. */
export type PropertyFormulas<TProperties extends readonly Property[]> = {
  readonly [P in TProperties[number] as P extends { mode: "telemetry" }
    ? never
    : P["id"]]: PropertyFormula<P>
}

export interface FormulaContext<TProperties extends readonly Property[]> {
  /** The object's properties, inherited ones included. */
  readonly p: PropertyFormulas<TProperties>

  /** Whether every condition holds. */
  all(...conditions: [FormulaCondition, ...FormulaCondition[]]): Formula<"boolean", false>
  /** Whether one condition holds. */
  any(...conditions: [FormulaCondition, ...FormulaCondition[]]): Formula<"boolean", false>
  not(condition: FormulaCondition): Formula<"boolean", false>

  /** `then` when the condition holds, `otherwise` when it doesn't; `null` for no value. */
  when<const TThen extends FormulaOperand | null, const TOtherwise extends FormulaOperand | null>(
    condition: FormulaCondition,
    then: TThen,
    otherwise: TOtherwise
  ): EitherFormula<
    EitherSchema<TThen, TOtherwise>,
    Or<OperandMissing<TThen>, OperandMissing<TOtherwise>>
  >
}
