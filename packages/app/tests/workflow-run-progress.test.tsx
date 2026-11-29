import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { RunProgress } from "../src/pages/console/ontology/workflows/run-progress"
import { conditionLabel, type WorkflowRunNode } from "../src/pages/console/ontology/workflows/utils"

// A mailroom run: the thread was not decided, so the end was skipped; a quote skips the invoice.

function node(nodeIndex: number, nodeId: string, status: WorkflowRunNode["status"]) {
  return { nodeIndex, nodeId, status } as WorkflowRunNode
}

const quote = [
  node(0, "load-thread", "succeeded"),
  node(1, "end", "skipped"),
  node(2, "classify", "succeeded"),
  node(3, "record-invoice", "skipped"),
  node(4, "archive", "succeeded"),
]

// Count only succeeded nodes in `RunProgress` to watch these runs read unfinished.
describe("a run's progress", () => {
  test("counts a skipped node as done, so a run that succeeded reads complete", () => {
    expect(
      renderToStaticMarkup(<RunProgress status="succeeded" nodes={quote} totalSteps={5} />)
    ).toContain("5 of 5 steps")
  })

  test("reads complete for a run an .endIf() ended before its last nodes", () => {
    const decided = [node(0, "load-thread", "succeeded"), node(1, "end", "succeeded")]

    expect(
      renderToStaticMarkup(<RunProgress status="succeeded" nodes={decided} totalSteps={5} />)
    ).toContain("5 of 5 steps")
  })
})

describe("a condition's label", () => {
  test("names each field without its step, as the canvas edge shows it", () => {
    expect(
      conditionLabel({
        kind: "all",
        predicates: [
          { kind: "property", propertyId: "steps.classify.kind", op: "eq", value: "invoice" },
          {
            kind: "any",
            predicates: [
              { kind: "property", propertyId: "input.amount", op: "gt", value: 500 },
              { kind: "property", propertyId: "steps.review.note", op: "isMissing" },
            ],
          },
        ],
      })
    ).toBe("kind = invoice and (amount > 500 or note is missing)")
  })
})
