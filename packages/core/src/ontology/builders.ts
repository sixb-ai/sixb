/**
 * Builder helpers for ontology modeling.
 *
 * These functions provide shorthand for constructing `ObjectType`, `ValueType`,
 * `Interface`, `Property`, `ObjectLink`, and `EnumSchema` values with sensible
 * defaults so you can focus on the semantics rather than boilerplate.
 *
 * ```ts
 * import { defineObjectType, prop, link, stringEnum } from "@sixb/core"
 *
 * const thermostat = defineObjectType({
 *   id: "thermostat",
 *   name: "Thermostat",
 *   properties: [
 *     prop("currentTemperature", "double", {
 *       name: "Current Temperature",
 *       semanticType: "Temperature",
 *       required: true,
 *     }),
 *     prop("mode", stringEnum(["off", "heat", "cool", "auto"])),
 *   ],
 *   links: [
 *     link.ref("controls", "hvacZone", { cardinality: "one" }),
 *   ],
 * })
 * ```
 */

import { markingIdsFrom } from "../security/builders"
import type { MarkingDefinition } from "../security/types"
import { buildComputedProperties, type ComputedPropertiesFunction } from "./formulas/builders"
import type { FormulaContext } from "./formulas/types"
import type { ObjectTypeWithPropertyTokens, ObjectTypeWithTokens } from "./tokens"
import { createLinkTokenMap, createPropertyTokenMap } from "./tokens"
import type {
  EnumSchema,
  Interface,
  LinkCardinality,
  ObjectLink,
  ObjectLinkTargetMetadata,
  ObjectType,
  ObjectVectorSearchProfile,
  Ontology,
  Property,
  PropertyMode,
  PropertyQueryMetadata,
  Schema,
  ValueType,
  ValueTypeRefSchema,
} from "./types"
import type { QuantitativeTypeId } from "./units"

type NameFromOptions<TId extends string, TOptions> = TOptions extends {
  name: infer TName extends string
}
  ? TName
  : TId

/**
 * Preserve literal option values when an option key is provided.
 *
 * Why this exists:
 * - `prop("x", "string", { required: true })` should keep `required` as literal `true`
 *   (not widen to `boolean`) so downstream inference can treat the field as required.
 */
type FieldFromOptions<TOptions, TKey extends string, TFallback> =
  TOptions extends Record<TKey, infer TValue>
    ? { [K in TKey]: TValue }
    : { [K in TKey]?: TFallback }

const selfLinkTargetObjectTypeId = "__sixb.self__"
type SelfLinkTargetObjectTypeId = typeof selfLinkTargetObjectTypeId

type NormalizeSelfLink<TObjectTypeId extends string, TLink> = TLink extends {
  targetObjectTypeId: SelfLinkTargetObjectTypeId
}
  ? Omit<TLink, "targetObjectTypeId"> & { targetObjectTypeId: TObjectTypeId }
  : TLink

type NormalizeSelfLinks<TObjectTypeId extends string, TLinks extends readonly ObjectLink[]> = {
  -readonly [K in keyof TLinks]: NormalizeSelfLink<TObjectTypeId, TLinks[K]>
}

// ── Extends type utilities ───────────────────────────────────

/**
 * Merge parent + child collections by id. Uses built-in `Exclude` on
 * the element union — no recursion, no "excessively deep" errors.
 */
type MergedCollection<
  TParent extends readonly { id: string }[],
  TChild extends readonly { id: string }[],
> = Array<Exclude<TParent[number], { id: TChild[number]["id"] }> | TChild[number]>

/**
 * Extract child's own collection, normalized as a mutable tuple. Falls back to [].
 */
type OwnCollection<TInput, TKey extends string, TItem> =
  TInput extends Record<TKey, infer T extends readonly TItem[]> ? [...T] : []

type OwnLinks<TInput> = TInput extends { id: infer TObjectTypeId extends string }
  ? TInput extends Record<"links", infer TLinks extends readonly ObjectLink[]>
    ? NormalizeSelfLinks<TObjectTypeId, TLinks>
    : []
  : []

/**
 * Merge two arrays by id: parent items first, child items override by id.
 */
function mergeById<T extends { id: string }>(parent: readonly T[], child: readonly T[]): T[] {
  const childIds = new Set(child.map((item) => item.id))
  const fromParent = parent.filter((item) => !childIds.has(item.id))
  return [...fromParent, ...child]
}

// ── Object Type ─────────────────────────────────────────────

type DefineObjectTypeBase = Omit<ObjectType, "properties" | "links" | "extends" | "parents">

/**
 * Structural constraint for the `extends` field.
 *
 * We require only the data needed for merge (id + collections), not the
 * full `ObjectTypeWithTokens<ObjectType>`. The latter requires
 * `LinkTokenMap<ObjectType>` with a `{ [id: string]: LinkToken }` index
 * signature, which is incompatible with the literal-keyed maps produced by
 * concrete `defineObjectType()` calls.
 */
type DefineObjectTypeInput = DefineObjectTypeBase & {
  extends?:
    | string
    | {
        readonly id: string
        readonly properties: readonly Property[]
        readonly links: readonly ObjectLink[]
      }
  parents?: readonly string[]
  properties?: readonly Property[]
  links?: readonly ObjectLink[]
}

/**
 * Normalize `parents` from readonly tuple to mutable `string[] | undefined`.
 */
type NormalizeParents<TInput> = TInput extends { parents: infer P extends readonly string[] }
  ? { parents: [...P] }
  : { parents?: undefined }

type DefineObjectTypeResult<TInput extends DefineObjectTypeInput> = Omit<
  TInput,
  "properties" | "links" | "extends" | "parents"
> &
  (TInput extends {
    extends: infer TParent extends {
      id: string
      properties: readonly Property[]
      links: readonly ObjectLink[]
    }
  }
    ? NormalizeParents<TInput> & {
        extends: TParent["id"]
        properties: MergedCollection<
          TParent["properties"],
          OwnCollection<TInput, "properties", Property>
        >
        links: MergedCollection<TParent["links"], OwnLinks<TInput>>
      }
    : TInput extends { extends: infer TParentId extends string }
      ? {
          extends: TParentId
          parents: string[]
          properties: OwnCollection<TInput, "properties", Property>
          links: OwnLinks<TInput>
        }
      : NormalizeParents<TInput> & {
          extends: undefined
          properties: OwnCollection<TInput, "properties", Property>
          links: OwnLinks<TInput>
        })

/** What the formulas of `computed` may read: the type's own properties and its parent's. */
type ReadableProperties<TParent, TProperties extends readonly Property[]> = TParent extends {
  readonly properties: infer TInherited extends readonly Property[]
}
  ? MergedCollection<TInherited, TProperties>
  : TProperties

/** The input with its computed properties declared among the others, after them. */
type WithComputedProperties<
  TInput extends DefineObjectTypeInput,
  TComputed extends readonly Property[],
> = [TComputed] extends [readonly []]
  ? TInput
  : Omit<TInput, "properties" | "computed"> & {
      readonly properties: [...OwnCollection<TInput, "properties", Property>, ...TComputed]
    }

type DefineObjectTypeWithTokensResult<TInput extends DefineObjectTypeInput> = ObjectTypeWithTokens<
  DefineObjectTypeResult<TInput>
>

/**
 * Define an object type with sensible defaults.
 *
 * `properties` and `links` default to `[]` so you can define
 * a bare object type with just `id` and `name`.
 *
 * `computed` declares the properties whose values follow from the others:
 *
 * ```ts
 * computed: ({ p }) => [computed("amount", p.quantity.times(p.unitPrice).round(2))]
 * ```
 */
export function defineObjectType<
  // Constrained on `properties` below alone: two constraints on one list would type a list that
  // starts with a spread as an array, which the tuple inferred for it refuses.
  const TInput extends Omit<DefineObjectTypeInput, "properties">,
  const TProperties extends readonly Property[] | readonly [] = readonly [],
  const TParent = undefined,
  const TComputed extends readonly Property[] | readonly [] = readonly [],
>(
  input: TInput & {
    readonly properties?: TProperties
    readonly extends?: TParent
    readonly computed?: (
      context: FormulaContext<ReadableProperties<TParent, TProperties>>
    ) => TComputed
  }
): DefineObjectTypeWithTokensResult<WithComputedProperties<TInput, TComputed>>
export function defineObjectType(
  input: DefineObjectTypeInput & { readonly computed?: ComputedPropertiesFunction }
): ObjectTypeWithTokens<ObjectType> {
  const ext = input.extends

  const ownProperties = withComputedProperties(input)
  const ownLinks = input.links
    ? input.links.map((link) => normalizeSelfLinkTarget(input.id, link))
    : []

  let extendsId: string | undefined
  let parentIds: string[] | undefined
  let properties: Property[]
  let links: ObjectLink[]

  if (typeof ext === "string") {
    // Pre-flattened: string extends — no merge, properties/links taken as-is
    extendsId = ext
    parentIds = [ext, ...(input.parents ?? []).filter((id) => id !== ext)]
    properties = ownProperties
    links = ownLinks
  } else if (ext != null) {
    // Object extends — merge parent collections
    extendsId = ext.id
    parentIds = [ext.id, ...(input.parents ?? []).filter((id) => id !== ext.id)]
    properties = mergeById(ext.properties, ownProperties)
    links = mergeById([...ext.links], ownLinks)
  } else {
    // No extends
    extendsId = undefined
    parentIds = input.parents ? [...input.parents] : undefined
    properties = ownProperties
    links = ownLinks
  }

  const objectType: ObjectType = {
    id: input.id,
    name: input.name,
    description: input.description,
    quantityKind: input.quantityKind,
    seeAlso: input.seeAlso,
    extends: extendsId,
    parents: parentIds,
    implements: input.implements,
    properties,
    links,
    search: input.search,
    query: input.query,
  }

  return {
    ...objectType,
    l: createLinkTokenMap(objectType),
    p: createPropertyTokenMap(objectType),
  }
}

/** The type's own properties, then the ones its `computed` function declares over them. */
function withComputedProperties(
  input: DefineObjectTypeInput & { readonly computed?: ComputedPropertiesFunction }
): Property[] {
  const properties = [...(input.properties ?? [])]
  if (!input.computed) return properties

  const inherited = typeof input.extends === "object" ? input.extends.properties : []
  const declared = buildComputedProperties({
    objectTypeId: input.id,
    properties: mergeById(inherited, properties),
    ownPropertyIds: properties.map((property) => property.id),
    build: input.computed,
  })
  return [...properties, ...declared]
}

function normalizeSelfLinkTarget(objectTypeId: string, link: ObjectLink): ObjectLink {
  if (link.targetObjectTypeId !== selfLinkTargetObjectTypeId) {
    return link
  }

  return {
    ...link,
    targetObjectTypeId: objectTypeId,
  }
}

// ── Ontology ────────────────────────────────────────────────

type DefineOntologyBase = Omit<Ontology, "objectTypes" | "valueTypes" | "interfaces">

type DefineOntologyInput = DefineOntologyBase & {
  objectTypes?: readonly ObjectType[]
  valueTypes?: readonly ValueType[]
  interfaces?: readonly Interface[]
}

type DefineOntologyResult<TInput extends DefineOntologyInput> = Omit<
  TInput,
  "objectTypes" | "valueTypes" | "interfaces"
> & {
  objectTypes: TInput extends { objectTypes: infer TObjectTypes extends readonly ObjectType[] }
    ? [...TObjectTypes]
    : []
  valueTypes: TInput extends { valueTypes: infer TValueTypes extends readonly ValueType[] }
    ? [...TValueTypes]
    : []
  interfaces: TInput extends { interfaces: infer TInterfaces extends readonly Interface[] }
    ? [...TInterfaces]
    : []
}

/**
 * Define a complete ontology document.
 *
 * `objectTypes`, `valueTypes`, and `interfaces` default to `[]`.
 */
export function defineOntology<const TInput extends DefineOntologyInput>(
  input: TInput
): DefineOntologyResult<TInput>
export function defineOntology(input: DefineOntologyInput): Ontology {
  return {
    ...input,
    objectTypes: input.objectTypes ? [...input.objectTypes] : [],
    valueTypes: input.valueTypes ? [...input.valueTypes] : [],
    interfaces: input.interfaces ? [...input.interfaces] : [],
  }
}

// ── Value Type ──────────────────────────────────────────────

/**
 * Define a reusable value type.
 *
 * Identity function for type inference and discoverability — the `define*`
 * prefix makes it easy to find all ontology builders.
 */
export function defineValueType<const TValueType extends ValueType>(input: TValueType): TValueType {
  return input
}

// ── Interface ───────────────────────────────────────────────

type DefineInterfaceBase = Omit<Interface, "properties" | "links">

type DefineInterfaceInput = DefineInterfaceBase & {
  properties?: readonly Property[]
  links?: readonly ObjectLink[]
}

type DefineInterfaceResult<TInput extends DefineInterfaceInput> = Omit<
  TInput,
  "properties" | "links"
> & {
  properties: TInput extends { properties: infer TProperties extends readonly Property[] }
    ? [...TProperties]
    : []
  links: TInput extends { links: infer TLinks extends readonly ObjectLink[] } ? [...TLinks] : []
}

/**
 * Define a reusable interface contract.
 *
 * `properties` and `links` default to `[]`.
 */
export function defineInterface<const TInput extends DefineInterfaceInput>(
  input: TInput
): DefineInterfaceResult<TInput>
export function defineInterface(input: DefineInterfaceInput): Interface {
  return {
    ...input,
    properties: input.properties ? [...input.properties] : [],
    links: input.links ? [...input.links] : [],
  }
}

// ── Property shorthand ──────────────────────────────────────

type PropertyOptions = {
  name?: string
  description?: string
  required?: boolean
  nullable?: boolean
  primary?: true
  /** At most one object of the type holds each value. */
  unique?: true
  mode?: PropertyMode
  semanticType?: QuantitativeTypeId
  query?: PropertyQueryMetadata
  /** Readers need a clearance for every marking to receive this property's value. */
  markings?: readonly MarkingDefinition[]
}

/** The property records marking ids; only a declared, non-empty list marks it. */
type MarkingsFromOptions<TOptions> = TOptions extends {
  markings: readonly [MarkingDefinition, ...MarkingDefinition[]]
}
  ? { markings: readonly string[] }
  : { markings?: readonly string[] }

export type PropertyResult<
  TId extends string,
  TSchema extends Schema,
  TOptions extends PropertyOptions | undefined,
> = {
  id: TId
  name: NameFromOptions<TId, TOptions>
  schema: TSchema
} & FieldFromOptions<TOptions, "description", string> &
  FieldFromOptions<TOptions, "required", boolean> &
  FieldFromOptions<TOptions, "nullable", boolean> &
  FieldFromOptions<TOptions, "primary", true> &
  FieldFromOptions<TOptions, "unique", true> &
  FieldFromOptions<TOptions, "mode", PropertyMode> &
  FieldFromOptions<TOptions, "semanticType", QuantitativeTypeId> &
  FieldFromOptions<TOptions, "query", PropertyQueryMetadata> &
  MarkingsFromOptions<TOptions>

/**
 * Shorthand for creating a {@link Property}.
 *
 * `name` defaults to `id` — override via `options.name` when you need
 * a separate display name.
 *
 * ```ts
 * prop("currentTemperature", "double", {
 *   name: "Current Temperature",
 *   semanticType: "Temperature",
 *   required: true,
 * })
 * ```
 */
// Overloads keep option literals (e.g. `required: true`, `mode: "telemetry"`) intact.
export function prop<const TId extends string, const TSchema extends Schema>(
  id: TId,
  schema: TSchema
): PropertyResult<TId, TSchema, undefined>
export function prop<
  const TId extends string,
  const TSchema extends Schema,
  const TOptions extends PropertyOptions,
>(id: TId, schema: TSchema, options: TOptions): PropertyResult<TId, TSchema, TOptions>
export function prop(id: string, schema: Schema, options?: PropertyOptions): Property {
  // Most properties carry no markings: skip the rest copy that only exists to drop the key.
  if (!options || withoutMarkingsKey(options)) {
    return { id, name: options?.name ?? id, schema, ...options }
  }

  const { markings, ...rest } = options
  return {
    id,
    name: options?.name ?? id,
    schema,
    ...rest,
    ...(markings && markings.length > 0
      ? { markings: markingIdsFrom(markings, `Property '${id}' markings`) }
      : {}),
  }
}

function withoutMarkingsKey(
  options: PropertyOptions
): options is PropertyOptions & { markings?: undefined } {
  return !("markings" in options)
}

// ── Link shorthand ──────────────────────────────────────────

/**
 * Runtime check: does a value look like an ObjectType?
 *
 * Discriminates ObjectType from LinkOptions by checking for `properties` and `links`
 * arrays — ObjectType always has them, LinkOptions never does.
 */
function isObjectTypeLike(value: unknown): value is ObjectType {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as Record<string, unknown>).properties) &&
    Array.isArray((value as Record<string, unknown>).links)
  )
}

type LinkOptions = {
  name?: string
  description?: string
  cardinality?: LinkCardinality
  properties?: Property[]
}

type LinkResult<
  TId extends string,
  TTargetObjectTypeId,
  TOptions extends LinkOptions | undefined,
> = {
  id: TId
  name: NameFromOptions<TId, TOptions>
  targetObjectTypeId: TTargetObjectTypeId
} & FieldFromOptions<TOptions, "description", string> &
  FieldFromOptions<TOptions, "cardinality", LinkCardinality> &
  FieldFromOptions<TOptions, "properties", Property[]>

export type DirectLinkResult<
  TId extends string,
  TTargetObjectTypeId,
  TOptions extends LinkOptions | undefined,
  TTarget,
> = LinkResult<TId, TTargetObjectTypeId, TOptions> & ObjectLinkTargetMetadata<TTarget>

type ObjectTypeIdArray<TTargets extends readonly ObjectType[]> = Array<TTargets[number]["id"]>
/** Keep profile names without carrying provider types through every linked declaration. */
export type DirectLinkTarget<
  TId extends string,
  TName extends string,
  TProperties extends Property[],
  TVectorProfiles extends string = never,
> = ObjectTypeWithPropertyTokens<
  {
    id: TId
    name: TName
    properties: TProperties
    links: ObjectLink[]
  } & ([TVectorProfiles] extends [never]
    ? unknown
    : { search: { vectors: Record<TVectorProfiles, ObjectVectorSearchProfile> } })
>

type DirectLinkTargetFor<TTarget extends ObjectType> = TTarget extends ObjectTypeWithPropertyTokens
  ? DirectLinkTarget<
      TTarget["id"],
      TTarget["name"],
      TTarget["properties"],
      TTarget extends { search: { vectors: infer TProfiles } }
        ? Extract<keyof TProfiles, string>
        : never
    >
  : TTarget

/**
 * Shorthand for creating an {@link ObjectLink}.
 *
 * `link(...)` accepts direct ObjectType targets and preserves their type for
 * query authoring. Use `link.ref(...)` for id-only references, `link.self(...)`
 * for recursive links, and `link.any(...)` for wildcard links.
 *
 * ```ts
 * // ObjectType target — extracts .id at runtime and preserves the target type
 * link("controls", HVACZone, { cardinality: "one" })
 *
 * // Id target — resolved by the generated ontology type manifest
 * link.ref("controls", "hvacZone", { cardinality: "one" })
 *
 * // Self target — normalized to the source object type id by defineObjectType()
 * link.self("parent", { cardinality: "one" })
 *
 * // Multiple targets
 * link("rel", [TypeA, TypeB])
 *
 * // Wildcard — accepts any target type
 * link.any("anything")
 * link.any("anything", { cardinality: "many" })
 * ```
 */
interface LinkCallable {
  <const TId extends string, const TTarget extends ObjectType>(
    id: TId,
    target: TTarget
  ): DirectLinkResult<TId, TTarget["id"], undefined, DirectLinkTargetFor<TTarget>>

  <const TId extends string, const TTarget extends ObjectType, const TOptions extends LinkOptions>(
    id: TId,
    target: TTarget,
    options: TOptions
  ): DirectLinkResult<TId, TTarget["id"], TOptions, DirectLinkTargetFor<TTarget>>

  <const TId extends string, const TTargets extends readonly ObjectType[]>(
    id: TId,
    targets: TTargets
  ): DirectLinkResult<
    TId,
    ObjectTypeIdArray<TTargets>,
    undefined,
    DirectLinkTargetFor<TTargets[number]>
  >

  <
    const TId extends string,
    const TTargets extends readonly ObjectType[],
    const TOptions extends LinkOptions,
  >(
    id: TId,
    targets: TTargets,
    options: TOptions
  ): DirectLinkResult<
    TId,
    ObjectTypeIdArray<TTargets>,
    TOptions,
    DirectLinkTargetFor<TTargets[number]>
  >
}

interface LinkBuilder extends LinkCallable {
  ref: typeof linkRef
  self: typeof linkSelf
  any: typeof linkAny
}

const linkImpl = ((
  id: string,
  targetOrTargets: ObjectType | readonly ObjectType[],
  options?: LinkOptions
): ObjectLink => {
  if (Array.isArray(targetOrTargets)) {
    return {
      id,
      name: options?.name ?? id,
      targetObjectTypeId: targetOrTargets.map((target) => target.id),
      ...options,
    }
  }

  if (isObjectTypeLike(targetOrTargets)) {
    return {
      id,
      name: options?.name ?? id,
      targetObjectTypeId: targetOrTargets.id,
      ...options,
    }
  }

  throw new Error(
    `[Sixb] link("${id}", ...) requires an ObjectType target. Use link.ref(...) for id references, link.self(...) for self-links, or link.any(...) for wildcard links.`
  )
}) as LinkCallable

function linkRef<
  const TId extends string,
  const TTargetObjectTypeId extends string | readonly string[],
>(id: TId, targetObjectTypeId: TTargetObjectTypeId): LinkResult<TId, TTargetObjectTypeId, undefined>
function linkRef<
  const TId extends string,
  const TTargetObjectTypeId extends string | readonly string[],
  const TOptions extends LinkOptions,
>(
  id: TId,
  targetObjectTypeId: TTargetObjectTypeId,
  options: TOptions
): LinkResult<TId, TTargetObjectTypeId, TOptions>
function linkRef(
  id: string,
  targetObjectTypeId: string | readonly string[],
  options?: LinkOptions
): ObjectLink {
  return {
    id,
    name: options?.name ?? id,
    targetObjectTypeId:
      typeof targetObjectTypeId === "string" ? targetObjectTypeId : [...targetObjectTypeId],
    ...options,
  }
}

function linkSelf<
  const TId extends string,
  const TOptions extends LinkOptions | undefined = undefined,
>(id: TId, options?: TOptions): LinkResult<TId, SelfLinkTargetObjectTypeId, TOptions> {
  return {
    id,
    name: options?.name ?? id,
    targetObjectTypeId: selfLinkTargetObjectTypeId,
    ...options,
  } as LinkResult<TId, SelfLinkTargetObjectTypeId, TOptions>
}

function linkAny<
  const TId extends string,
  const TOptions extends LinkOptions | undefined = undefined,
>(id: TId, options?: TOptions): LinkResult<TId, "*", TOptions> {
  return {
    id,
    name: options?.name ?? id,
    targetObjectTypeId: "*",
    ...options,
  } as LinkResult<TId, "*", TOptions>
}

export const link: LinkBuilder = Object.assign(linkImpl, {
  ref: linkRef,
  self: linkSelf,
  any: linkAny,
})

// ── ValueType ref shorthand ─────────────────────────────────

/**
 * Create a value-type reference schema.
 *
 * ```ts
 * prop("azimuth", valueTypeRef("bsh:AzimuthShape"))
 * prop("area", valueTypeRef(AreaShape))  // self-contained, no tuple needed
 * ```
 */
// 1. String id only (existing behavior, no resolution)
export function valueTypeRef<const TId extends string>(
  valueTypeId: TId
): ValueTypeRefSchema & { valueTypeId: TId }
// 2. ValueType object (concise, self-contained: carries the schema and the semantic type)
export function valueTypeRef<const TVT extends ValueType>(
  valueType: TVT
): TVT extends { semanticType: infer TSemanticType extends QuantitativeTypeId }
  ? {
      type: "valueTypeRef"
      valueTypeId: TVT["id"]
      _resolved: TVT["schema"]
      _semanticType: TSemanticType
    }
  : { type: "valueTypeRef"; valueTypeId: TVT["id"]; _resolved: TVT["schema"] }
// 3. String id + explicit schema (escape hatch)
export function valueTypeRef<const TId extends string, const TResolved extends Schema>(
  valueTypeId: TId,
  resolved: TResolved
): { type: "valueTypeRef"; valueTypeId: TId; _resolved: TResolved }
// Implementation
export function valueTypeRef(
  idOrValueType: string | ValueType,
  resolved?: Schema
): ValueTypeRefSchema {
  if (typeof idOrValueType === "string") {
    if (resolved !== undefined) {
      return { type: "valueTypeRef", valueTypeId: idOrValueType, _resolved: resolved }
    }
    return { type: "valueTypeRef", valueTypeId: idOrValueType }
  }
  return {
    type: "valueTypeRef",
    valueTypeId: idOrValueType.id,
    _resolved: idOrValueType.schema,
    ...(idOrValueType.semanticType === undefined
      ? {}
      : { _semanticType: idOrValueType.semanticType }),
  }
}

// ── Enum helpers ────────────────────────────────────────────

/**
 * Create a string enum schema.
 *
 * ```ts
 * prop("mode", stringEnum(["off", "heat", "cool", "auto"]))
 * ```
 */
export function stringEnum<const V extends readonly string[]>(
  values: V
): EnumSchema & {
  values: [...V]
} {
  return { type: "enum", valueType: "string", values: [...values] }
}

/**
 * Create an integer enum schema.
 *
 * ```ts
 * prop("fanSpeed", integerEnum([1, 2, 3]))
 * ```
 */
export function integerEnum<const V extends readonly number[]>(
  values: V
): EnumSchema & {
  values: [...V]
} {
  return { type: "enum", valueType: "integer", values: [...values] }
}
