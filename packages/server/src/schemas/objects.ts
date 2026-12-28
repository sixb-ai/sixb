import type { ElysiaOpenAPIConfig } from "@elysiajs/openapi"
import { ARTIFACT_LIMITS } from "@sixb/core/artifacts"
import { z } from "zod"
import { zodToJsonSchema } from "zod-to-json-schema"
import { ArtifactErrorResponseSchema } from "./artifacts"
import { UserProfileSchema } from "./auth"
import {
  AiUsageLimitErrorResponseSchema,
  ErrorResponseSchema,
  jsonValueOpenApiOverride,
  JsonValueSchema,
  RedactionsSchema,
} from "./common"

type OpenApiSchema = NonNullable<
  NonNullable<NonNullable<ElysiaOpenAPIConfig["documentation"]>["components"]>["schemas"]
>[string]
// The plugin supports both dialects; nullable identifies the 3.0 schemas we emit.
type OpenApi3Schema = Extract<OpenApiSchema, { nullable?: boolean }>
type OpenApiSchemas = Record<string, OpenApi3Schema>

export const ObjectParamsSchema = z.object({
  objectTypeId: z.string().min(1),
  objectId: z.string().min(1),
})

export const ObjectSearchQuerySchema = z.object({
  /** Left out or empty, it lists `objectTypeId`'s objects, the most recently changed first. */
  q: z.string().trim().max(200).optional(),
  /** Only objects of this type. */
  objectTypeId: z.string().min(1).optional(),
  limit: z.string().regex(/^\d+$/).optional(),
})

export const ObjectSearchResponseSchema = z.object({
  items: z.array(
    z.object({
      ref: z.object({
        objectTypeId: z.string(),
        primaryId: z.string(),
      }),
      label: z.string(),
      /** The object's search title, or its primary id without one. */
      title: z.string(),
      /** Another of its text fields, such as an email beside a name, to tell matches apart. */
      detail: z.string().optional(),
    })
  ),
})

const OBJECT_LIST_MAX_LIMIT = 1_000
const Rfc3339DateSchema = z.string().datetime({ offset: true })

function objectListDateSchema(parameter: string) {
  return z
    .string()
    .refine((value) => Rfc3339DateSchema.safeParse(value).success, {
      message: `Invalid query parameter '${parameter}': expected an RFC 3339 timestamp.`,
    })
    .transform((value) => new Date(value))
}

const ObjectListLimitSchema = z
  .string()
  .refine(
    (value) => {
      if (!/^\d+$/.test(value)) return false
      const parsed = Number(value)
      return Number.isSafeInteger(parsed) && parsed <= OBJECT_LIST_MAX_LIMIT
    },
    {
      message: `Invalid query parameter 'limit': expected an integer between 0 and ${OBJECT_LIST_MAX_LIMIT}.`,
    }
  )
  .transform(Number)

const ObjectListOffsetSchema = z
  .string()
  .refine((value) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)), {
    message: "Invalid query parameter 'offset': expected a non-negative safe integer.",
  })
  .transform(Number)

export const ObjectsQuerySchema = z
  .object({
    objectTypeId: z.string().optional(),
    idPrefix: z.string().optional(),
    idSuffix: z.string().optional(),
    updatedAfter: objectListDateSchema("updatedAfter").optional(),
    updatedBefore: objectListDateSchema("updatedBefore").optional(),
    createdAfter: objectListDateSchema("createdAfter").optional(),
    createdBefore: objectListDateSchema("createdBefore").optional(),
    limit: ObjectListLimitSchema.optional(),
    offset: ObjectListOffsetSchema.optional(),
    orderBy: z
      .enum(["createdAt", "updatedAt", "primaryId"], {
        errorMap: () => ({
          message:
            "Invalid query parameter 'orderBy': expected one of createdAt, updatedAt, or primaryId.",
        }),
      })
      .optional(),
    order: z
      .enum(["asc", "desc"], {
        errorMap: () => ({
          message: "Invalid query parameter 'order': expected 'asc' or 'desc'.",
        }),
      })
      .optional(),
  })
  .superRefine((query, context) => {
    if (query.updatedAfter && query.updatedBefore && query.updatedAfter > query.updatedBefore) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["updatedAfter"],
        message:
          "Invalid query parameter range: 'updatedAfter' must be before or equal to 'updatedBefore'.",
      })
    }
    if (query.createdAfter && query.createdBefore && query.createdAfter > query.createdBefore) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["createdAfter"],
        message:
          "Invalid query parameter range: 'createdAfter' must be before or equal to 'createdBefore'.",
      })
    }
  })

export const UniquePropertyParamsSchema = z.object({
  objectTypeId: z.string().min(1),
  propertyId: z.string().min(1),
})

export const GetObjectByUniquePropertyBodySchema = z.object({
  value: z
    .unknown()
    .describe("A value of the unique property, as a write would give it: a date as an ISO string."),
})

/** Each predicate's shape, which a refused one names instead of zod's "Invalid input". */
const PREDICATE_SHAPES: Readonly<Record<string, string>> = {
  and: '{"op":"and","items":[<predicate>, ...]}',
  or: '{"op":"or","items":[<predicate>, ...]}',
  not: '{"op":"not","item":<predicate>}',
  ...Object.fromEntries(
    ["eq", "neq", "lt", "lte", "gt", "gte"].map((op) => [
      op,
      `{"op":"${op}","propertyId":"<property>","value":<value>}`,
    ])
  ),
  in: '{"op":"in","propertyId":"<property>","values":[<value>, ...]}',
  exists: '{"op":"exists","propertyId":"<property>","value":true}',
  contains: '{"op":"contains","propertyId":"<property>","value":<value>}',
}

/**
 * A refused predicate says the shape its op takes. When the predicate is right and one nested in
 * it is not, it passes on the nested one's message with where it is, so the deepest mistake is
 * the one named.
 */
const predicateErrorMap: z.ZodErrorMap = (issue, ctx) => {
  if (issue.code !== "invalid_union") return { message: ctx.defaultError }
  const op =
    typeof ctx.data === "object" && ctx.data !== null && "op" in ctx.data
      ? (ctx.data as { readonly op: unknown }).op
      : undefined
  const shape = typeof op === "string" ? PREDICATE_SHAPES[op] : undefined
  if (shape === undefined) {
    const ops = Object.keys(PREDICATE_SHAPES).map((name) => `'${name}'`)
    return { message: `A predicate's op is one of ${ops.join(", ")}.` }
  }

  const branch = issue.unionErrors.find(
    (error) =>
      !error.issues.some(
        (refused) => refused.path.length === issue.path.length + 1 && refused.path.at(-1) === "op"
      )
  )
  // Only a predicate nested in this one, under `items` or `item`: a refused value says less.
  const nested = branch?.issues.find((candidate) => {
    const key = candidate.path[issue.path.length]
    const depth = candidate.path.length - issue.path.length
    return (
      candidate.code === "invalid_union" &&
      ((key === "items" && depth === 2) || (key === "item" && depth === 1))
    )
  })
  if (nested !== undefined) {
    const where = nested.path
      .slice(issue.path.length)
      .map((segment) => (typeof segment === "number" ? `[${segment}]` : `.${segment}`))
      .join("")
      .replace(/^\./, "")
    return { message: `${where}: ${nested.message}` }
  }
  return { message: `Predicate op '${op}' takes ${shape}.` }
}

export const ObjectQueryPredicateSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union(
    [
      z
        .object({
          op: z.enum(["and", "or"]),
          items: z.array(ObjectQueryPredicateSchema),
        })
        .strict(),
      z
        .object({
          op: z.literal("not"),
          item: ObjectQueryPredicateSchema,
        })
        .strict(),
      z
        .object({
          op: z.enum(["eq", "neq", "lt", "lte", "gt", "gte"]),
          propertyId: z.string().min(1),
          value: JsonValueSchema,
        })
        .strict(),
      z
        .object({
          op: z.literal("in"),
          propertyId: z.string().min(1),
          values: z.array(JsonValueSchema),
        })
        .strict(),
      z
        .object({
          op: z.literal("exists"),
          propertyId: z.string().min(1),
          value: z.boolean(),
        })
        .strict(),
      z
        .object({
          op: z.literal("contains"),
          propertyId: z.string().min(1),
          value: JsonValueSchema,
        })
        .strict(),
    ],
    { errorMap: predicateErrorMap }
  )
)

export const ObjectQuerySortFieldSchema = z.union([
  z
    .object({
      kind: z.literal("property"),
      propertyId: z.string().min(1),
      direction: z.enum(["asc", "desc"]).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("relevance"),
      direction: z.enum(["asc", "desc"]).optional(),
    })
    .strict(),
])

export const ObjectExpansionSchema: z.ZodType<unknown> = z.lazy(() =>
  z
    .object({
      linkId: z.string().min(1),
      direction: z.enum(["outgoing", "incoming"]),
      sourceObjectTypeId: z.string().min(1).optional(),
      limit: z.number().int().nonnegative().optional(),
      orderBy: z.array(ObjectQuerySortFieldSchema).optional(),
      expand: z.array(ObjectExpansionSchema).optional(),
      users: z.array(z.string().min(1)).optional(),
    })
    .strict()
)

export const ObjectQuerySchema: z.ZodType<unknown> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("start"),
        objectTypeId: z.string().min(1),
        includeSubtypes: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("refs"),
        refs: z.array(
          z
            .object({
              objectTypeId: z.string().min(1),
              primaryId: z.string().min(1),
            })
            .strict()
        ),
      })
      .strict(),
    z
      .object({
        kind: z.literal("filter"),
        input: ObjectQuerySchema,
        predicate: ObjectQueryPredicateSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("text"),
        input: ObjectQuerySchema,
        query: z.string(),
        fields: z.array(z.string().min(1)).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("vector"),
        input: ObjectQuerySchema,
        vector: z.string().min(1).max(8000),
        profile: z.string().min(1),
        k: z.number().int().positive(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("rerank"),
        input: ObjectQuerySchema,
        model: z.object({ provider: z.string().min(1), modelId: z.string().min(1) }).strict(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("traverse"),
        input: ObjectQuerySchema,
        linkId: z.string().min(1),
        direction: z.enum(["outgoing", "incoming"]),
        sourceObjectTypeId: z.string().min(1).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("set"),
        op: z.enum(["union", "intersect", "subtract"]),
        inputs: z.array(ObjectQuerySchema),
      })
      .strict(),
    z
      .object({
        kind: z.literal("sort"),
        input: ObjectQuerySchema,
        fields: z.array(ObjectQuerySortFieldSchema),
      })
      .strict(),
    z
      .object({
        kind: z.literal("limit"),
        input: ObjectQuerySchema,
        limit: z.number().int().nonnegative(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("page"),
        input: ObjectQuerySchema,
        pageSize: z.number().int().positive(),
        pageToken: z.string().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("project"),
        input: ObjectQuerySchema,
        properties: z.array(z.string().min(1)).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("expand"),
        input: ObjectQuerySchema,
        expansions: z.array(ObjectExpansionSchema),
        users: z.array(z.string().min(1)).optional(),
      })
      .strict(),
  ])
)

export const ObjectQueryRequestSchema = z
  .object({
    query: ObjectQuerySchema,
    includeTotal: z.boolean().optional(),
  })
  .strict()

export const ObjectQueryCountRequestSchema = z
  .object({
    query: ObjectQuerySchema,
  })
  .strict()

export const ObjectQueryExistsRequestSchema = z
  .object({
    query: ObjectQuerySchema,
  })
  .strict()

export const ObjectQueryFacetRequestSchema = z
  .object({
    propertyId: z.string().min(1),
    limit: z.number().int().positive(),
  })
  .strict()

export const ObjectQueryFacetsRequestSchema = z
  .object({
    query: ObjectQuerySchema,
    facets: z.array(ObjectQueryFacetRequestSchema).min(1),
  })
  .strict()

export const ObjectQueryLinksRequestSchema = z
  .object({
    query: ObjectQuerySchema,
    direction: z.enum(["outgoing", "incoming", "both"]).default("both"),
    linkId: z.string().min(1).optional(),
    includeObjects: z.boolean().default(false),
    pageSize: z.number().int().positive().max(1_000).default(100),
    pageToken: z.string().min(1).optional(),
  })
  .strict()

export const TwinObjectSchema = z.object({
  score: z.number().finite().optional(),
  primaryId: z.string(),
  objectTypeId: z.string(),
  properties: z.record(z.unknown()),
  redactions: RedactionsSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const ObjectListResponseSchema = z.object({
  objects: z.array(TwinObjectSchema),
  hasMore: z.boolean(),
  total: z.number(),
})

const anyJsonValueSchema = {}
const stringArraySchema = {
  type: "array",
  items: { type: "string", minLength: 1 },
} satisfies OpenApi3Schema
const objectQueryRef = { $ref: "#/components/schemas/ObjectQuery" }
const objectQueryPredicateRef = { $ref: "#/components/schemas/ObjectQueryPredicate" }
const objectQuerySortFieldRef = { $ref: "#/components/schemas/ObjectQuerySortField" }
const objectExpansionRef = { $ref: "#/components/schemas/ObjectExpansion" }
const objectRefSchemaRef = { $ref: "#/components/schemas/ObjectRef" }

/**
 * zod-to-json-schema currently drops recursive z.lazy schemas when the server's
 * OpenAPI config inlines refs. Keep the HTTP validator above in Zod, and provide
 * the recursive request contract directly for generated clients and docs.
 */
/** What every artifact query result names: the types it returns, and every type it reads. */
const artifactQueryShape = {
  resultObjectTypeIds: {
    type: "array",
    items: { type: "string" },
    description: "The object types the query returns",
  },
  readObjectTypeIds: {
    type: "array",
    items: { type: "string" },
    description:
      "Every object type the query reads: where it starts, and what it traverses or expands",
  },
} satisfies Record<string, OpenApi3Schema>

/** By property id: what each property holds. */
const artifactQueryProperties = {
  type: "object",
  additionalProperties: { $ref: "#/components/schemas/ArtifactQueryProperty" },
} satisfies OpenApi3Schema

export const ObjectQueryOpenApiSchemas: OpenApiSchemas = {
  ErrorResponse: {
    type: "object",
    required: ["error"],
    additionalProperties: false,
    properties: {
      error: { type: "string" },
    },
  },
  // Values omitted because the caller lacks a clearance for their markings.
  Redactions: {
    type: "object",
    additionalProperties: {
      type: "object",
      required: ["reason"],
      additionalProperties: false,
      properties: { reason: { type: "string", enum: ["missing_clearance"] } },
    },
  },
  ObjectQueryObject: {
    type: "object",
    required: ["primaryId", "objectTypeId", "properties", "createdAt", "updatedAt"],
    additionalProperties: false,
    properties: {
      score: { type: "number" },
      primaryId: { type: "string" },
      objectTypeId: { type: "string" },
      properties: { type: "object", additionalProperties: true },
      redactions: { $ref: "#/components/schemas/Redactions" },
      createdAt: { type: "string" },
      updatedAt: { type: "string" },
      // Populated only on the query route, by an `expand` node: linked objects
      // keyed by link id. Recursive (nested expands), so the value references
      // ObjectQueryObject again. `linkProperties` carries relationship metadata
      // on an expanded child.
      links: {
        type: "object",
        additionalProperties: { $ref: "#/components/schemas/ObjectQueryLinkValue" },
      },
      linkProperties: { type: "object", additionalProperties: true },
      // Populated only on the query route, by an `expand` node naming user properties: member
      // profiles keyed by property id. Absent entries were not readable.
      users: {
        type: "object",
        additionalProperties: { $ref: "#/components/schemas/ObjectQueryUserValue" },
      },
    },
  },
  // One expanded link value: a single child ("one" cardinality, or null when
  // absent), or an array of children ("many"). Recurses through ObjectQueryObject.
  ObjectQueryLinkValue: {
    oneOf: [
      { $ref: "#/components/schemas/ObjectQueryObject" },
      { type: "array", items: { $ref: "#/components/schemas/ObjectQueryObject" } },
    ],
    nullable: true,
  },
  // One expanded user property: a profile (or null) for a reference, an array for an array of them.
  ObjectQueryUserValue: {
    oneOf: [
      { $ref: "#/components/schemas/UserProfile" },
      { type: "array", items: { $ref: "#/components/schemas/UserProfile" } },
    ],
    nullable: true,
  },
  UserProfile: zodToJsonSchema(UserProfileSchema, {
    target: "openApi3",
    $refStrategy: "none",
  }) as OpenApi3Schema,
  ObjectQueryIssue: {
    type: "object",
    required: ["path", "code", "message"],
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      code: { type: "string" },
      message: { type: "string" },
    },
  },
  ObjectQueryPlanSummary: {
    type: "object",
    required: ["mode", "providerIssues", "fallbackIssues", "issues"],
    additionalProperties: false,
    properties: {
      readObjectTypeIds: {
        type: "array",
        items: { type: "string" },
        description:
          "Every object type the query reads: where it starts, and what it traverses or expands",
      },
      mode: { type: "string", enum: ["pushdown", "fallback", "pipeline", "rejected"] },
      providerIssues: {
        type: "array",
        items: { $ref: "#/components/schemas/ObjectQueryIssue" },
      },
      fallbackIssues: {
        type: "array",
        items: { $ref: "#/components/schemas/ObjectQueryIssue" },
      },
      issues: {
        type: "array",
        items: { $ref: "#/components/schemas/ObjectQueryIssue" },
      },
      fallback: {
        type: "object",
        required: ["maxRows", "requiresExplicitBound"],
        additionalProperties: false,
        properties: {
          maxRows: { type: "number" },
          requiresExplicitBound: { type: "boolean" },
        },
      },
    },
  },
  ObjectQueryResponse: {
    type: "object",
    required: ["objects", "hasMore", "plan"],
    additionalProperties: false,
    properties: {
      objects: {
        type: "array",
        items: { $ref: "#/components/schemas/ObjectQueryObject" },
      },
      hasMore: { type: "boolean" },
      total: { type: "number" },
      nextPageToken: { type: "string" },
      plan: { $ref: "#/components/schemas/ObjectQueryPlanSummary" },
    },
  },
  ObjectQueryCountResponse: {
    type: "object",
    required: ["count", "plan"],
    additionalProperties: false,
    properties: {
      count: { type: "number" },
      plan: { $ref: "#/components/schemas/ObjectQueryPlanSummary" },
    },
  },
  ObjectQueryExistsResponse: {
    type: "object",
    required: ["exists", "plan"],
    additionalProperties: false,
    properties: {
      exists: { type: "boolean" },
      plan: { $ref: "#/components/schemas/ObjectQueryPlanSummary" },
    },
  },
  ObjectQueryFacetBucket: {
    type: "object",
    required: ["value", "count"],
    additionalProperties: false,
    properties: {
      value: anyJsonValueSchema,
      count: { type: "number" },
    },
  },
  ObjectQueryFacetResult: {
    type: "object",
    required: ["propertyId", "buckets"],
    additionalProperties: false,
    properties: {
      propertyId: { type: "string" },
      buckets: {
        type: "array",
        items: { $ref: "#/components/schemas/ObjectQueryFacetBucket" },
      },
    },
  },
  ObjectQueryFacetsResponse: {
    type: "object",
    required: ["total", "facets", "plan"],
    additionalProperties: false,
    properties: {
      total: { type: "number" },
      facets: {
        type: "array",
        items: { $ref: "#/components/schemas/ObjectQueryFacetResult" },
      },
      plan: { $ref: "#/components/schemas/ObjectQueryPlanSummary" },
    },
  },
  ArtifactErrorResponse: zodToJsonSchema(ArtifactErrorResponseSchema, {
    target: "openApi3",
    $refStrategy: "none",
  }) as OpenApi3Schema,
  // A query an artifact version holds, run as the caller: its rows, typed as the query route
  // types them, or its facets.
  ArtifactQueryResponse: {
    oneOf: [
      {
        type: "object",
        required: [
          "kind",
          "objects",
          "total",
          "truncated",
          "resultObjectTypeIds",
          "readObjectTypeIds",
          "schema",
        ],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["objects"] },
          objects: {
            type: "array",
            items: { $ref: "#/components/schemas/ObjectQueryObject" },
            description: `The rows as the caller reads them, at most ${ARTIFACT_LIMITS.maxQueryRows}: a marked property they are not cleared for is left out and listed in redactions`,
          },
          total: { type: "number", description: "Every row the query matches for the caller" },
          truncated: { type: "boolean", description: "Whether rows past the cap are left out" },
          ...artifactQueryShape,
          schema: { $ref: "#/components/schemas/ArtifactQuerySchema" },
        },
      },
      {
        type: "object",
        required: ["kind", "total", "facets", "resultObjectTypeIds", "readObjectTypeIds", "schema"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["facets"] },
          total: { type: "number", description: "Every row the query matches for the caller" },
          facets: {
            type: "array",
            items: { $ref: "#/components/schemas/ObjectQueryFacetResult" },
          },
          ...artifactQueryShape,
          schema: { $ref: "#/components/schemas/ArtifactQuerySchema" },
        },
      },
    ],
  },
  ArtifactQuerySchema: {
    type: "object",
    description:
      "What each value of a row holds, from the ontology as the caller may view it: a property their view leaves out is absent",
    required: ["properties", "links"],
    additionalProperties: false,
    properties: {
      properties: {
        ...artifactQueryProperties,
        description:
          "The properties of the types the query returns, by id; the first type's when two disagree",
      },
      links: {
        type: "object",
        description:
          "By link id, for each link the query expands on its rows: the properties of what it reaches",
        additionalProperties: {
          type: "object",
          required: ["properties"],
          additionalProperties: false,
          properties: { properties: artifactQueryProperties },
        },
      },
    },
  },
  ArtifactQueryProperty: {
    type: "object",
    required: ["type"],
    additionalProperties: false,
    properties: {
      type: {
        type: "string",
        enum: [
          "string",
          "integer",
          "double",
          "decimal",
          "boolean",
          "date",
          "timestamp",
          "uuid",
          "fileRef",
          "userRef",
          "groupRef",
          "artifactRef",
          "enum",
          "array",
          "object",
          "map",
        ],
        description: "The property's type, a value type resolved to the schema it names",
      },
      valueType: {
        type: "string",
        enum: ["string", "integer"],
        description: "What an enum's values are",
      },
    },
  },
  ObjectQueryLink: {
    type: "object",
    required: ["source", "linkId", "target", "createdAt", "updatedAt"],
    additionalProperties: false,
    properties: {
      source: objectRefSchemaRef,
      linkId: { type: "string" },
      target: objectRefSchemaRef,
      properties: { type: "object", additionalProperties: true },
      createdAt: { type: "string" },
      updatedAt: { type: "string" },
    },
  },
  ObjectQueryLinksResponse: {
    type: "object",
    required: ["objects", "links", "hasMore"],
    additionalProperties: false,
    properties: {
      objects: {
        type: "array",
        description:
          "Selected objects followed by visible endpoint objects from this link page, de-duplicated. Empty unless includeObjects is true.",
        items: { $ref: "#/components/schemas/ObjectQueryObject" },
      },
      links: {
        type: "array",
        description: "Visible physical links in deterministic identity order.",
        items: { $ref: "#/components/schemas/ObjectQueryLink" },
      },
      hasMore: { type: "boolean" },
      nextPageToken: { type: "string" },
    },
  },
  AiUsageLimitErrorResponse: zodToJsonSchema(AiUsageLimitErrorResponseSchema, {
    target: "openApi3",
    $refStrategy: "none",
    override: jsonValueOpenApiOverride,
  }) as OpenApi3Schema,
  ObjectQueryErrorResponse: {
    type: "object",
    required: ["error"],
    additionalProperties: false,
    properties: {
      error: { type: "string" },
      issues: {
        type: "array",
        items: { $ref: "#/components/schemas/ObjectQueryIssue" },
      },
    },
  },
  ObjectQueryRequest: {
    type: "object",
    required: ["query"],
    additionalProperties: false,
    properties: {
      query: objectQueryRef,
      includeTotal: { type: "boolean" },
    },
  },
  ObjectQueryCountRequest: {
    type: "object",
    required: ["query"],
    additionalProperties: false,
    properties: {
      query: objectQueryRef,
    },
  },
  ObjectQueryExistsRequest: {
    type: "object",
    required: ["query"],
    additionalProperties: false,
    properties: {
      query: objectQueryRef,
    },
  },
  ObjectQueryFacetRequest: {
    type: "object",
    required: ["propertyId", "limit"],
    additionalProperties: false,
    properties: {
      propertyId: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 1 },
    },
  },
  ObjectQueryFacetsRequest: {
    type: "object",
    required: ["query", "facets"],
    additionalProperties: false,
    properties: {
      query: objectQueryRef,
      facets: {
        type: "array",
        minItems: 1,
        items: { $ref: "#/components/schemas/ObjectQueryFacetRequest" },
      },
    },
  },
  ObjectQueryLinksRequest: {
    type: "object",
    required: ["query"],
    additionalProperties: false,
    properties: {
      query: objectQueryRef,
      direction: { type: "string", enum: ["outgoing", "incoming", "both"], default: "both" },
      linkId: { type: "string", minLength: 1 },
      includeObjects: {
        type: "boolean",
        default: false,
        description: "Include selected objects and visible endpoints from the current link page.",
      },
      pageSize: { type: "integer", minimum: 1, maximum: 1_000, default: 100 },
      pageToken: {
        type: "string",
        minLength: 1,
        description:
          "Opaque token from the previous page. The project, normalized query, direction, and linkId must remain unchanged.",
      },
    },
  },
  ObjectRef: {
    type: "object",
    required: ["objectTypeId", "primaryId"],
    additionalProperties: false,
    properties: {
      objectTypeId: { type: "string", minLength: 1 },
      primaryId: { type: "string", minLength: 1 },
    },
  },
  ObjectQuery: {
    oneOf: [
      {
        type: "object",
        required: ["kind", "objectTypeId"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["start"] },
          objectTypeId: { type: "string", minLength: 1 },
          includeSubtypes: { type: "boolean" },
        },
      },
      {
        type: "object",
        required: ["kind", "refs"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["refs"] },
          refs: {
            type: "array",
            minItems: 1,
            description:
              "One to 1,000 unique identities after normalization; duplicate entries are accepted and removed.",
            items: objectRefSchemaRef,
          },
        },
      },
      {
        type: "object",
        required: ["kind", "input", "predicate"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["filter"] },
          input: objectQueryRef,
          predicate: objectQueryPredicateRef,
        },
      },
      {
        type: "object",
        required: ["kind", "input", "query"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["text"] },
          input: objectQueryRef,
          query: { type: "string" },
          fields: stringArraySchema,
        },
      },
      {
        type: "object",
        required: ["kind", "input", "vector", "profile", "k"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["vector"] },
          input: objectQueryRef,
          vector: { type: "string", minLength: 1, maxLength: 8000 },
          profile: { type: "string", minLength: 1 },
          k: { type: "integer", minimum: 1 },
        },
      },
      {
        type: "object",
        required: ["kind", "input", "model"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["rerank"] },
          input: objectQueryRef,
          model: {
            type: "object",
            required: ["provider", "modelId"],
            additionalProperties: false,
            properties: {
              provider: { type: "string", minLength: 1 },
              modelId: { type: "string", minLength: 1 },
            },
          },
        },
      },
      {
        type: "object",
        required: ["kind", "input", "linkId", "direction"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["traverse"] },
          input: objectQueryRef,
          linkId: { type: "string", minLength: 1 },
          direction: { type: "string", enum: ["outgoing", "incoming"] },
          sourceObjectTypeId: { type: "string", minLength: 1 },
        },
      },
      {
        type: "object",
        required: ["kind", "op", "inputs"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["set"] },
          op: { type: "string", enum: ["union", "intersect", "subtract"] },
          inputs: { type: "array", items: objectQueryRef },
        },
      },
      {
        type: "object",
        required: ["kind", "input", "fields"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["sort"] },
          input: objectQueryRef,
          fields: { type: "array", items: objectQuerySortFieldRef },
        },
      },
      {
        type: "object",
        required: ["kind", "input", "limit"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["limit"] },
          input: objectQueryRef,
          limit: { type: "integer", minimum: 0 },
        },
      },
      {
        type: "object",
        required: ["kind", "input", "pageSize"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["page"] },
          input: objectQueryRef,
          pageSize: { type: "integer", minimum: 1 },
          pageToken: { type: "string" },
        },
      },
      {
        type: "object",
        required: ["kind", "input"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["project"] },
          input: objectQueryRef,
          properties: stringArraySchema,
        },
      },
      {
        type: "object",
        required: ["kind", "input", "expansions"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["expand"] },
          input: objectQueryRef,
          expansions: { type: "array", items: objectExpansionRef },
          users: stringArraySchema,
        },
      },
    ],
    discriminator: { propertyName: "kind" },
  },
  ObjectExpansion: {
    type: "object",
    required: ["linkId", "direction"],
    additionalProperties: false,
    properties: {
      linkId: { type: "string", minLength: 1 },
      direction: { type: "string", enum: ["outgoing", "incoming"] },
      sourceObjectTypeId: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 0 },
      orderBy: { type: "array", items: objectQuerySortFieldRef },
      expand: { type: "array", items: objectExpansionRef },
      users: stringArraySchema,
    },
  },
  ObjectQueryPredicate: {
    oneOf: [
      {
        type: "object",
        required: ["op", "items"],
        additionalProperties: false,
        properties: {
          op: { type: "string", enum: ["and", "or"] },
          items: { type: "array", items: objectQueryPredicateRef },
        },
      },
      {
        type: "object",
        required: ["op", "item"],
        additionalProperties: false,
        properties: {
          op: { type: "string", enum: ["not"] },
          item: objectQueryPredicateRef,
        },
      },
      {
        type: "object",
        required: ["op", "propertyId", "value"],
        additionalProperties: false,
        properties: {
          op: { type: "string", enum: ["eq", "neq", "lt", "lte", "gt", "gte"] },
          propertyId: { type: "string", minLength: 1 },
          value: anyJsonValueSchema,
        },
      },
      {
        type: "object",
        required: ["op", "propertyId", "values"],
        additionalProperties: false,
        properties: {
          op: { type: "string", enum: ["in"] },
          propertyId: { type: "string", minLength: 1 },
          values: { type: "array", items: anyJsonValueSchema },
        },
      },
      {
        type: "object",
        required: ["op", "propertyId", "value"],
        additionalProperties: false,
        properties: {
          op: { type: "string", enum: ["exists"] },
          propertyId: { type: "string", minLength: 1 },
          value: { type: "boolean" },
        },
      },
      {
        type: "object",
        required: ["op", "propertyId", "value"],
        additionalProperties: false,
        properties: {
          op: { type: "string", enum: ["contains"] },
          propertyId: { type: "string", minLength: 1 },
          value: anyJsonValueSchema,
        },
      },
    ],
    discriminator: { propertyName: "op" },
  },
  ObjectQuerySortField: {
    oneOf: [
      {
        type: "object",
        required: ["kind", "propertyId"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["property"] },
          propertyId: { type: "string", minLength: 1 },
          direction: { type: "string", enum: ["asc", "desc"] },
        },
      },
      {
        type: "object",
        required: ["kind"],
        additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["relevance"] },
          direction: { type: "string", enum: ["asc", "desc"] },
        },
      },
    ],
    discriminator: { propertyName: "kind" },
  },
}

/** A unique-property lookup's 404. Only the one that found no holder carries the code. */
export const ObjectLookupNotFoundResponseSchema = ErrorResponseSchema.extend({
  code: z
    .enum(["object.not_found"])
    .optional()
    .describe(
      "`object.not_found` when no object visible to the caller holds the value. Other 404s, such as an unknown type, have no code."
    ),
})
