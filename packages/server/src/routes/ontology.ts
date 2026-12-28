import type { Property, SixbHostView, ValueType } from "@sixb/core"
import { describeFormula, resolvePropertyQueryCapabilities } from "@sixb/core/internal/ontology"
import type { Sixb } from "@sixb/core/internal/request-execution"
import type { Elysia } from "elysia"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requireRequestSixb } from "../auth/scope"
import { OPENAPI_TAGS } from "../openapi/tags"
import { ErrorResponseSchema } from "../schemas/common"
import {
  ObjectTypeParamsSchema,
  ObjectTypeSchema,
  RetryFailedVectorsBodySchema,
  RetryFailedVectorsResponseSchema,
} from "../schemas/ontology"
import { handleRouteError } from "../utils/http"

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

/**
 * Every caller who views the type gets its definition, cleared or not, and a formula may hold what
 * a marking protects, such as a margin rate: a marked property names only what its formula reads.
 */
function serializeFormula(property: Property, marked: boolean) {
  if (!property.computed) return undefined
  const { formula, reads } = describeFormula(property.computed)
  return { ...(marked ? {} : { formula }), reads: [...reads] }
}

function serializeObjectProperty(
  property: Property,
  valueTypesById: ReadonlyMap<string, ValueType>,
  markedPropertyIds: ReadonlySet<string>
) {
  const capabilities = resolvePropertyQueryCapabilities(property, valueTypesById)
  return {
    ...serializeProperty(property),
    computed: serializeFormula(property, markedPropertyIds.has(property.id)),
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
  definitions: SixbHostView["definitions"],
  objectType: ReturnType<SixbHostView["definitions"]["ontology"]["listObjectTypes"]>[number]
) {
  const { ontology, folders } = definitions
  // The caller's view of the type leaves its markings out.
  const markedPropertyIds = new Set(
    ontology
      .getObjectTypeById(objectType.id)
      ?.properties.filter((property) => property.markings?.length)
      .map((property) => property.id)
  )

  return {
    id: objectType.id,
    folder: folders.objectTypes?.get(objectType.id),
    name: objectType.name,
    description: objectType.description,
    extends: objectType.extends,
    implements: objectType.implements ? [...objectType.implements] : undefined,
    properties: objectType.properties.map((property) =>
      serializeObjectProperty(property, ontology.getValueTypesById(), markedPropertyIds)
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
        return sixb.objects
          .listTypes()
          .map((objectType) => serializeObjectType(sixb, host.definitions, objectType))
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

        return serializeObjectType(sixb, host.definitions, objectType)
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
    .post(
      "/api/object-types/:objectTypeId/vectors/retry",
      async (context) => {
        const { params, body, set } = context
        try {
          return await requireRequestSixb(context).objects.retryFailedVectors({
            objectTypeId: params.objectTypeId,
            ...(body.code === undefined ? {} : { code: body.code }),
          })
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: ObjectTypeParamsSchema,
        body: RetryFailedVectorsBodySchema,
        response: {
          200: RetryFailedVectorsResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
        detail: {
          summary: "Retry failed vector indexing",
          description:
            "Puts the object type's objects whose automatic vector indexing failed back in line, all of them or only those that failed with `code`, and answers how many. The next maintenance pass, within a minute, sends them to the embedding model again. Whoever may edit the type and sees every object of it may ask.",
          tags: [OPENAPI_TAGS.objectTypes.name],
          operationId: "retryFailedVectorIndexing",
          security: accessTokenSecurityRequirement("retryFailedVectorIndexing"),
        },
      }
    )
}
