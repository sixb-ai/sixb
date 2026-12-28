import { VECTOR_INDEXING_FAILURE_CODES } from "@sixb/core/storage"
import { z } from "zod"
import { DefinitionFolderSchema } from "./common"

export const ObjectTypeParamsSchema = z.object({ objectTypeId: z.string().min(1) })

export const RetryFailedVectorsBodySchema = z
  .object({
    code: z
      .enum(VECTOR_INDEXING_FAILURE_CODES)
      .optional()
      .describe("Only failures of this code; every failure when omitted."),
  })
  .default({})

export const RetryFailedVectorsResponseSchema = z.object({
  retried: z.number().int().nonnegative(),
})

export const PropertyDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  mode: z.enum(["static", "telemetry"]).optional(),
  required: z.boolean().optional(),
  nullable: z.boolean().optional(),
  primary: z.boolean().optional(),
  unique: z.boolean().optional(),
  semanticType: z.string().optional(),
  schema: z.unknown(),
  query: z
    .object({
      searchable: z.boolean().optional(),
      filterable: z.boolean().optional(),
      sortable: z.boolean().optional(),
      text: z.boolean().optional(),
      exact: z.boolean().optional(),
      facet: z.boolean().optional(),
      weight: z.number().optional(),
    })
    .optional(),
})

export const PropertyQueryCapabilitiesSchema = z
  .object({
    operators: z.array(z.enum(["eq", "neq", "lt", "lte", "gt", "gte", "in", "exists", "contains"])),
    sortable: z.boolean(),
    facet: z.boolean(),
    text: z.boolean(),
  })
  .describe(
    "What object queries accept for this property, resolved from its schema and query metadata."
  )

export const ObjectPropertyDefinitionSchema = PropertyDefinitionSchema.extend({
  computed: z
    .object({
      formula: z
        .string()
        .optional()
        .describe(
          "The formula as text: `round(quantity × unitPrice, 2)`. Absent for a marked property: an object's lineage gives it to a caller cleared for it."
        ),
      reads: z.array(z.string()).describe("The properties the formula reads."),
    })
    .optional()
    .describe("Set when a formula gives the property its value: no Action or write may."),
  capabilities: PropertyQueryCapabilitiesSchema,
})

export const LinkDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  targetObjectTypeId: z.union([z.string(), z.array(z.string())]),
  cardinality: z.enum(["one", "many"]).optional(),
  properties: z.array(PropertyDefinitionSchema).optional(),
})

export const ActionParamSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  nullable: z.boolean().optional(),
  semanticType: z.string().optional(),
  schema: z.unknown(),
})

export const ActionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  params: z.array(ActionParamSchema),
})

export const ObjectTypeSchema = z.object({
  id: z.string(),
  folder: DefinitionFolderSchema,
  name: z.string(),
  description: z.string().optional(),
  extends: z.string().optional(),
  implements: z.array(z.string()).optional(),
  properties: z.array(ObjectPropertyDefinitionSchema),
  search: z
    .object({
      title: z.string().optional(),
      defaultText: z.array(z.string()).optional(),
      exact: z.array(z.string()).optional(),
      vectors: z
        .record(
          z.string(),
          z.object({
            source: z.array(z.string()),
            model: z.object({
              providerId: z.string(),
              modelId: z.string(),
              dimensions: z.number().int().positive(),
              inputMode: z.enum(["symmetric", "asymmetric"]).optional(),
              representation: z
                .object({ name: z.string(), version: z.string().optional() })
                .optional(),
            }),
          })
        )
        .optional(),
    })
    .optional(),
  links: z.array(LinkDefinitionSchema),
  actions: z.array(ActionSchema),
})
