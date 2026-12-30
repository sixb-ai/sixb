import { LOG_LEVELS, SIXB_RUN_KINDS } from "@sixb/core"
import { z } from "zod"
import { queryList } from "./query-list"

export { LOG_LEVELS, SIXB_RUN_KINDS }

export const SixbRunKindSchema = z.enum(SIXB_RUN_KINDS)
export const LogLevelSchema = z.enum(LOG_LEVELS)
export const LogRunIdSchema = z.string().regex(/\S/, "run id must not be blank")
export const DEFAULT_LOGS_PAGE_LIMIT = 200
export const MAX_LOGS_PAGE_LIMIT = 1_000

export const LogSearchSchema = z
  .string()
  .max(200)
  .describe(
    "Text a line holds, in any case: in its message, its fields, or the ids of its run, step and definition."
  )

const LogsLimitSchema = z.coerce.number().int().positive().max(MAX_LOGS_PAGE_LIMIT)

export const LogsQuerySchema = z
  .object({
    kind: SixbRunKindSchema.optional(),
    runId: LogRunIdSchema.optional(),
    level: LogLevelSchema.optional().describe("This level and those above it."),
    levels: queryList(LogLevelSchema).optional().describe("These levels only, comma-separated."),
    search: LogSearchSchema.optional(),
    from: z
      .string()
      .datetime({ offset: true })
      .optional()
      .describe("Lines stored at this time or later."),
    to: z.string().datetime({ offset: true }).optional().describe("Lines stored before this time."),
    direction: z.enum(["forward", "backward"]).optional(),
    afterCursor: z.string().optional(),
    beforeCursor: z.string().optional(),
    limit: LogsLimitSchema.optional(),
  })
  .superRefine((query, context) => {
    if (query.runId !== undefined && query.kind === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["runId"],
        message: "kind is required when runId is provided",
      })
    }
    if (query.level && query.levels) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "level and levels are mutually exclusive",
      })
    }
    if (query.afterCursor && query.beforeCursor) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "afterCursor and beforeCursor are mutually exclusive",
      })
    }
    if (query.direction === "backward" && query.afterCursor) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["afterCursor"],
        message: "afterCursor cannot be used with backward reads",
      })
    }
    if (query.direction !== "backward" && query.beforeCursor) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["beforeCursor"],
        message: "beforeCursor requires direction=backward",
      })
    }
  })

export const LogLineSchema = z.object({
  level: LogLevelSchema,
  message: z.string(),
  fields: z.record(z.unknown()).optional(),
  at: z.string(),
  context: z.object({
    run: z.object({
      kind: SixbRunKindSchema,
      id: z.string(),
      definitionId: z
        .string()
        .optional()
        .describe(
          "What runs. A webhook is named with its connector: `github/push`. Absent for an agent."
        ),
    }),
    stepId: z.string().optional(),
    phase: z.string().optional(),
    attempt: z.number().optional(),
  }),
  cursor: z.string(),
})

export const LogsResponseSchema = z.object({
  count: z.number(),
  lines: z.array(LogLineSchema),
  cursor: z.string().optional(),
  hasMore: z.boolean(),
})

export const LogDayQuerySchema = z.object({
  kind: SixbRunKindSchema.optional(),
  search: LogSearchSchema.optional(),
})

export const LogDayResponseSchema = z.object({
  from: z.string(),
  to: z.string(),
  counts: z
    .array(
      z.object({
        from: z.string().describe("When its quarter of an hour starts."),
        level: LogLevelSchema,
        lines: z.number(),
      })
    )
    .describe("Oldest first. A quarter of an hour without a line of a level is left out."),
})
