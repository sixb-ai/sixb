import type { DomainEvent } from "@sixb/core"
import { z } from "zod"
import { JsonValueSchema } from "./common"

const PropertyChangesSchema = z
  .record(z.enum(["created", "updated", "cleared"]))
  .describe(
    "The properties the event changed, and how: a creation names each property it sets, a deletion each the object or link held. Values are not included: read the object."
  )
const ObjectPayloadSchema = z.object({
  objectTypeId: z.string(),
  primaryId: z.string(),
  changes: PropertyChangesSchema,
})
const LinkPayloadSchema = z.object({
  sourceTypeId: z.string(),
  sourceId: z.string(),
  linkId: z.string(),
  targetTypeId: z.string(),
  targetId: z.string(),
  changes: PropertyChangesSchema,
})

type OntologyEventType =
  | "object.created"
  | "object.updated"
  | "object.deleted"
  | "link.created"
  | "link.updated"
  | "link.deleted"
  | "telemetry.appended"

type OntologyEventPayloadSchemas = {
  readonly [TType in OntologyEventType]: z.ZodType<
    Extract<DomainEvent, { readonly type: TType }>["payload"],
    z.ZodTypeDef,
    unknown
  >
}

/** Exact public payload shapes for authoritative ontology facts. */
export const ONTOLOGY_EVENT_PAYLOAD_SCHEMAS = {
  "object.created": ObjectPayloadSchema,
  "object.updated": ObjectPayloadSchema,
  "object.deleted": ObjectPayloadSchema,
  "link.created": LinkPayloadSchema,
  "link.updated": LinkPayloadSchema,
  "link.deleted": LinkPayloadSchema,
  "telemetry.appended": z.object({
    objectTypeId: z.string(),
    objectId: z.string(),
    propertyId: z.string(),
    count: z.number().int().positive().describe("How many points the commit appended."),
    from: z.string().describe("The earliest of those points."),
    to: z.string().describe("The latest of those points."),
    latest: z
      .object({ value: JsonValueSchema, at: z.string(), unit: z.string().optional() })
      .describe("The newest point. Read the series' history for the others."),
  }),
} satisfies OntologyEventPayloadSchemas
