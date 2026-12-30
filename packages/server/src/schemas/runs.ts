import type { RunKind } from "@sixb/core"
import type { RunSpanStatus } from "@sixb/core/storage"
import { z } from "zod"

export const RunKindSchema = z.enum([
  "sync",
  "pipeline",
  "projection",
  "workflow",
  "action",
  "webhook",
] as const satisfies readonly RunKind[])

export const ActiveRunSchema = z.object({
  kind: RunKindSchema,
  id: z.string(),
  definitionId: z
    .string()
    .describe("What runs. A webhook is named with its connector: `github/push`."),
  connectionId: z
    .string()
    .optional()
    .describe("The account it reads, on a sync of an OAuth connector."),
  status: z.enum(["queued", "running", "waiting"]),
  startedAt: z.string().describe("When it was queued, until it starts."),
  rowsRead: z.number().optional().describe("How many rows a projection has read."),
  step: z
    .object({ number: z.number(), total: z.number().optional() })
    .optional()
    .describe("The step a pipeline or a workflow is at, from 1."),
  canCancel: z.boolean().describe("Whether you may cancel it."),
})

export const ActiveRunsResponseSchema = z.object({
  runs: z
    .array(ActiveRunSchema)
    .describe("Running first, then queued, then waiting, each the newest first."),
  total: z
    .number()
    .describe("How many there are, those past the first hundred of a kind included."),
})

export const RunDayQuerySchema = z.object({ kind: RunKindSchema })

const RunMarkStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
  "superseded",
] as const satisfies readonly RunSpanStatus[])

export const RunMarkSchema = z.object({
  from: z.string(),
  to: z.string().optional().describe("Absent while the run has not ended."),
  status: RunMarkStatusSchema,
  runs: z
    .number()
    .describe("Runs with one status and less than ten minutes between them share a mark."),
})

export const DefinitionRunDaySchema = z.object({
  definitionId: z.string(),
  total: z.number(),
  failed: z.number(),
  usualMs: z
    .number()
    .optional()
    .describe("The middle duration of the runs that succeeded. Absent under three of them."),
  failing: z
    .object({ since: z.string(), inARow: z.number() })
    .optional()
    .describe("Absent when the latest run to end did not fail."),
  latest: z
    .object({
      status: RunMarkStatusSchema,
      startedAt: z.string(),
      finishedAt: z.string().optional().describe("Absent while it has not ended."),
    })
    .describe("The run that started last."),
  marks: z.array(RunMarkSchema).describe("In the order they started."),
})

export const RunDayResponseSchema = z.object({
  from: z.string(),
  to: z.string(),
  definitions: z.array(DefinitionRunDaySchema).describe("The definitions that ran, by id."),
})
