import { describe, expect, test } from "bun:test"
import {
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  prop,
  ref,
  WorkflowValidationError,
} from "../src"
import {
  snapshotWorkflowActionInput,
  snapshotWorkflowInput,
  snapshotWorkflowStepInput,
  snapshotWorkflowStepOutput,
  validateWorkflowInput,
  validateWorkflowStepInput,
  validateWorkflowStepOutput,
} from "../src/workflows"

const valueTypesById = new Map<string, never>()

const Transaction = defineObjectType({
  id: "Transaction",
  name: "Transaction",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const workflow = defineWorkflow("reconcile-transaction")
  .input({
    transaction: ref(Transaction),
  })
  .then(
    defineWorkflowStep("find-best-invoice")
      .input({
        transaction: ref(Transaction),
      })
      .output({
        invoice: ref(Invoice),
        confidence: "double",
      })
      .run(() => ({
        invoice: { objectTypeId: "Invoice", primaryId: "invoice:1" },
        confidence: 0.98,
      }))
  )

const timestampStep = defineWorkflowStep("record-review-window")
  .input({
    reviewedAt: "timestamp",
  })
  .output({
    reviewedAt: "timestamp",
  })
  .run(({ input }) => input)

describe("workflow runtime validation", () => {
  test("validates workflow input fields with object refs", () => {
    const input = {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_123" },
    }
    const validate = (value: unknown) => () =>
      validateWorkflowInput({ workflow, value, valueTypesById })

    expect(validate(input)()).toBe(input)
    for (const [value, message] of [
      [{}, "Missing required field 'Workflow \"reconcile-transaction\" input.transaction'"],
      [{ ...input, extra: true }, "Unknown field 'Workflow \"reconcile-transaction\" input.extra'"],
      [
        { transaction: { objectTypeId: "Invoice", primaryId: "invoice:1" } },
        'Property Workflow "reconcile-transaction" input.transaction.objectTypeId',
      ],
    ] as const) {
      expect(validate(value)).toThrow(WorkflowValidationError)
      expect(validate(value)).toThrow(message)
    }
  })

  test("validates step input and output contracts, timestamps included", () => {
    const [node] = workflow.nodes
    if (!node || node.type !== "step") {
      throw new Error("Expected workflow step node")
    }
    const reviewedAt = new Date("2026-05-08T10:00:00.000Z")

    const stepInput = validateWorkflowStepInput({
      workflowId: workflow.id,
      step: node.step,
      value: {
        transaction: { objectTypeId: "Transaction", primaryId: "txn_123" },
      },
      valueTypesById,
    })
    const stepOutput = validateWorkflowStepOutput({
      workflowId: workflow.id,
      step: node.step,
      value: {
        invoice: { objectTypeId: "Invoice", primaryId: "invoice:1" },
        confidence: 0.98,
      },
      valueTypesById,
    })
    const timestampInput = validateWorkflowStepInput({
      workflowId: "review-workflow",
      step: timestampStep,
      value: { reviewedAt },
      valueTypesById,
    })

    expect(stepInput.transaction).toEqual({
      objectTypeId: "Transaction",
      primaryId: "txn_123",
    })
    expect(stepOutput.invoice).toEqual({
      objectTypeId: "Invoice",
      primaryId: "invoice:1",
    })
    expect(timestampInput.reviewedAt).toBe(reviewedAt)

    const invalidOutput = () =>
      validateWorkflowStepOutput({
        workflowId: workflow.id,
        step: node.step,
        value: {
          invoice: { objectTypeId: "Transaction", primaryId: "txn_123" },
          confidence: 0.98,
        },
        valueTypesById,
      })
    expect(invalidOutput).toThrow(WorkflowValidationError)
    expect(invalidOutput).toThrow(
      'Workflow "reconcile-transaction" step "find-best-invoice" output.invoice'
    )
  })

  test("snapshots workflow IO as compact JSON-safe values, and rejects what is not JSON", () => {
    const reviewedAt = new Date("2026-05-08T10:00:00.000Z")

    const inputSnapshot = snapshotWorkflowInput({
      workflow,
      value: {
        transaction: { objectTypeId: "Transaction", primaryId: "txn_123" },
      },
      valueTypesById,
    })
    const stepInputSnapshot = snapshotWorkflowStepInput({
      workflowId: "review-workflow",
      step: timestampStep,
      value: { reviewedAt },
      valueTypesById,
    })
    const stepOutputSnapshot = snapshotWorkflowStepOutput({
      workflowId: "review-workflow",
      step: timestampStep,
      value: { reviewedAt },
      valueTypesById,
    })
    const actionInputSnapshot = snapshotWorkflowActionInput({
      subject: { kind: "object", objectTypeId: "Transaction", primaryId: "txn_123" },
      params: {
        reviewedAt,
        invoice: { objectTypeId: "Invoice", primaryId: "invoice:1" },
      },
    })

    expect(inputSnapshot).toEqual({
      transaction: { objectTypeId: "Transaction", primaryId: "txn_123" },
    })
    expect(stepInputSnapshot).toEqual({
      reviewedAt: "2026-05-08T10:00:00.000Z",
    })
    expect(stepOutputSnapshot).toEqual({
      reviewedAt: "2026-05-08T10:00:00.000Z",
    })
    expect(actionInputSnapshot).toEqual({
      subject: { kind: "object", objectTypeId: "Transaction", primaryId: "txn_123" },
      params: {
        reviewedAt: "2026-05-08T10:00:00.000Z",
        invoice: { objectTypeId: "Invoice", primaryId: "invoice:1" },
      },
    })

    const nonJson = () =>
      snapshotWorkflowActionInput({
        subject: { kind: "object", objectTypeId: "Transaction", primaryId: "txn_123" },
        params: {
          callback: () => undefined,
        },
      })
    expect(nonJson).toThrow(WorkflowValidationError)
    expect(nonJson).toThrow("Workflow action params.callback cannot be serialized as workflow IO")
  })
})
