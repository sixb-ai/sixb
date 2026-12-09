import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { skippedBecause } from "../src/pages/console/ontology/workflows/labels"
import { en, fr } from "../src/pages/console/ontology/workflows/messages"
import { RunProgress } from "../src/pages/console/ontology/workflows/run-progress"
import {
  conditionLabel,
  type WorkflowNode,
  type WorkflowRunNode,
} from "../src/pages/console/ontology/workflows/utils"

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

type Condition = NonNullable<WorkflowNode["condition"]>

const invoiceOverLimit: Condition = {
  kind: "all",
  predicates: [
    { kind: "property", propertyId: "steps.classify.kind", op: "eq", value: "invoice" },
    {
      kind: "any",
      predicates: [
        { kind: "property", propertyId: "input.amount", op: "gt", value: 500 },
        { kind: "property", propertyId: "steps.check.note", op: "isMissing" },
      ],
    },
  ],
}

describe("a condition's label", () => {
  test("names each field without its step, as the canvas edge shows it", () => {
    expect(conditionLabel(invoiceOverLimit, en.condition)).toBe(
      "kind = invoice and (amount > 500 or note is missing)"
    )
  })

  // Removal proof: write "and", "or" or "is missing" in conditionLabel again, and the French
  // canvas reads them in English.
  test("reads in French", () => {
    expect(conditionLabel(invoiceOverLimit, fr.condition)).toBe(
      "kind = invoice et (amount > 500 ou note n’est pas renseigné)"
    )
    expect(
      conditionLabel(
        { kind: "not", predicate: { kind: "property", propertyId: "input.note", op: "isPresent" } },
        fr.condition
      )
    ).toBe("non (note est renseigné)")
  })
})

describe("why a step was skipped", () => {
  test("is the opposite of its condition", () => {
    const missing: Condition = { kind: "property", propertyId: "input.amount", op: "isPresent" }
    expect(skippedBecause(missing, en.condition)).toBe("amount is missing")
    expect(skippedBecause(invoiceOverLimit, en.condition)).toBe(
      "not (kind = invoice and (amount > 500 or note is missing))"
    )
  })

  // Removal proof: write "not (…)" or "is missing" in skippedBecause again, and a French run's
  // page says why in English.
  test("reads in French", () => {
    const missing: Condition = { kind: "property", propertyId: "input.amount", op: "isPresent" }
    expect(skippedBecause(missing, fr.condition)).toBe("amount n’est pas renseigné")
    expect(skippedBecause(invoiceOverLimit, fr.condition)).toBe(
      "non (kind = invoice et (amount > 500 ou note n’est pas renseigné))"
    )
  })
})
