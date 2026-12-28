import { describe, expect, test } from "bun:test"
import { createSixbError } from "@sixb/core/internal/errors"
import { codedErrorResponseSchema } from "../src/schemas/common"
import { handleRouteError } from "../src/utils/http"

describe("handleRouteError", () => {
  test("constrains coded response schemas to their declared codes", () => {
    const schema = codedErrorResponseSchema(["dataset.not_found"])

    expect(schema.parse({ error: "Missing", code: "dataset.not_found" })).toEqual({
      error: "Missing",
      code: "dataset.not_found",
    })
    expect(() =>
      schema.parse({ error: "Missing version", code: "dataset.version_not_found" })
    ).toThrow()
  })

  test.each([
    ["dataset.not_found", "No dataset matches this request", 404],
    // An uncategorized coded exception is an internal failure.
    ["internal.unexpected", "Commit failed", 500],
  ] as const)(
    "derives the status of %s from its code, not its wording",
    (code, message, status) => {
      const set: { status?: number | string } = {}

      expect(handleRouteError(createSixbError(code, message), set)).toEqual({
        error: message,
        code,
      })
      expect(set.status).toBe(status)
    }
  )

  test("exposes structured details only for declared AI limit errors", () => {
    const hidden = handleRouteError(
      createSixbError("dataset.not_found", "Missing", { details: { datasetId: "private" } }),
      {}
    )
    const exposed = handleRouteError(
      createSixbError("ai.usage_limit_unavailable", "Unavailable", {
        details: { reasons: ["missingEstimate"] },
      }),
      {}
    )

    expect(hidden).toEqual({ error: "Missing", code: "dataset.not_found" })
    expect(exposed).toEqual({
      error: "Unavailable",
      code: "ai.usage_limit_unavailable",
      details: { reasons: ["missingEstimate"] },
    })
  })

  // A branch's login is taken away while a request still reads its database: PostgreSQL refuses it
  // with a FATAL naming the role. Guard check: drop `isStorageUnavailable` from `handleRouteError`:
  // the caller gets a 400 with the role's name.
  test("answers 503 for a database that refuses the login, without the database's words", () => {
    const refused = Object.assign(
      new Error('password authentication failed for user "sixb_branch_feature_churn_a3e71090"'),
      { code: "28P01", severity: "FATAL" }
    )
    const set: { status?: number | string; headers?: unknown } = {}

    const body = handleRouteError(refused, set)

    expect(set.status).toBe(503)
    expect(set.headers).toEqual({ "Retry-After": "5" })
    expect(body).toEqual({
      error: "[SixbServer] Storage is temporarily unavailable. Try again in a moment.",
      code: "storage.unavailable",
    })
  })

  // Guard check: drop "storage.unavailable" from `HTTP_STATUS_BY_ERROR_CODE` and the early return:
  // a provider's coded failure answers 500, with the connection's reason in it.
  test("answers 503 for storage a provider says is unavailable, without its reason", () => {
    const set: { status?: number | string } = {}
    const coded = createSixbError(
      "storage.unavailable",
      "[SixbPg] PostgreSQL is unavailable: the connection was lost (ECONNREFUSED 10.0.0.4:5432)."
    )

    expect(handleRouteError(coded, set)).toEqual({
      error: "[SixbServer] Storage is temporarily unavailable. Try again in a moment.",
      code: "storage.unavailable",
    })
    expect(set.status).toBe(503)
  })

  test("keeps a statement's own failure as it was", () => {
    const set: { status?: number | string } = {}
    const unique = Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
      severity: "ERROR",
    })

    expect(handleRouteError(unique, set)).toEqual({ error: unique.message })
    expect(set.status).toBe(400)
  })

  test("does not infer a status from legacy error messages", () => {
    for (const message of ["Unknown property", "Resource not found"]) {
      const set: { status?: number | string } = {}

      expect(handleRouteError(new Error(message), set)).toEqual({ error: message })
      expect(set.status).toBe(400)
    }
  })
})
