import type {
  ArraySchema,
  ComplexSchema,
  EnumSchema,
  MapSchema,
  ObjectFieldSchema,
  ObjectSchema,
  PrimitiveSchema,
  Property,
  Schema,
  ValueType,
  ValueTypeRefSchema,
} from ".."
import type { FileRef } from "../../blob-storage"
import type { ArtifactRef } from "../artifact-ref"
import type { DecimalValue } from "../decimal"
import type { GroupRef } from "../group-ref"
import type { RegisteredValueTypes } from "../registered"
import type { ComputedPropertyDefinition } from "../types"
import type { QuantitativeTypeId, UnitsOf } from "../units"
import type { UserRef } from "../user-ref"

type Simplify<T> = { [K in keyof T]: T[K] } & {}

/**
 * Look up a referenced value type by `id` from the value-type tuple passed
 * into the inference utilities — the generated registry unless a caller passes
 * its own tuple.
 */
type ResolveValueType<
  TValueTypes extends readonly ValueType[],
  TValueTypeId extends string,
> = Extract<TValueTypes[number], { id: TValueTypeId }>

/**
 * Resolve `{ type: "valueTypeRef" }` recursively.
 *
 * Unknown references intentionally degrade to `unknown` so type-level callsites
 * can decide how strict they want to be. The `[never]` guard is what keeps that
 * promise: an unresolved lookup is `never`, and a distributive check over `never`
 * would yield `never` — a value assignable to everything.
 */
type InferValueTypeRef<TValueTypeId extends string, TValueTypes extends readonly ValueType[]> =
  ResolveValueType<TValueTypes, TValueTypeId> extends infer TValueType
    ? [TValueType] extends [never]
      ? unknown
      : TValueType extends ValueType
        ? InferSchema<TValueType["schema"], TValueTypes>
        : unknown
    : unknown

type RequiredFieldIds<TFields extends Record<string, ObjectFieldSchema>> = {
  [K in keyof TFields]-?: TFields[K]["required"] extends true ? K : never
}[keyof TFields]

type OptionalFieldIds<TFields extends Record<string, ObjectFieldSchema>> = Exclude<
  keyof TFields,
  RequiredFieldIds<TFields>
>

type InferObjectFieldValue<
  TObjectField extends ObjectFieldSchema,
  TValueTypes extends readonly ValueType[],
> = TObjectField["nullable"] extends true
  ? InferSchema<TObjectField["schema"], TValueTypes> | null
  : InferSchema<TObjectField["schema"], TValueTypes>

type InferObjectFields<
  TFields extends Record<string, ObjectFieldSchema>,
  TValueTypes extends readonly ValueType[],
> = Simplify<
  {
    [K in RequiredFieldIds<TFields>]: InferObjectFieldValue<TFields[K], TValueTypes>
  } & {
    [K in OptionalFieldIds<TFields>]?: InferObjectFieldValue<TFields[K], TValueTypes>
  }
>

interface PrimitiveSchemaValueMap {
  fileRef: FileRef
  userRef: UserRef
  groupRef: GroupRef
  artifactRef: ArtifactRef
  string: string
  uuid: string
  boolean: boolean
  integer: number
  double: number
  decimal: DecimalValue
  date: Date | string
  timestamp: Date | string
}

type InferComplexSchema<
  TSchema extends ComplexSchema,
  TValueTypes extends readonly ValueType[],
> = TSchema extends EnumSchema
  ? TSchema["values"][number]
  : TSchema extends ArraySchema
    ? InferSchema<TSchema["items"], TValueTypes>[]
    : TSchema extends MapSchema
      ? Record<string, InferSchema<TSchema["valueSchema"], TValueTypes>>
      : TSchema extends ObjectSchema
        ? InferObjectFields<TSchema["properties"], TValueTypes>
        : never

type InferValueTypeRefSchema<
  TSchema extends ValueTypeRefSchema,
  TValueTypes extends readonly ValueType[],
> = TSchema extends { _resolved: infer TResolved extends Schema }
  ? InferSchema<TResolved, TValueTypes>
  : InferValueTypeRef<TSchema["valueTypeId"], TValueTypes>

/**
 * Convert ontology schema definitions into runtime value types.
 *
 * This is the core typing bridge used by the future object SDK APIs.
 *
 * A schema typed as the whole `Schema` union (a helper returning `Schema`, say) infers `unknown`:
 * its array, map and object children are `Schema` again, so inferring it never terminates.
 */
export type InferSchema<
  TSchema extends Schema,
  TValueTypes extends readonly ValueType[] = RegisteredValueTypes,
> = Schema extends TSchema
  ? unknown
  : TSchema extends PrimitiveSchema
    ? PrimitiveSchemaValueMap[TSchema]
    : TSchema extends ComplexSchema
      ? InferComplexSchema<TSchema, TValueTypes>
      : TSchema extends ValueTypeRefSchema
        ? InferValueTypeRefSchema<TSchema, TValueTypes>
        : never

/** Property-level value inference with nullable support. */
export type InferPropertyValue<
  TProperty extends Pick<Property, "schema" | "nullable">,
  TValueTypes extends readonly ValueType[] = RegisteredValueTypes,
> = TProperty["nullable"] extends true
  ? InferSchema<TProperty["schema"], TValueTypes> | null
  : InferSchema<TProperty["schema"], TValueTypes>

/**
 * A registered value type wins over the semantic type carried on the ref, as it does at runtime:
 * the registry keeps an explicit value type and only auto-registers the ref's copy when none
 * exists. `valueTypeRef(VT)` carries `_semanticType` so a value type that is not registered
 * (defined outside `ontology/`) still constrains units.
 */
type InferPropertySemanticTypeFromValueTypeRef<
  TProperty extends Pick<Property, "schema">,
  TValueTypes extends readonly ValueType[],
> = TProperty["schema"] extends {
  type: "valueTypeRef"
  valueTypeId: infer TValueTypeId extends string
}
  ? [ResolveValueType<TValueTypes, TValueTypeId>] extends [never]
    ? TProperty["schema"] extends { _semanticType: infer TSemanticType extends QuantitativeTypeId }
      ? TSemanticType
      : never
    : ResolveValueType<TValueTypes, TValueTypeId> extends {
          semanticType: infer TSemanticType extends QuantitativeTypeId
        }
      ? TSemanticType
      : never
  : never

export type InferPropertySemanticType<
  TProperty extends Pick<Property, "schema" | "semanticType">,
  TValueTypes extends readonly ValueType[] = RegisteredValueTypes,
> = TProperty["semanticType"] extends QuantitativeTypeId
  ? TProperty["semanticType"]
  : InferPropertySemanticTypeFromValueTypeRef<TProperty, TValueTypes>

/**
 * Resolve the valid unit-id union for a property.
 *
 * Semantic type can come either directly from the property or indirectly from
 * a referenced value type.
 * Guard `never` explicitly: UnitsOf<never> is keyof never (string | number | symbol).
 */
export type InferPropertyUnit<
  TProperty extends Pick<Property, "schema" | "semanticType">,
  TValueTypes extends readonly ValueType[] = RegisteredValueTypes,
> =
  InferPropertySemanticType<TProperty, TValueTypes> extends infer TSemanticType extends
    QuantitativeTypeId
    ? [TSemanticType] extends [never]
      ? never
      : UnitsOf<TSemanticType>
    : never

export type InferObjectProperties<
  TObjectType extends { properties: readonly Property[] },
  TValueTypes extends readonly ValueType[] = RegisteredValueTypes,
> =
  // Object types whose property ids are not statically known (the broad
  // `ObjectTypeWithPropertyTokens` base, e.g. as a generic constraint or
  // after an unresolved link traversal) get an untyped property bag —
  // instantiating the mapped type over the broad `Property` union overflows
  // TypeScript's recursion limits.
  string extends TObjectType["properties"][number]["id"]
    ? Record<string, unknown>
    : // Iterates over the property union directly (via `as TProp["id"]`
      // remapping) so that `TProp` is already resolved — avoids repeated
      // `Extract` lookups per key, which cause TS2589 when consumers relate
      // these types in deep contexts such as `rows.map(...)` callbacks.
      Simplify<
        {
          [
            TProp in TObjectType["properties"][number] as TProp extends { required: true }
              ? TProp["id"]
              : never
          ]: InferPropertyValue<TProp, TValueTypes>
        } & {
          [
            TProp in TObjectType["properties"][number] as TProp extends { required: true }
              ? never
              : TProp["id"]
          ]?: InferPropertyValue<TProp, TValueTypes>
        }
      >

/** The ids of an object type's computed properties; `never` for a type without any. */
type ComputedPropertyIds<TProperty extends Property> = Extract<
  TProperty,
  ComputedPropertyDefinition
>["id"]

/** `TProperties`, refusing the computed ones by name: a spread object still carries them. */
export type WithoutComputed<TProperties, TProperty extends Property> = [
  ComputedPropertyIds<TProperty>,
] extends [never]
  ? TProperties
  : TProperties & { readonly [Id in ComputedPropertyIds<TProperty>]?: never }

/** Property values as a write gives them: a computed property is its formula's. */
export type InferObjectWriteProperties<
  TObjectType extends { properties: readonly Property[] },
  TValueTypes extends readonly ValueType[] = RegisteredValueTypes,
> = WithoutComputed<
  InferObjectProperties<
    { properties: Exclude<TObjectType["properties"][number], ComputedPropertyDefinition>[] },
    TValueTypes
  >,
  TObjectType["properties"][number]
>

/**
 * Property values as a principal reads them. A marked property may be redacted, so it is optional
 * even when required; writes keep {@link InferObjectProperties}.
 */
export type InferObjectReadProperties<
  TObjectType extends { properties: readonly Property[] },
  TValueTypes extends readonly ValueType[] = RegisteredValueTypes,
> = string extends TObjectType["properties"][number]["id"]
  ? Record<string, unknown>
  : Simplify<
      {
        [
          TProp in TObjectType["properties"][number] as TProp extends { required: true }
            ? TProp extends { markings: readonly string[] }
              ? never
              : TProp["id"]
            : never
        ]: InferPropertyValue<TProp, TValueTypes>
      } & {
        [
          TProp in TObjectType["properties"][number] as TProp extends { required: true }
            ? TProp extends { markings: readonly string[] }
              ? TProp["id"]
              : never
            : TProp["id"]
        ]?: InferPropertyValue<TProp, TValueTypes>
      }
    >

/** Useful for APIs that should only accept telemetry-mode properties. */
export type InferTelemetryPropertyIds<TObjectType extends { properties: readonly Property[] }> =
  Extract<TObjectType["properties"][number], { mode: "telemetry" }>["id"]

/**
 * Batch telemetry properties record — all telemetry properties optional with typed values/units.
 *
 * Iterates over the extracted telemetry property union directly (via `as P["id"]` remapping)
 * so that `P` is already resolved — avoids repeated indexed access through the token map
 * which would cause TS2589 on object types with many telemetry properties. The semantic type is
 * resolved as for a single append, so a batch requires exactly the units `telemetry()` does.
 */
export type InferTelemetryBatchProperties<
  TObjectType extends { properties: readonly Property[] },
  TValueTypes extends readonly ValueType[] = RegisteredValueTypes,
> = {
  [P in Extract<TObjectType["properties"][number], { mode: "telemetry" }> as P["id"]]?: [
    InferPropertySemanticType<P, TValueTypes>,
  ] extends [never]
    ? InferPropertyValue<P, TValueTypes>
    : {
        value: InferPropertyValue<P, TValueTypes>
        unit: UnitsOf<InferPropertySemanticType<P, TValueTypes>>
      }
}
