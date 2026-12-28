import type { JsonObject } from "../json"
import { OntologyValidationError } from "./errors"
import type { SchemaOrRef } from "./refs"
import type { Schema, ValueType } from "./types"

// A user reference carries no name, so whoever reads the schema is told how one is written.
const USER_REF_DESCRIPTION = 'A Sixb user, written {"type":"user","id":"<user-id>"}.'
const GROUP_REF_DESCRIPTION = 'A group of this project, written {"type":"group","id":"<group-id>"}.'
const ARTIFACT_REF_DESCRIPTION =
  'A Sixb artifact, written {"type":"artifact","id":"<artifact-id>"}, such as "art_k3m9q2x7tp".'

type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T

export interface SchemaJsonField {
  readonly schema: DeepReadonly<SchemaOrRef>
  readonly required?: boolean
  readonly nullable?: boolean
}

/** Convert a record of Sixb schemas into the strict JSON object schema used by model outputs. */
export function schemaRecordToJsonSchema(input: {
  readonly shape: Readonly<Record<string, DeepReadonly<SchemaOrRef>>>
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): JsonObject {
  return schemaFieldsToJsonSchema({
    fields: Object.fromEntries(
      Object.entries(input.shape).map(([field, schema]) => [field, { schema, required: true }])
    ),
    valueTypesById: input.valueTypesById,
  })
}

/** Convert configured fields into the strict JSON object schema accepted at runtime. */
export function schemaFieldsToJsonSchema(input: {
  readonly fields: Readonly<Record<string, SchemaJsonField>>
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): JsonObject {
  const required = Object.entries(input.fields)
    .filter(([, field]) => field.required === true)
    .map(([field]) => field)
  return {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(input.fields).map(([fieldId, field]) => {
        const fieldSchema = schemaOrRefJsonSchema(field.schema, input.valueTypesById, new Set())
        return [fieldId, field.nullable ? { anyOf: [fieldSchema, { type: "null" }] } : fieldSchema]
      })
    ),
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}

function schemaOrRefJsonSchema(
  schema: DeepReadonly<SchemaOrRef>,
  valueTypesById: ReadonlyMap<string, ValueType>,
  resolving: ReadonlySet<string>
): JsonObject {
  if (typeof schema !== "string" && schema.type === "objectRef") {
    return {
      type: "object",
      properties: {
        objectTypeId: { type: "string", const: schema.objectTypeId },
        primaryId: { type: "string" },
      },
      required: ["objectTypeId", "primaryId"],
      additionalProperties: false,
    }
  }
  return schemaJsonSchema(schema, valueTypesById, resolving)
}

function schemaJsonSchema(
  schema: DeepReadonly<Schema>,
  valueTypesById: ReadonlyMap<string, ValueType>,
  resolving: ReadonlySet<string>
): JsonObject {
  if (typeof schema === "string") {
    switch (schema) {
      case "string":
        return { type: "string" }
      case "integer":
        return { type: "integer" }
      case "double":
        return { type: "number" }
      case "decimal":
        return { type: "string", pattern: "^[+-]?\\d+(?:\\.\\d+)?$" }
      case "boolean":
        return { type: "boolean" }
      case "date":
        return { type: "string", format: "date" }
      case "timestamp":
        return { type: "string", format: "date-time" }
      case "uuid":
        return { type: "string", format: "uuid" }
      case "fileRef":
        return {
          type: "object",
          properties: {
            blobId: { type: "string" },
            digest: { type: "string", pattern: "^sha256:[a-fA-F0-9]{64}$" },
            sizeBytes: { type: "integer", minimum: 0 },
            fileName: { type: "string" },
            mediaType: { type: "string" },
            logicalPath: { type: "string" },
          },
          required: ["blobId", "digest", "sizeBytes"],
          additionalProperties: false,
        }
      case "userRef":
        return {
          type: "object",
          description: USER_REF_DESCRIPTION,
          properties: {
            type: { type: "string", enum: ["user"] },
            id: { type: "string", minLength: 1 },
          },
          required: ["type", "id"],
          additionalProperties: false,
        }
      case "groupRef":
        return {
          type: "object",
          description: GROUP_REF_DESCRIPTION,
          properties: {
            type: { type: "string", enum: ["group"] },
            id: { type: "string", minLength: 1 },
          },
          required: ["type", "id"],
          additionalProperties: false,
        }
      case "artifactRef":
        return {
          type: "object",
          description: ARTIFACT_REF_DESCRIPTION,
          properties: {
            type: { type: "string", enum: ["artifact"] },
            id: { type: "string", pattern: "^art_[0-9a-z]{10}$" },
          },
          required: ["type", "id"],
          additionalProperties: false,
        }
      default:
        schema satisfies never
    }
  }

  if (schema.type === "enum") return { enum: [...schema.values] }
  if (schema.type === "array") {
    return { type: "array", items: schemaJsonSchema(schema.items, valueTypesById, resolving) }
  }
  if (schema.type === "map") {
    return {
      type: "object",
      additionalProperties: schemaJsonSchema(schema.valueSchema, valueTypesById, resolving),
    }
  }
  if (schema.type === "object") {
    const required: string[] = []
    const properties = Object.fromEntries(
      Object.entries(schema.properties).map(([fieldId, field]) => {
        if (field.required) required.push(fieldId)
        const fieldSchema = schemaJsonSchema(field.schema, valueTypesById, resolving)
        return [fieldId, field.nullable ? { anyOf: [fieldSchema, { type: "null" }] } : fieldSchema]
      })
    )
    return {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    }
  }

  const valueTypeId = schema.valueTypeId
  if (resolving.has(valueTypeId)) {
    throw new OntologyValidationError(
      `Structured output contains a recursive value type '${valueTypeId}'.`
    )
  }
  const resolved = schema._resolved ?? valueTypesById.get(valueTypeId)?.schema
  if (!resolved) {
    throw new OntologyValidationError(
      `Structured output references unknown value type '${valueTypeId}'.`
    )
  }
  return schemaJsonSchema(resolved, valueTypesById, new Set([...resolving, valueTypeId]))
}
