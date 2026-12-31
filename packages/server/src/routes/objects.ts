import {
  AuthorizationError,
  type ObjectQuery,
  ObjectQueryExecutionError,
  ObjectQueryPlanningError,
  ObjectQueryValidationError,
  type ObjectRef,
  type SixbHostView,
} from "@sixb/core"
import { createSixbError } from "@sixb/core/internal/errors"
import { serializeExpandedObject, serializeObject } from "@sixb/core/internal/objects"
import type { ObjectRow } from "@sixb/core/storage"
import type { Elysia } from "elysia"
import { z, ZodError } from "zod"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requireRequestSixb } from "../auth/scope"
import {
  createContextualFileContentResponse,
  fileContentGetResponses,
  fileContentHeadResponses,
} from "../files/content"
import { OPENAPI_TAGS } from "../openapi/tags"
import { ErrorResponseSchema } from "../schemas/common"
import { FileContentQuerySchema, ShareGrantQuerySchema } from "../schemas/files"
import { ObjectLineageSchema } from "../schemas/lineage"
import {
  GetObjectByUniquePropertyBodySchema,
  ObjectListResponseSchema,
  ObjectLookupNotFoundResponseSchema,
  ObjectParamsSchema,
  ObjectQueryCountRequestSchema,
  ObjectQueryExistsRequestSchema,
  ObjectQueryFacetsRequestSchema,
  ObjectQueryLinksRequestSchema,
  ObjectQueryRequestSchema,
  ObjectSearchQuerySchema,
  ObjectSearchResponseSchema,
  ObjectsQuerySchema,
  TwinObjectSchema,
  UniquePropertyParamsSchema,
} from "../schemas/objects"
import { handleRouteError, parseOptionalInt, toIsoString } from "../utils/http"
import { queryText } from "../utils/query-text"
import { noteRequestSubject } from "../utils/request-timing"

// Object files are served to shared sessions, which name their grant in the query.
const ObjectFileContentRouteQuerySchema = FileContentQuerySchema.extend(ShareGrantQuerySchema.shape)

const ObjectFileContentQuerySchema = ObjectFileContentRouteQuerySchema.extend({
  path: z
    .string()
    .min(1)
    .regex(/^\/properties(?:\/|$)/, "Object file content paths must start with /properties/"),
})

/** The lookup's failure when no object visible to the caller holds the value. */
function noHolderError() {
  return createSixbError("object.not_found", "Object not found")
}

function serializeObjectLink(link: {
  sourceTypeId: string
  sourceId: string
  linkId: string
  targetTypeId: string
  targetId: string
  properties?: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
}) {
  return {
    source: {
      objectTypeId: link.sourceTypeId,
      primaryId: link.sourceId,
    },
    linkId: link.linkId,
    target: {
      objectTypeId: link.targetTypeId,
      primaryId: link.targetId,
    },
    ...(link.properties === undefined ? {} : { properties: link.properties }),
    createdAt: toIsoString(link.createdAt),
    updatedAt: toIsoString(link.updatedAt),
  }
}

/** The type a query starts from, which names it in logs without repeating any of its values. */
function queryStartObjectType(query: ObjectQuery): string | undefined {
  if (query.kind === "start") return query.objectTypeId
  if (query.kind === "refs") return query.refs[0]?.objectTypeId
  if (query.kind === "set") return query.inputs[0] && queryStartObjectType(query.inputs[0])
  return "input" in query ? queryStartObjectType(query.input) : undefined
}

function serializePlan(plan: {
  readonly mode: string
  readonly providerIssues: readonly unknown[]
  readonly fallbackIssues: readonly unknown[]
  readonly issues: readonly unknown[]
  readonly readObjectTypeIds?: readonly string[]
  readonly fallback?: { readonly maxRows: number; readonly requiresExplicitBound: boolean }
}) {
  return {
    mode: plan.mode,
    providerIssues: plan.providerIssues,
    fallbackIssues: plan.fallbackIssues,
    issues: plan.issues,
    fallback: plan.fallback,
    readObjectTypeIds: plan.readObjectTypeIds,
  }
}

export function handleObjectQueryError(error: unknown, set: { status?: number | string }) {
  if (error instanceof AuthorizationError) {
    set.status = 403
    return { error: error.message }
  }

  if (error instanceof ZodError) {
    set.status = 400
    return {
      error: "Invalid object query request",
      issues: error.issues.map((issue) => ({
        path: formatZodIssuePath(issue.path),
        code: issue.code,
        message: issue.message,
      })),
    }
  }

  if (error instanceof ObjectQueryValidationError || error instanceof ObjectQueryPlanningError) {
    set.status = 400
    return {
      error: error.message,
      issues: error.issues,
    }
  }

  if (error instanceof ObjectQueryExecutionError) {
    set.status = 400
    return {
      error: error.message,
      issues: [
        {
          path: error.path ?? "$",
          code: error.code,
          message: error.message,
        },
      ],
    }
  }

  return handleRouteError(error, set)
}

function formatZodIssuePath(path: readonly (string | number)[]): string {
  if (path.length === 0) return "$"
  return path.reduce<string>((formatted, segment) => {
    if (typeof segment === "number") return `${formatted}[${segment}]`
    return /^[A-Za-z_$][\w$]*$/.test(segment)
      ? `${formatted}.${segment}`
      : `${formatted}[${JSON.stringify(segment)}]`
  }, "$")
}

async function getObjectRow(
  sixb: ReturnType<typeof requireRequestSixb>,
  params: { objectTypeId: string; objectId: string }
) {
  return sixb.objects.get(params.objectTypeId, params.objectId)
}

interface ObjectSearchItem {
  readonly ref: ObjectRef
  readonly label: string
  readonly title: string
  readonly detail?: string
}

/** The longest detail a result shows: one line beside its title. */
const SEARCH_DETAIL_MAX_LENGTH = 120

async function searchObjects(
  host: SixbHostView,
  sixb: ReturnType<typeof requireRequestSixb>,
  query: string,
  objectTypeId: string | undefined,
  limit: number
): Promise<readonly ObjectSearchItem[]> {
  // listTypes() holds only the types the caller reads: a type filter outside them matches nothing,
  // as a type that does not exist does.
  const types = sixb.objects
    .listTypes()
    .filter((objectType) => objectTypeId === undefined || objectType.id === objectTypeId)
  if (types.length === 0) return []
  const objectTypeIds = objectTypeId === undefined ? undefined : [objectTypeId]

  // Without words, a type's objects, the most recently changed first: what browsing a type lists.
  if (query.length === 0) {
    const listed = await sixb.objects.list({
      objectTypeIds,
      limit,
      orderBy: "updatedAt",
      order: "desc",
    })
    return listed.objects.map((row) => objectSearchItem(sixb, row))
  }

  // Primary ids are available on every object store and form the reliable fallback. Scoped.list()
  // narrows broad searches to viewable types before storage, rather than filtering rows afterwards.
  const primaryMatches = await sixb.objects.list({ objectTypeIds, idPrefix: query, limit })

  const capabilities = host.storage.objects.queryCapabilities()
  const supportsTextSearch =
    capabilities.queryObjects === true &&
    capabilities.nodes?.start === true &&
    capabilities.nodes?.text === true &&
    capabilities.nodes?.limit === true &&
    typeof host.storage.objects.queryObjects === "function"

  const searchableTypes = supportsTextSearch
    ? types.filter((objectType) => Boolean(objectType.search?.defaultText?.length))
    : []

  const textMatches = await Promise.all(
    searchableTypes.map(async (objectType) => {
      const objectQuery: ObjectQuery = {
        kind: "limit",
        limit,
        input: {
          kind: "text",
          query,
          input: { kind: "start", objectTypeId: objectType.id },
        },
      }
      try {
        const result = await sixb.objects.executeQuery({ query: objectQuery })
        return result.objects
      } catch (error) {
        // Default text fields the caller cannot read are skipped; a type left with none denies
        // its search. Global search covers what the caller can read, so it matches nothing there.
        if (error instanceof AuthorizationError) return []
        throw error
      }
    })
  )

  // Every type answers with up to `limit` matches: they are ranked together, and the best kept.
  const items = new Map<string, { item: ObjectSearchItem; rank: number }>()
  for (const row of [...primaryMatches.objects, ...textMatches.flat()]) {
    const ref = { objectTypeId: row.objectTypeId, primaryId: row.primaryId }
    const identity = objectRefIdentity(ref)
    if (items.has(identity)) continue
    const item = objectSearchItem(sixb, row)
    items.set(identity, { item, rank: searchRank(query, item.title, row.primaryId) })
  }
  return [...items.values()]
    .sort((a, b) => a.rank - b.rank || a.item.title.localeCompare(b.item.title))
    .slice(0, limit)
    .map(({ item }) => item)
}

/**
 * How well a match's title answers the words typed, best first: the whole title, its start, the
 * start of a word in it for every word typed, anywhere in it, then the primary id, then another
 * text field. So "dan" finds Dana before a work order whose scope mentions an abundance of fans.
 */
function searchRank(query: string, title: string, primaryId: string): number {
  const typed = query.toLowerCase()
  const name = title.toLowerCase()
  const id = primaryId.toLowerCase()
  if (name === typed || id === typed) return 0
  if (name.startsWith(typed)) return 1

  const terms = typed.split(/\s+/).filter(Boolean)
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  if (terms.every((term) => words.some((word) => word.startsWith(term)))) return 2
  if (terms.every((term) => name.includes(term))) return 3
  if (id.startsWith(typed)) return 4
  return 5
}

function objectSearchItem(
  sixb: ReturnType<typeof requireRequestSixb>,
  row: ObjectRow
): ObjectSearchItem {
  const objectType = sixb.objects.resolveType(row.objectTypeId)
  const titlePropertyId = objectType.search?.title
  const displayTitle = titlePropertyId ? searchText(row.properties[titlePropertyId]) : ""
  const named = displayTitle !== "" && displayTitle !== row.primaryId
  const detail = (objectType.search?.defaultText ?? [])
    .filter((propertyId) => propertyId !== titlePropertyId)
    .map((propertyId) => searchText(row.properties[propertyId]))
    .find((text) => text !== "" && text !== displayTitle)

  return {
    ref: { objectTypeId: row.objectTypeId, primaryId: row.primaryId },
    label: named
      ? `${objectType.name}: ${displayTitle} (${row.primaryId})`
      : `${objectType.name} ${row.primaryId}`,
    title: named ? displayTitle : row.primaryId,
    ...(detail ? { detail: truncate(detail, SEARCH_DETAIL_MAX_LENGTH) } : {}),
  }
}

/** A property as one line of text, or empty when it is not text or a number. */
function searchText(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return ""
  return String(value).replace(/\s+/g, " ").trim()
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1).trimEnd()}…`
}

function objectRefIdentity(ref: ObjectRef): string {
  return `${encodeURIComponent(ref.objectTypeId)}:${encodeURIComponent(ref.primaryId)}`
}

async function objectFileContentResponse(
  host: SixbHostView,
  context: {
    readonly params: { readonly objectTypeId: string; readonly objectId: string }
    readonly query: unknown
    readonly request: Request
    readonly set: { status?: number | string }
  },
  options: { readonly head?: boolean } = {}
) {
  const sixb = requireRequestSixb(context)

  return createContextualFileContentResponse({
    blobStorage: host.blobStorage,
    query: context.query,
    querySchema: ObjectFileContentQuerySchema,
    request: context.request,
    set: context.set,
    head: options.head,
    hideError: (error) => error instanceof AuthorizationError,
    resolveRoot: async () => {
      const row = await getObjectRow(sixb, context.params)
      if (!row) {
        return null
      }

      return serializeObject(row)
    },
  })
}

export function registerObjectRoutes(app: Elysia, host: SixbHostView) {
  return app
    .get(
      "/api/objects/search",
      async (context) => {
        const { query, set } = context
        try {
          const parsed = ObjectSearchQuerySchema.parse(query)
          const limit = Math.min(parseOptionalInt(parsed.limit) ?? 20, 50)
          if (limit < 1) {
            set.status = 400
            return { error: "Object search limit must be positive" }
          }
          const q = parsed.q ?? ""
          if (q.length === 0 && parsed.objectTypeId === undefined) {
            set.status = 400
            return { error: "Object search needs words to search for, an object type, or both" }
          }
          const items = await searchObjects(
            host,
            requireRequestSixb(context),
            q,
            parsed.objectTypeId,
            limit
          )
          return ObjectSearchResponseSchema.parse({ items })
        } catch (error) {
          return handleObjectQueryError(error, set)
        }
      },
      {
        transform: queryText("q"),
        query: ObjectSearchQuerySchema,
        response: {
          200: ObjectSearchResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
        detail: {
          summary: "Search objects",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "searchObjects",
          security: accessTokenSecurityRequirement("searchObjects"),
        },
      }
    )
    .get(
      "/api/objects",
      async (context) => {
        const { query, set } = context
        const sixb = requireRequestSixb(context)

        try {
          const params = {
            objectTypeIds: query.objectTypeId === undefined ? undefined : [query.objectTypeId],
            idPrefix: query.idPrefix,
            idSuffix: query.idSuffix,
            updatedAfter: query.updatedAfter,
            updatedBefore: query.updatedBefore,
            createdAfter: query.createdAfter,
            createdBefore: query.createdBefore,
            limit: query.limit,
            offset: query.offset,
            orderBy: query.orderBy,
            order: query.order,
          }
          const result = await sixb.objects.list(params)

          return {
            objects: result.objects.map(serializeObject),
            hasMore: result.hasMore,
            total: result.total,
          }
        } catch (error) {
          if (error instanceof AuthorizationError) {
            set.status = 403
            return { error: error.message }
          }

          set.status = 400
          return { error: error instanceof Error ? error.message : String(error) }
        }
      },
      {
        query: ObjectsQuerySchema,
        response: {
          200: ObjectListResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
        error: ({ code, error, set }) => {
          if (code !== "VALIDATION" || error.type !== "query") return

          set.status = 400
          return { error: error.all[0]?.message ?? "Invalid object list query parameters." }
        },
        detail: {
          summary: "List objects",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "listObjects",
          security: accessTokenSecurityRequirement("listObjects"),
        },
      }
    )
    .post(
      "/api/objects/query",
      async (context) => {
        const { body, set } = context
        try {
          const parsed = ObjectQueryRequestSchema.parse(body) as {
            query: ObjectQuery
            includeTotal?: boolean
          }
          noteRequestSubject(queryStartObjectType(parsed.query))
          const result = await requireRequestSixb(context).objects.executeQuery({
            query: parsed.query,
            includeTotal: parsed.includeTotal,
            signal: context.request.signal,
          })

          return {
            objects: result.objects.map(serializeExpandedObject),
            hasMore: result.hasMore,
            nextPageToken: result.nextPageToken,
            plan: serializePlan(result.plan),
            ...(result.total === undefined ? {} : { total: result.total }),
          }
        } catch (error) {
          return handleObjectQueryError(error, set)
        }
      },
      {
        detail: {
          summary: "Query objects",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "queryObjects",
          security: accessTokenSecurityRequirement("queryObjects"),
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ObjectQueryRequest" },
              },
            },
          },
          responses: {
            200: {
              description: "Response for status 200",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryResponse" },
                },
              },
            },
            400: {
              description: "Response for status 400",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryErrorResponse" },
                },
              },
            },
            403: {
              description: "Response for status 403",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
            429: {
              description: "AI usage limit exceeded or unavailable",
              headers: {
                "Retry-After": {
                  description: "Seconds until the budget period resets, when known",
                  schema: { type: "integer" },
                },
              },
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/AiUsageLimitErrorResponse" },
                },
              },
            },
            500: {
              description: "Response for status 500",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
          },
        },
      }
    )
    .post(
      "/api/objects/query/links",
      async (context) => {
        const { body, set } = context
        try {
          const parsed = ObjectQueryLinksRequestSchema.parse(body) as {
            query: ObjectQuery
            direction: "outgoing" | "incoming" | "both"
            linkId?: string
            includeObjects: boolean
            pageSize: number
            pageToken?: string
          }
          const result = await requireRequestSixb(context).objects.queryLinks(parsed)

          return {
            objects: result.objects.map(serializeObject),
            links: result.links.map(serializeObjectLink),
            hasMore: result.hasMore,
            ...(result.nextPageToken === undefined ? {} : { nextPageToken: result.nextPageToken }),
          }
        } catch (error) {
          return handleObjectQueryError(error, set)
        }
      },
      {
        detail: {
          summary: "Query object links",
          tags: [OPENAPI_TAGS.links.name],
          operationId: "queryObjectLinks",
          security: accessTokenSecurityRequirement("queryObjectLinks"),
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ObjectQueryLinksRequest" },
              },
            },
          },
          responses: {
            200: {
              description: "Response for status 200",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryLinksResponse" },
                },
              },
            },
            400: {
              description: "Response for status 400",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryErrorResponse" },
                },
              },
            },
            403: {
              description: "Response for status 403",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
            500: {
              description: "Response for status 500",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
          },
        },
      }
    )
    .post(
      "/api/objects/query/count",
      async (context) => {
        const { body, set } = context
        try {
          const parsed = ObjectQueryCountRequestSchema.parse(body) as {
            query: ObjectQuery
          }
          noteRequestSubject(queryStartObjectType(parsed.query))
          const result = await requireRequestSixb(context).objects.count({ query: parsed.query })

          return {
            count: result.count,
            plan: serializePlan(result.plan),
          }
        } catch (error) {
          return handleObjectQueryError(error, set)
        }
      },
      {
        detail: {
          summary: "Count objects",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "countObjects",
          security: accessTokenSecurityRequirement("countObjects"),
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ObjectQueryCountRequest" },
              },
            },
          },
          responses: {
            200: {
              description: "Response for status 200",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryCountResponse" },
                },
              },
            },
            400: {
              description: "Response for status 400",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryErrorResponse" },
                },
              },
            },
            403: {
              description: "Response for status 403",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
            429: {
              description: "AI usage limit exceeded or unavailable",
              headers: {
                "Retry-After": {
                  description: "Seconds until the budget period resets, when known",
                  schema: { type: "integer" },
                },
              },
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/AiUsageLimitErrorResponse" },
                },
              },
            },
            500: {
              description: "Response for status 500",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
          },
        },
      }
    )
    .post(
      "/api/objects/query/exists",
      async (context) => {
        const { body, set } = context
        try {
          const parsed = ObjectQueryExistsRequestSchema.parse(body) as {
            query: ObjectQuery
          }
          noteRequestSubject(queryStartObjectType(parsed.query))
          const result = await requireRequestSixb(context).objects.exists({ query: parsed.query })

          return {
            exists: result.exists,
            plan: serializePlan(result.plan),
          }
        } catch (error) {
          return handleObjectQueryError(error, set)
        }
      },
      {
        detail: {
          summary: "Check object existence",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "existsObjects",
          security: accessTokenSecurityRequirement("existsObjects"),
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ObjectQueryExistsRequest" },
              },
            },
          },
          responses: {
            200: {
              description: "Response for status 200",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryExistsResponse" },
                },
              },
            },
            400: {
              description: "Response for status 400",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryErrorResponse" },
                },
              },
            },
            403: {
              description: "Response for status 403",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
            429: {
              description: "AI usage limit exceeded or unavailable",
              headers: {
                "Retry-After": {
                  description: "Seconds until the budget period resets, when known",
                  schema: { type: "integer" },
                },
              },
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/AiUsageLimitErrorResponse" },
                },
              },
            },
            500: {
              description: "Response for status 500",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
          },
        },
      }
    )
    .post(
      "/api/objects/query/facets",
      async (context) => {
        const { body, set } = context
        try {
          const parsed = ObjectQueryFacetsRequestSchema.parse(body) as {
            query: ObjectQuery
            facets: { propertyId: string; limit: number }[]
          }
          noteRequestSubject(queryStartObjectType(parsed.query))
          const result = await requireRequestSixb(context).objects.facet({
            query: parsed.query,
            facets: parsed.facets,
          })

          return {
            total: result.total,
            facets: result.facets,
            plan: serializePlan(result.plan),
          }
        } catch (error) {
          return handleObjectQueryError(error, set)
        }
      },
      {
        detail: {
          summary: "Facet objects",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "facetObjects",
          security: accessTokenSecurityRequirement("facetObjects"),
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ObjectQueryFacetsRequest" },
              },
            },
          },
          responses: {
            200: {
              description: "Response for status 200",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryFacetsResponse" },
                },
              },
            },
            400: {
              description: "Response for status 400",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ObjectQueryErrorResponse" },
                },
              },
            },
            403: {
              description: "Response for status 403",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
            500: {
              description: "Response for status 500",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                },
              },
            },
          },
        },
      }
    )
    .get(
      "/api/objects/:objectTypeId/:objectId/files/content",
      (context) => objectFileContentResponse(host, context),
      {
        params: ObjectParamsSchema,
        // Register the loose query so framework validation only requires `path`;
        // the handler applies the stricter `^/properties` check and returns a
        // consistent `{ error }` 400. Registering the strict schema here would
        // make Elysia emit its own 422 validation body, breaking that contract.
        query: ObjectFileContentRouteQuerySchema,
        // No top-level `response` map: Elysia's OpenAPI builder resets responses
        // to JSON-only whenever one is present, which would erase the binary
        // `application/octet-stream` bodies. Declaring every status in
        // `detail.responses` keeps the binary content in the spec.
        detail: {
          summary: "Get object file content",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "getObjectFileContent",
          security: accessTokenSecurityRequirement("getObjectFileContent"),
          responses: fileContentGetResponses(),
        },
      }
    )
    .head(
      "/api/objects/:objectTypeId/:objectId/files/content",
      (context) => objectFileContentResponse(host, context, { head: true }),
      {
        params: ObjectParamsSchema,
        // See the GET route: register the loose query so the handler owns the
        // strict `^/properties` check and its consistent 400.
        query: ObjectFileContentRouteQuerySchema,
        // See the GET route: no top-level `response` map, so the binary responses
        // declared in `detail.responses` survive into the spec.
        detail: {
          summary: "Head object file content",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "headObjectFileContent",
          security: accessTokenSecurityRequirement("headObjectFileContent"),
          responses: fileContentHeadResponses(),
        },
      }
    )
    .get(
      "/api/objects/:objectTypeId/:objectId",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)

        try {
          const row = await getObjectRow(sixb, params)
          if (!row) {
            set.status = 404
            return { error: "Object not found" }
          }

          return serializeObject(row)
        } catch (error) {
          // Identity reads hide existence: forbidden and missing look the same.
          if (error instanceof AuthorizationError) {
            set.status = 404
            return { error: "Object not found" }
          }

          throw error
        }
      },
      {
        params: ObjectParamsSchema,
        response: { 200: TwinObjectSchema, 404: ErrorResponseSchema },
        detail: {
          summary: "Get object by id",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "getObject",
          security: accessTokenSecurityRequirement("getObject"),
        },
      }
    )
    .get(
      "/api/objects/:objectTypeId/:objectId/lineage",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)

        try {
          const objectType = sixb.objects.getTypeById(params.objectTypeId)
          const lineage = objectType
            ? await sixb.objects(objectType).lineage(params.objectId)
            : null
          if (lineage) return ObjectLineageSchema.parse(lineage)
        } catch (error) {
          // Identity reads hide existence: forbidden and missing look the same.
          if (!(error instanceof AuthorizationError)) throw error
        }

        set.status = 404
        return { error: "Object not found" }
      },
      {
        params: ObjectParamsSchema,
        response: { 200: ObjectLineageSchema, 404: ErrorResponseSchema },
        detail: {
          summary: "Get where an object's values come from",
          description:
            "What makes the object exist and what decided each property it holds, for the current state. Steps the caller cannot view are left out and counted in `restricted`.",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "getObjectLineage",
          security: accessTokenSecurityRequirement("getObjectLineage"),
        },
      }
    )
    .post(
      "/api/objects/:objectTypeId/by/:propertyId",
      async (context) => {
        const { params, body, set } = context
        const sixb = requireRequestSixb(context)

        try {
          const row = await sixb.objects.getBy(params.objectTypeId, params.propertyId, body.value)
          if (!row) return handleRouteError(noHolderError(), set)

          return serializeObject(row)
        } catch (error) {
          if (!(error instanceof AuthorizationError)) return handleRouteError(error, set)

          // A type the caller cannot view looks missing, like `getObject`. On a type it views, the
          // refusal depends only on the request, as for a filter on a marked property.
          if (!sixb.objects.getTypeById(params.objectTypeId)) {
            return handleRouteError(noHolderError(), set)
          }

          set.status = 403
          return { error: error.message }
        }
      },
      {
        params: UniquePropertyParamsSchema,
        body: GetObjectByUniquePropertyBodySchema,
        response: {
          200: TwinObjectSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ObjectLookupNotFoundResponseSchema,
        },
        detail: {
          summary: "Get object by a unique property",
          description:
            "Returns the object of exactly this type that holds the value, compared as writes store it.",
          tags: [OPENAPI_TAGS.objects.name],
          operationId: "getObjectByUniqueProperty",
          security: accessTokenSecurityRequirement("getObjectByUniqueProperty"),
        },
      }
    )
}
