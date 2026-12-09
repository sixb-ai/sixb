import { describe, expect, test } from "bun:test"
import { defineWorkflow, ref } from "@sixb/core"
import {
  cancelWorkflowRunWithWaits,
  wakeAfterWorkflowRunEnded,
} from "@sixb/core/internal/workflows"
import { createTestSixb } from "@sixb/core/testing"
import {
  announced,
  classify,
  classifyThread,
  createHost,
  EmailThread,
  ended,
  entered,
  failing,
  gates,
  nodeOf,
  opens,
  report,
  runs,
  start,
  threads,
  useChildrenFixture,
} from "./children-fixture"

useChildrenFixture()

describe(".then(childWorkflow)", () => {
  const routeThread = defineWorkflow("route-thread")
    .input({ thread: ref(EmailThread) })
    .then(classifyThread)
    .then(report, ({ steps }) => ({
      succeeded: steps.classifyThread.kind === "invoice" ? 1 : 0,
      failed: 0,
    }))

  test("runs the child, linked to its parent, and goes on with its declared output", async () => {
    const host = createHost([routeThread, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: routeThread.id,
      runId: "route",
      input: threads(["t7"])[0],
    })
    await start(host)

    const parent = await ended(host, "route")
    expect(parent.status).toBe("succeeded")
    expect(parent.output).toEqual({ line: "1 classified, 0 failed" })

    const child = await runs(host).getById({ projectId: host.id, id: "route:workflow:0" })
    expect(child).toMatchObject({
      status: "succeeded",
      workflowId: "classify-thread",
      parentRunId: "route",
      parentNodeRunId: "route:node:0",
      input: { thread: { objectTypeId: "EmailThread", primaryId: "t7" } },
    })

    // The child keeps the parent's requester: its execution is caused by the parent's.
    const parentExecution = await host.storage.executions.getById({
      projectId: host.id,
      id: parent.executionId,
    })
    const childExecution = await host.storage.executions.getById({
      projectId: host.id,
      id: child?.executionId ?? "",
    })
    expect(childExecution?.source).toEqual({ type: "execution", executionId: parent.executionId })
    expect(childExecution?.requestedBy).toEqual(parentExecution?.requestedBy)

    const node = await nodeOf(host, "route", "classify-thread")
    expect(node).toMatchObject({
      nodeType: "workflow",
      status: "succeeded",
      output: { kind: "invoice" },
    })
  })

  test("a child without a declared output gives its run id", async () => {
    const plain = defineWorkflow("plain-child")
      .input({ thread: ref(EmailThread) })
      .then(classify)
    const parent = defineWorkflow("parent")
      .input({ thread: ref(EmailThread) })
      .then(plain)
    const host = createHost([parent, plain])

    await createTestSixb(host).workflows.requestById({
      workflowId: parent.id,
      runId: "p",
      input: threads(["t1"])[0],
    })
    await start(host)

    expect((await ended(host, "p")).output).toEqual({ runId: "p:workflow:0" })
  })

  test("a child that fails fails the node, naming the child run", async () => {
    failing.add("t1")
    const host = createHost([routeThread, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: routeThread.id,
      runId: "route",
      input: threads(["t1"])[0],
    })
    await start(host)

    const parent = await ended(host, "route")
    expect(parent.status).toBe("failed")
    expect(parent.error).toMatchObject({
      code: "workflow.child_failed",
      details: { childRunId: "route:workflow:0", childWorkflowId: "classify-thread" },
    })
  })

  test("a parent that ends otherwise than through the cancel route ends its child", async () => {
    let open = () => {}
    const held = new Promise<void>((resolve) => {
      open = resolve
    })
    opens.push(open)
    gates.set("t1", held)

    const host = createHost([routeThread, classifyThread])
    await createTestSixb(host).workflows.requestById({
      workflowId: routeThread.id,
      runId: "route",
      input: threads(["t1"])[0],
    })
    const running = entered(["t1"])
    await start(host)
    await running

    // Ended as the runs pass or a failed resume ends a run, then what every end path does.
    const cancelledAt = new Date()
    const error = {
      code: "runtime.cancelled" as const,
      message: "Cancelled.",
      retryable: false,
      at: cancelledAt.toISOString(),
    }
    const { run } = await cancelWorkflowRunWithWaits(host.storage, {
      projectId: host.id,
      runId: "route",
      cancelledAt,
      error,
      agentError: () => error,
    })
    await wakeAfterWorkflowRunEnded(host.queues.workflows, runs(host), run)

    // Its resume job ends the child on a worker, while the child's step is still held.
    await announced(
      host,
      "workflow.run.finished",
      (event) => event.payload.runId === "route:workflow:0" && event.payload.status === "cancelled"
    )
    open()
  })
})
