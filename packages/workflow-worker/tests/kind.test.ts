import { expect, test } from "bun:test"
import {
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  ref,
  SixbHost,
} from "@sixb/core"
import { createTestSixb, createTestWorkflowExecution } from "@sixb/core/testing"
import { workflowWorkerKind } from "../src"
import { workflowClaimScope } from "../src/claim-scope"

const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const classify = defineWorkflowStep("classify")
  .input({ thread: ref(EmailThread) })
  .output({})
  .run(() => ({}))

const classifyThread = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread) })
  .concurrency({ key: () => "thread-1", limit: 1 })
  .then(classify)

// Reproduce: count the workflow kind's work without the worker's workflows and limits, or without
// its due waiting runs; the orchestrator starts a worker for the run held behind its key and the
// removed workflow's run, or none for the run whose wait ended.
test("the orchestrator counts what a workflow worker would take: a due wait, not a full key", async () => {
  const host = new SixbHost({
    id: "workflow-kind",
    ontology: [EmailThread],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    workflows: [classifyThread],
  })
  const runs = host.storage.workflowRuns!
  const request = (runId: string) =>
    createTestSixb(host).workflows.requestById({
      workflowId: classifyThread.id,
      runId,
      input: { thread: { objectTypeId: "EmailThread", primaryId: runId } },
    })

  // The key's one place goes to a run that waits on its first node, and that wait ends.
  await request("waiting")
  const started = await runs.claimNext({
    projectId: host.id,
    ...workflowClaimScope([classifyThread]),
  })
  const executionToken = started?.run.execution?.token as string
  const nodeRunId = "waiting:node:0"
  await runs.nodes.start({
    id: nodeRunId,
    projectId: host.id,
    workflowRunId: "waiting",
    workflowId: classifyThread.id,
    nodeIndex: 0,
    nodeType: "agent",
    nodeId: "wait",
    nodeKey: "wait",
    input: {},
    executionToken,
  })
  await runs.park({ projectId: host.id, id: "waiting", nodeRunId, reason: "agent", executionToken })
  await runs.wake({ projectId: host.id, id: "waiting", nodeRunId })

  // Held behind it, and a run of a workflow this project no longer defines.
  await request("behind")
  const executionId = await createTestWorkflowExecution(host.storage.executions, {
    projectId: host.id,
    workflowId: "removed",
    runId: "removed-1",
  })
  await runs.queue({
    id: "removed-1",
    projectId: host.id,
    executionId,
    workflowId: "removed",
    input: {},
  })

  const [ready, ...others] = (await workflowWorkerKind.ready?.(host, { waitedMs: 0 })) ?? []
  expect(others).toEqual([])
  expect(ready).toMatchObject({ size: "small", count: 1, waited: 1 })
})
