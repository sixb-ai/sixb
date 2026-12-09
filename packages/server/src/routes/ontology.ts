import type { Property, SixbHostView, ValueType } from "@sixb/core"
import { resolvePropertyQueryCapabilities } from "@sixb/core/internal/ontology"
import type { Sixb } from "@sixb/core/internal/request-execution"
import type { Elysia } from "elysia"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requireRequestSixb } from "../auth/scope"
import { OPENAPI_TAGS } from "../openapi/tags"
import { ErrorResponseSchema } from "../schemas/common"
import { ObjectTypeParamsSchema, ObjectTypeSchema } from "../schemas/ontology"

function serializeProperty(
  property: ReturnType<
    SixbHostView["definitions"]["ontology"]["listObjectTypes"]
  >[number]["properties"][number]
) {
  return {
    id: property.id,
    name: property.name,
    description: property.description,
    mode: property.mode,
    required: property.required,
    nullable: property.nullable,
    primary: property.primary,
    unique: property.unique,
    semanticType: property.semanticType,
    schema: property.schema,
    query: property.query ? { ...property.query } : undefined,
  }
}

function serializeObjectProperty(
  property: Property,
  valueTypesById: ReadonlyMap<string, ValueType>
) {
  const capabilities = resolvePropertyQueryCapabilities(property, valueTypesById)
  return {
    ...serializeProperty(property),
    capabilities: { ...capabilities, operators: [...capabilities.operators] },
  }
}

function serializeSearch(
  search: ReturnType<SixbHostView["definitions"]["ontology"]["listObjectTypes"]>[number]["search"]
) {
  if (!search) return undefined
  return {
    title: search.title,
    defaultText: search.defaultText ? [...search.defaultText] : undefined,
    exact: search.exact ? [...search.exact] : undefined,
    vectors: search.vectors
      ? Object.fromEntries(
          Object.entries(search.vectors).map(([name, profile]) => [
            name,
            {
              source: [...profile.source],
              model: {
                providerId: profile.model.providerId,
                modelId: profile.model.modelId,
                dimensions: profile.model.definition.dimensions,
                inputMode: profile.model.definition.inputMode,
                representation: profile.model.definition.representation,
              },
            },
          ])
        )
      : undefined,
  }
}

function serializeObjectType(
  execution: Sixb,
  valueTypesById: ReadonlyMap<string, ValueType>,
  objectType: ReturnType<SixbHostView["definitions"]["ontology"]["listObjectTypes"]>[number],
  folder: string | undefined
) {
  return {
    id: objectType.id,
    folder,
    name: objectType.name,
    description: objectType.description,
    extends: objectType.extends,
    implements: objectType.implements ? [...objectType.implements] : undefined,
    properties: objectType.properties.map((property) =>
      serializeObjectProperty(property, valueTypesById)
    ),
    search: serializeSearch(objectType.search),
    links: objectType.links.map((link) => ({
      id: link.id,
      name: link.name,
      description: link.description,
      targetObjectTypeId: Array.isArray(link.targetObjectTypeId)
        ? [...link.targetObjectTypeId]
        : link.targetObjectTypeId,
      cardinality: link.cardinality,
      properties: link.properties?.map(serializeProperty),
    })),
    actions: execution.actions.listForType(objectType).map((action) => ({
      id: action.id,
      name: action.id,
      description: action.description,
      params: Object.entries(action.params).map(([id, config]) => ({
        id,
        name: id,
        schema: config.schema,
        required: config.required ?? false,
        nullable: config.nullable,
        description: config.description,
        semanticType: config.semanticType,
      })),
    })),
  }
}

export function registerOntologyRoutes(app: Elysia, host: SixbHostView) {
  return app
    .get(
      "/api/object-types",
      async (context) => {
        const sixb = requireRequestSixb(context)
        const valueTypesById = host.definitions.ontology.getValueTypesById()
        return sixb.objects
          .listTypes()
          .map((objectType) =>
            serializeObjectType(
              sixb,
              valueTypesById,
              objectType,
              host.definitions.folders.objectTypes?.get(objectType.id)
            )
          )
      },
      {
        response: { 200: ObjectTypeSchema.array() },
        detail: {
          summary: "List registered object types",
          tags: [OPENAPI_TAGS.objectTypes.name],
          operationId: "listObjectTypes",
          security: accessTokenSecurityRequirement("listObjectTypes"),
        },
      }
    )
    .get(
      "/api/object-types/:objectTypeId",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)
        const objectType = sixb.objects.getTypeById(params.objectTypeId)
        if (!objectType) {
          set.status = 404
          return { error: "Object type not found" }
        }

        return serializeObjectType(
          sixb,
          host.definitions.ontology.getValueTypesById(),
          objectType,
          host.definitions.folders.objectTypes?.get(objectType.id)
        )
      },
      {
        params: ObjectTypeParamsSchema,
        response: { 200: ObjectTypeSchema, 404: ErrorResponseSchema },
        detail: {
          summary: "Get object type definition",
          tags: [OPENAPI_TAGS.objectTypes.name],
          operationId: "getObjectType",
          security: accessTokenSecurityRequirement("getObjectType"),
        },
      }
    )
}
