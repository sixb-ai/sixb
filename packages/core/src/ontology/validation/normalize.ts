import { assertJsonValue, cloneJsonValue, type JsonValue } from "../../json"
import type { ObjectFieldSchema, Property, Schema, ValueType } from ".."
import { isArtifactRef } from "../artifact-ref"
import { normalizeDecimalValue } from "../decimal"
import { OntologyValidationError } from "../errors"
import { isGroupRef } from "../group-ref"
import { isUserRef } from "../user-ref"
import { isRecord, resolveValueTypeSchema } from "./schema"

/**
 * Normalize a property bag to JSON-safe values using each property's schema —
 * notably converting `Date` to an ISO string for `date`/`timestamp` props.
 * Unknown properties are skipped; `null` passes through unchanged.
 *
 * Shared by the object upsert and edit paths so both emit the same serializable
 * shape; the typed surface accepts `Date | string`, the wire stores strings.
 */
export function normalizeObjectProperties(
  definitions: readonly Property[],
  properties: Readonly<Record<string, unknown>>,
  valueTypesById: ReadonlyMap<string, ValueType>,
  path: string
): Record<string, JsonValue> {
  const normalized: Record<string, JsonValue> = {}
  for (const [propertyId, value] of Object.entries(properties)) {
    const property = definitions.find((candidate) => candidate.id === propertyId)
    if (!property) continue
    normalized[propertyId] =
      value === null
        ? null
        : normalizeSchemaValue(property.schema, value, `${path}.${propertyId}`, valueTypesById)
  }
  return normalized
}

export function normalizeSchemaValue(
  schema: Schema,
  value: unknown,
  path: string,
  valueTypesById: ReadonlyMap<string, ValueType>
): JsonValue {
  if (typeof schema === "string") {
    switch (schema) {
      case "date":
        return normalizeDateValue(value, path)
      case "timestamp":
        return normalizeTimestampValue(value, path)
      case "decimal":
        return normalizeDecimal(value, path)
      case "string":
      case "uuid":
      case "integer":
      case "double":
      case "boolean":
      case "fileRef":
        assertJsonValue(value, path)
        return cloneJsonValue(value)
      case "userRef":
        return normalizeUserRef(value, path)
      case "groupRef":
        return normalizeGroupRef(value, path)
      case "artifactRef":
        return normalizeArtifactRef(value, path)
      default:
        // Untyped definitions can still carry an unknown string; it keeps the JSON pass-through.
        schema satisfies never
        assertJsonValue(value, path)
        return cloneJsonValue(value)
    }
  }

  if (schema.type === "valueTypeRef") {
    return normalizeSchemaValue(
      resolveValueTypeSchema(schema, valueTypesById, path),
      value,
      path,
      valueTypesById
    )
  }

  if (schema.type === "enum") {
    assertJsonValue(value, path)
    return cloneJsonValue(value)
  }

  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      throw new OntologyValidationError(`[Sixb] Property ${path} must be an array`)
    }
    return (value as readonly unknown[]).map((entry, index) =>
      normalizeSchemaValue(schema.items, entry, `${path}[${index}]`, valueTypesById)
    )
  }

  if (schema.type === "map") {
    const record = assertPlainRecord(value, path)
    const entries = Object.entries(record).map(([key, entry]) => [
      key,
      normalizeSchemaValue(schema.valueSchema, entry, `${path}.${key}`, valueTypesById),
    ])
    return Object.fromEntries(entries)
  }

  const fields = schema.properties
  const record = assertPlainRecord(value, path)
  const entries: Array<[string, JsonValue]> = []
  for (const [fieldId, field] of Object.entries(fields)) {
    const fieldValue = record[fieldId]
    if (fieldValue === undefined) {
      continue
    }
    entries.push([
      fieldId,
      normalizeObjectFieldValue(field, fieldValue, `${path}.${fieldId}`, valueTypesById),
    ])
  }
  return Object.fromEntries(entries)
}

function normalizeObjectFieldValue(
  field: ObjectFieldSchema,
  value: unknown,
  path: string,
  valueTypesById: ReadonlyMap<string, ValueType>
): JsonValue {
  if (value === null) {
    return null
  }

  return normalizeSchemaValue(field.schema, value, path, valueTypesById)
}

function assertPlainRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new OntologyValidationError(`[Sixb] Property ${path} must be an object`)
  }
  return value as Record<string, unknown>
}

function normalizeDateValue(value: unknown, path: string): string {
  const date = normalizeDateLike(value, path)
  return date.toISOString().slice(0, 10)
}

function normalizeTimestampValue(value: unknown, path: string): string {
  return normalizeDateLike(value, path).toISOString()
}

function normalizeDecimal(value: unknown, path: string): string {
  if (typeof value !== "string") {
    throw new OntologyValidationError(`[Sixb] Property ${path} must be an exact decimal string`)
  }

  try {
    return normalizeDecimalValue(value)
  } catch {
    throw new OntologyValidationError(`[Sixb] Property ${path} must be an exact decimal string`)
  }
}

/** Rebuilds the reference in canonical field order so stored JSON compares and groups stably. */
function normalizeUserRef(value: unknown, path: string): JsonValue {
  if (!isUserRef(value)) {
    throw new OntologyValidationError(
      `[Sixb] Property ${path} must be a user reference { type: "user", id }`
    )
  }
  return { type: "user", id: value.id }
}

function normalizeGroupRef(value: unknown, path: string): JsonValue {
  if (!isGroupRef(value)) {
    throw new OntologyValidationError(
      `[Sixb] Property ${path} must be a group reference { type: "group", id }`
    )
  }
  return { type: "group", id: value.id }
}

function normalizeArtifactRef(value: unknown, path: string): JsonValue {
  if (!isArtifactRef(value)) {
    throw new OntologyValidationError(
      `[Sixb] Property ${path} must be an artifact reference { type: "artifact", id }`
    )
  }
  return { type: "artifact", id: value.id }
}

function normalizeDateLike(value: unknown, path: string): Date {
  const date = value instanceof Date ? value : new Date(String(value))
  if (Number.isNaN(date.getTime())) {
    throw new OntologyValidationError(`[Sixb] Property ${path} must be a valid date`)
  }
  return date
}

/**
 * Inverse of `normalizeSchemaValue` for the handler-facing surface: re-hydrate
 * `date`/`timestamp` values from their stored ISO string back into a `Date`, so
 * a handler receives the `Date` its types promise. Other scalars pass through;
 * arrays, maps, objects, and value-type refs recurse. The input is assumed to be
 * already validated/normalized JSON, so this is permissive and never throws.
 */
export function coerceSchemaValueToTyped(
  schema: Schema,
  value: unknown,
  valueTypesById: ReadonlyMap<string, ValueType>
): unknown {
  if (value === null || value === undefined) {
    return value
  }

  if (typeof schema === "string") {
    switch (schema) {
      case "date":
      case "timestamp":
        return value instanceof Date ? value : new Date(String(value))
      case "string":
      case "uuid":
      case "integer":
      case "double":
      case "decimal":
      case "boolean":
      case "fileRef":
      case "userRef":
      case "groupRef":
      case "artifactRef":
        return value
      default:
        schema satisfies never
        return value
    }
  }

  if (schema.type === "valueTypeRef") {
    return coerceSchemaValueToTyped(
      resolveValueTypeSchema(schema, valueTypesById, ""),
      value,
      valueTypesById
    )
  }

  if (schema.type === "enum") {
    return value
  }

  if (schema.type === "array") {
    if (!Array.isArray(value)) return value
    return (value as readonly unknown[]).map((entry) =>
      coerceSchemaValueToTyped(schema.items, entry, valueTypesById)
    )
  }

  if (schema.type === "map") {
    if (!isRecord(value)) return value
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        coerceSchemaValueToTyped(schema.valueSchema, entry, valueTypesById),
      ])
    )
  }

  if (!isRecord(value)) return value
  const output: Record<string, unknown> = { ...value }
  for (const [fieldId, field] of Object.entries(schema.properties)) {
    if (value[fieldId] === undefined) continue
    output[fieldId] = coerceSchemaValueToTyped(field.schema, value[fieldId], valueTypesById)
  }
  return output
}
