import { describe, expect, test } from "bun:test"
import type { ListActionsResponse, ObjectAction } from "@sixb/client"
import type { FileRef } from "@sixb/core/blob-storage"
import {
  actionNeedsParamDialog,
  buildActionParams,
  buildObjectActionParams,
  describeActionParamInput,
} from "../src/pages/console/ontology/lib/action-params"

const fileRef: FileRef = {
  blobId: "blob_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  sizeBytes: 123,
  fileName: "source.pdf",
  mediaType: "application/pdf",
}

function actionWithParam(param: ListActionsResponse[number]["params"][number]) {
  return {
    id: "extract",
    name: "Extract",
    params: [param],
    phases: { validate: true, writeback: false, simulate: false, edits: true, effects: false },
  } satisfies ListActionsResponse[number]
}

describe("action params", () => {
  test("keeps decimal params exact and canonical", () => {
    const action = actionWithParam({
      id: "amount",
      name: "Amount",
      schema: "decimal",
      required: true,
    })

    expect(describeActionParamInput("decimal")).toEqual({ kind: "decimal" })
    expect(buildActionParams(action, { amount: "+009007199254740993.0100" })).toEqual({
      params: { amount: "9007199254740993.01" },
      errors: {},
    })
    expect(buildActionParams(action, { amount: "1e3" }).errors).toEqual({
      amount: "Expected an exact decimal.",
    })
  })

  test("preserves omitted, null, and concrete catalog values", () => {
    const optional = actionWithParam({
      id: "category",
      name: "Category",
      schema: { type: "enum", valueType: "string", values: ["general_services"] },
      nullable: true,
    })
    const required = actionWithParam({
      id: "category",
      name: "Category",
      schema: "string",
      required: true,
      nullable: true,
    })

    expect(buildActionParams(optional, {})).toEqual({ params: {}, errors: {} })
    expect(buildActionParams(optional, { category: null })).toEqual({
      params: { category: null },
      errors: {},
    })
    expect(buildActionParams(optional, { category: "general_services" })).toEqual({
      params: { category: "general_services" },
      errors: {},
    })
    expect(buildActionParams(required, { category: "" }).errors).toEqual({
      category: "Required.",
    })
    expect(buildActionParams(required, { category: null })).toEqual({
      params: { category: null },
      errors: {},
    })
    expect(
      buildActionParams(actionWithParam({ id: "category", name: "Category", schema: "string" }), {
        category: null,
      }).errors
    ).toEqual({ category: "This parameter cannot be null." })
  })

  test("preserves tri-state values for object action forms", () => {
    const action: ObjectAction = {
      id: "updateCategory",
      params: {
        category: { type: "string", nullable: true },
      },
    }

    expect(buildObjectActionParams(action, {})).toEqual({ params: {}, errors: {} })
    expect(buildObjectActionParams(action, { category: null })).toEqual({
      params: { category: null },
      errors: {},
    })
    expect(buildObjectActionParams(action, { category: "general_services" })).toEqual({
      params: { category: "general_services" },
      errors: {},
    })
    expect(actionNeedsParamDialog(action)).toBe(true)
    expect(
      actionNeedsParamDialog({ id: "optionalOnly", params: { note: { type: "string" } } })
    ).toBe(false)
  })

  test("recognizes fileRef params and parses uploaded FileRefs", () => {
    const action = actionWithParam({
      id: "sourcePdf",
      name: "Source PDF",
      schema: "fileRef",
      required: true,
    })

    expect(describeActionParamInput("fileRef")).toEqual({ kind: "fileRef" })
    expect(buildActionParams(action, { sourcePdf: JSON.stringify(fileRef) })).toEqual({
      params: { sourcePdf: fileRef },
      errors: {},
    })
    expect(buildActionParams(action, { sourcePdf: "{}" }).errors).toEqual({
      sourcePdf: "Expected an uploaded file.",
    })
  })

  test("sends a user id as a user reference", () => {
    const action = actionWithParam({
      id: "assignee",
      name: "Assignee",
      schema: "userRef",
      required: true,
    })
    const assignee = { type: "user", id: "usr_1" }

    expect(describeActionParamInput("userRef")).toEqual({ kind: "userRef" })
    expect(buildActionParams(action, { assignee: " usr_1 " })).toEqual({
      params: { assignee },
      errors: {},
    })

    const objectAction: ObjectAction = {
      id: "assign",
      params: { assignee: { type: "userRef", required: true } },
    }
    expect(buildObjectActionParams(objectAction, { assignee: "usr_1" })).toEqual({
      params: { assignee },
      errors: {},
    })
  })

  // Regression proof: drop the `groupRefs` case from describeActionParamInput and a list of groups
  // is a JSON field, sent as bare ids.
  test("sends one group id, or a list of them, as group references", () => {
    const group = (id: string) => ({ type: "group", id })
    const one = actionWithParam({ id: "team", name: "Team", schema: "groupRef", required: true })
    const many = actionWithParam({
      id: "teams",
      name: "Teams",
      schema: { type: "array", items: "groupRef" },
      required: true,
    })

    expect(buildActionParams(one, { team: " support " }).params).toEqual({ team: group("support") })
    expect(buildActionParams(many, { teams: '["support","field"]' })).toEqual({
      params: { teams: [group("support"), group("field")] },
      errors: {},
    })
    // Emptied on purpose is an empty list; left alone, a required field is missing.
    expect(buildActionParams(many, { teams: "[]" }).params).toEqual({ teams: [] })
    expect(buildActionParams(many, { teams: "" }).errors).toEqual({ teams: "Required." })

    const share: ObjectAction = {
      id: "share",
      params: { team: { type: "groupRef" }, teams: { type: "groupRefs", required: true } },
    }
    expect(buildObjectActionParams(share, { team: "field", teams: '["support"]' }).params).toEqual({
      team: group("field"),
      teams: [group("support")],
    })
  })

  // Regression proof: drop the `artifactRef` case from describeActionParamInput and the id is sent
  // as a plain string, which the action refuses.
  test("sends an artifact id as an artifact reference", () => {
    const action = actionWithParam({
      id: "plan",
      name: "Plan",
      schema: { type: "valueTypeRef", valueTypeId: "Plan", _resolved: "artifactRef" },
      required: true,
    })
    const plan = { type: "artifact", id: "art_k3m9q2x7tp" }

    expect(describeActionParamInput("artifactRef")).toEqual({ kind: "artifactRef" })
    expect(buildActionParams(action, { plan: " art_k3m9q2x7tp " })).toEqual({
      params: { plan },
      errors: {},
    })

    const objectAction: ObjectAction = {
      id: "attachPlan",
      params: { plan: { type: "artifactRef", required: true } },
    }
    expect(buildObjectActionParams(objectAction, { plan: "art_k3m9q2x7tp" })).toEqual({
      params: { plan },
      errors: {},
    })
  })
})
